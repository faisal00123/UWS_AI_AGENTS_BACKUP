/**
 * Telephony hardening integration tests (mocked providers, zero network).
 *
 * The six scoped hardening items, at the seams that need a real database:
 *
 *   (b) the calling-hours window is decided on the SERVER: a staff actor that
 *       sends `purpose: 'callback'` is still held to the owner's window;
 *   (c) the per-turn state re-check that ends a live conversation on
 *       STOP ALL / pause (`outreachStopReason`), plus the duplex wiring in
 *       `tests/integration/duplex.test.ts`;
 *   (e) the per-lead retry ceiling: 2 live dials per 7 days by default,
 *       counting live allowed attempts only — rehearsals and expired attempts
 *       never spend a prospect's patience;
 *   (f) `finishConversation()` writes the timeline interaction carrying the
 *       transcript, status, duration and outcome.
 *
 * The HTTP-level items (allowlist + test call, STOP ALL hang-up) live in
 * `tests/api/telephony.test.ts`; the pure seams live in
 * `tests/unit/telephony-hardening.test.ts`.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, type DB } from '../../src/db/index.ts';
import { runMigrations } from '../../src/db/migrate.ts';
import { loadConfig, type Config } from '../../src/core/config.ts';
import { nowIso } from '../../src/core/time.ts';
import { createLead } from '../../src/domain/leads/repository.ts';
import { recordInteraction } from '../../src/domain/pipeline/interactions.ts';
import { updateSettings } from '../../src/domain/settings/service.ts';
import { emergencyStop, resume } from '../../src/domain/state/service.ts';
import { placeCall } from '../../src/domain/outreach/service.ts';
import { runGuard, listAttempts } from '../../src/domain/outreach/guard.ts';
import {
  startConversation,
  ingestProspectText,
  generateAgentReply,
  finishConversation,
} from '../../src/domain/media/pipeline.ts';
import { outreachStopReason } from '../../src/domain/media/duplex.ts';
import { buildRegistry, type AdapterRegistry } from '../../src/adapters/registry.ts';

/** Mock providers only: the STT -> engine -> TTS path with no credentials. */
const MOCK_ENV = {
  TELEPHONY_PROVIDER: 'mock',
  TELEPHONY_ACCOUNT_SID: 'mock-account-sid',
  TELEPHONY_AUTH_TOKEN: 'mock-auth-token-hardening',
  TELEPHONY_FROM_NUMBER: '+92213334455',
  AI_PROVIDER: 'mock',
  AI_API_KEY: 'mock-ai-key',
  AI_MODEL: 'mock-model',
  STT_PROVIDER: 'mock',
  TTS_PROVIDER: 'mock',
  STT_API_KEY: 'mock-stt-key',
};

const owner = { userId: null, label: 'owner' as const };
const staff = { userId: null, label: 'staff' as const };

let db: DB;
let cfg: Config;
let registry: AdapterRegistry;
let seq = 0;

async function makeLead(name: string, phone?: string): Promise<string> {
  const n = seq++;
  const created = await createLead(db, {
    displayName: `${name} ${n}`,
    city: 'Karachi',
    phone: phone ?? `0300${String(4000000 + n).slice(-7)}`,
  }, owner);
  return created.id;
}

/** Consent on file + the call channel enabled: the baseline for a dialable lead. */
async function consentTo(bizId: string): Promise<void> {
  await recordInteraction(db, { businessId: bizId, kind: 'consent', summary: 'agreed to be contacted by phone' });
}

async function enableCalls(): Promise<void> {
  const res = await updateSettings(
    db,
    cfg,
    { eligible_channels: { call: true, whatsappMessage: true, whatsappCall: false, email: false, sms: false } },
    owner,
  );
  if (res.rejected.length > 0) throw new Error(JSON.stringify(res.rejected));
}

function resetOperatingState(): void {
  db.prepare(
    `UPDATE operating_state SET emergency_stop = 0, emergency_stop_reason = NULL, emergency_stop_at = NULL,
       emergency_stop_by = NULL, paused = 0, pause_reason = NULL, paused_at = NULL WHERE id = 1`,
  ).run();
}

describe('telephony hardening (integration)', () => {
  before(async () => {
    cfg = loadConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: 'test'.padEnd(48, '0'),
      DATABASE_PATH: ':memory:',
      ...MOCK_ENV,
    });
    db = openDatabase(':memory:');
    await runMigrations(db);
    registry = buildRegistry(cfg, MOCK_ENV);
    await enableCalls();
  });
  after(() => db.close());

  // ------------------------------------------------------- (b) window ----

  test('a staff actor cannot use purpose=callback to escape the calling window', async () => {
    const id = await makeLead('WindowStaff');
    await consentTo(id);
    // 2026-10-31 is a Saturday: outside Mon-Fri 09:00-18:00 Pakistan time.
    const saturday = new Date('2026-10-31T08:00:00.000Z');

    const result = await placeCall(db, cfg, {
      businessId: id,
      actor: staff,
      purpose: 'callback',
      now: saturday,
    });
    assert.equal(result.decision, 'blocked', result.decision === 'blocked' ? result.attempt.blockedReason ?? '' : '');
    assert.equal(result.decision === 'blocked' && result.attempt.blockedCode, 'calling_window');
    assert.equal(result.decision === 'blocked' && result.attempt.mode, 'simulation');

    const attempts = await listAttempts(db, { businessId: id });
    assert.equal(attempts.length, 1, 'the refusal is ledgered, never dropped');
    assert.equal(attempts[0]!.decision, 'blocked');

    // An OWNER clicking "call now" on the same Saturday still may — the
    // waiver is the human decision, not the request body field.
    const ownerNow = await placeCall(db, cfg, {
      businessId: id,
      actor: owner,
      purpose: 'callback',
      now: saturday,
    });
    assert.equal(ownerNow.decision, 'allowed', ownerNow.decision === 'blocked' ? ownerNow.attempt.blockedReason ?? '' : '');
  });

  // ------------------------------------------- (c) per-turn state check ----

  test('the per-turn state re-check reports emergency stop, pause, then nothing', async () => {
    assert.equal(await outreachStopReason(db), null, 'a healthy system keeps talking');

    emergencyStop(db, 'test: STOP ALL mid-call', owner);
    assert.equal(await outreachStopReason(db), 'emergency_stop');

    // Resume clears the stop but the system is paused afterwards until an
    // owner resume — either way the call must not continue.
    await resume(db, cfg, owner, { clearEmergencyStop: true });
    const afterResume = await outreachStopReason(db);
    assert.ok(
      afterResume === null || afterResume === 'paused',
      `expected a settled state, got ${String(afterResume)}`,
    );
    if (afterResume === 'paused') {
      await resume(db, cfg, owner, { clearEmergencyStop: true });
    }
    assert.equal(await outreachStopReason(db), null, 'an owner resume lets calls continue');
  });

  // -------------------------------------------- (e) retry ceiling ----------

  test('the per-lead retry ceiling refuses the third live dial in the window', async () => {
    assert.equal(cfg.leadRetryLimit, 2, 'default LEAD_RETRY_LIMIT');
    assert.equal(cfg.leadRetryWindowDays, 7, 'default LEAD_RETRY_WINDOW_DAYS');

    const id = await makeLead('Retry');
    await consentTo(id);
    const at = nowIso();
    const insertAttempt = async (attemptId: string, businessId: string, mode: 'live' | 'simulation', createdAt: string): Promise<void> => {
      await db.prepare(
        `INSERT INTO outreach_attempts (id, business_id, channel, purpose, task_id, decision, blocked_reason,
           blocked_code, guard_results_json, mode, provider, call_id, message_id, idempotency_key, created_by, created_at)
         VALUES (?, ?, 'call', 'callback', NULL, 'allowed', NULL, NULL, '[]', ?, 'twilio', NULL, NULL, ?, NULL, ?)`,
      ).run(attemptId, businessId, mode, `${attemptId}-idem`, createdAt);
    };
    // respectWindow: false keeps this test about the retry ceiling alone.
    const guard = (): Promise<Awaited<ReturnType<typeof runGuard>>> =>
      runGuard(db, cfg, { businessId: id, channel: 'call', purpose: 'callback', respectWindow: false });

    // One live dial on file: the next one is still allowed (2 of 2).
    await insertAttempt('oat_hardening_1', id, 'live', at);
    let verdict = await guard();
    assert.equal(verdict.allowed, true, verdict.blockedReason ?? '');

    // Two live dials on file: the next one would be the third, and is
    // refused — not silently delayed or dropped.
    await insertAttempt('oat_hardening_2', id, 'live', at);
    verdict = await guard();
    assert.equal(verdict.allowed, false, 'the third live dial must be refused');
    assert.equal(verdict.blockedCode, 'lead_retry_limit');
    assert.match(verdict.blockedReason ?? '', /2 of the 2/);
    // The refusal names the check in the full check list too.
    const retryCheck = verdict.checks.find((c) => c.code === 'lead_retry_limit');
    assert.ok(retryCheck && retryCheck.result === 'fail');
  });

  test('rehearsals and expired attempts never spend the retry ceiling', async () => {
    // A rehearsal contacts nobody.
    const simId = await makeLead('RetrySim');
    await consentTo(simId);
    const at = nowIso();
    for (let i = 1; i <= 3; i++) {
      await db.prepare(
        `INSERT INTO outreach_attempts (id, business_id, channel, purpose, task_id, decision, blocked_reason,
           blocked_code, guard_results_json, mode, provider, call_id, message_id, idempotency_key, created_by, created_at)
         VALUES (?, ?, 'call', 'callback', NULL, 'allowed', NULL, NULL, '[]', 'simulation', 'simulation', NULL, NULL, ?, NULL, ?)`,
      ).run(`oat_hardening_sim_${i}`, simId, `oat_hardening_sim_${i}-idem`, at);
    }
    const simVerdict = await runGuard(db, cfg, {
      businessId: simId,
      channel: 'call',
      purpose: 'callback',
      respectWindow: false,
    });
    assert.equal(simVerdict.allowed, true, simVerdict.blockedReason ?? '');

    // Attempts older than the rolling window have expired.
    const agedId = await makeLead('RetryAged');
    await consentTo(agedId);
    const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000).toISOString();
    for (let i = 1; i <= 2; i++) {
      await db.prepare(
        `INSERT INTO outreach_attempts (id, business_id, channel, purpose, task_id, decision, blocked_reason,
           blocked_code, guard_results_json, mode, provider, call_id, message_id, idempotency_key, created_by, created_at)
         VALUES (?, ?, 'call', 'callback', NULL, 'allowed', NULL, NULL, '[]', 'live', 'twilio', NULL, NULL, ?, NULL, ?)`,
      ).run(`oat_hardening_old_${i}`, agedId, `oat_hardening_old_${i}-idem`, eightDaysAgo);
    }
    const agedVerdict = await runGuard(db, cfg, {
      businessId: agedId,
      channel: 'call',
      purpose: 'callback',
      respectWindow: false,
    });
    assert.equal(agedVerdict.allowed, true, agedVerdict.blockedReason ?? '');
  });

  // ----------------------------------------- (f) conversation timeline -----

  test('finishConversation writes the timeline interaction with transcript, status, duration and outcome', async () => {
    const id = await makeLead('Timeline');
    await consentTo(id);
    const at = nowIso();
    await db.prepare(
      `INSERT INTO calls (id, attempt_id, business_id, direction, channel, provider, provider_call_id, status,
         outcome, to_number_e164, recording_enabled, recording_consent, simulation, counts_against_daily_limit,
         daily_bucket, cost_state, created_at, updated_at)
       VALUES ('cal_timeline', NULL, ?, 'outbound', 'call', 'mock_telephony', 'mock_call_timeline', 'in_progress',
         'unknown', ?, 0, 0, 0, 1, '2026-11-01', 'unavailable', ?, ?)`,
    ).run(id, '03004000000', at, at);

    const conversationId = await startConversation(db, cfg, { businessId: id, callId: 'cal_timeline' });
    ingestProspectText(db, conversationId, 'We want a new website for our shop');
    await generateAgentReply(db, cfg, { speech: registry.speech, ai: registry.ai }, conversationId);

    const finished = await finishConversation(db, conversationId);
    assert.ok(finished.segmentCount >= 2, `expected both sides on the transcript, got ${finished.segmentCount}`);

    const rows = (await db
      .prepare("SELECT * FROM interactions WHERE business_id = ? AND kind = 'call'")
      .all(id)) as unknown as {
      kind: string;
      direction: string | null;
      summary: string;
      outcome: string | null;
      evidence_json: string;
      simulation: number;
    }[];
    assert.equal(rows.length, 1, 'exactly one timeline entry per finished conversation');
    const row = rows[0]!;
    assert.equal(row.direction, 'outbound', 'the direction comes from the call, not from a guess');
    assert.equal(row.simulation, 0, 'a live conversation is never labelled simulated');
    assert.match(row.summary, /Live call conversation/);

    const ev = JSON.parse(row.evidence_json) as {
      conversationId: string;
      callId: string | null;
      status: string;
      transcriptState: string;
      durationSeconds: number;
      segmentCount: number;
      transcript: string;
      simulated: boolean;
      qualification: { interestLevel: string };
    };
    assert.equal(ev.conversationId, conversationId);
    assert.equal(ev.callId, 'cal_timeline');
    assert.equal(ev.status, 'in_progress', 'the provider status known at close time');
    assert.equal(ev.transcriptState, 'complete');
    assert.ok(typeof ev.durationSeconds === 'number' && ev.durationSeconds >= 0, 'duration must be a fact');
    assert.equal(ev.segmentCount, finished.segmentCount);
    assert.equal(ev.simulated, false);
    assert.ok(ev.transcript.includes('prospect: We want a new website'), 'the transcript is on the timeline');
    assert.equal(row.outcome, ev.qualification.interestLevel, 'outcome mirrors the assessment');

    // Closing twice must not duplicate the timeline entry.
    await finishConversation(db, conversationId);
    const after = (await db
      .prepare("SELECT COUNT(*) c FROM interactions WHERE business_id = ? AND kind = 'call'")
      .get(id)) as { c: number };
    assert.equal(after.c, 1, 'the timeline entry is written once');
  });
});

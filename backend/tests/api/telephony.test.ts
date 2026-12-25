/**
 * API tests for the telephony hardening items that live at the HTTP edge:
 *
 *   (c) STOP ALL hangs up the calls that are already in flight — and a
 *       provider that cannot be reached never aborts the stop;
 *   (d) the owner test call: allowlist storage + a dial that can ONLY reach
 *       an allowlisted number, gated by owner + CSRF + fresh re-auth and
 *       still walked through the outreach guard.
 *
 * Telephony is the Twilio adapter bound to an INJECTED fake fetch: no test
 * can reach a real provider, and nothing here places a real call.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, seedOwner, loginAs, type TestServer, type TestClient } from '../helpers/app.ts';
import { createUser } from '../../src/domain/auth/service.ts';
import { updateSettings } from '../../src/domain/settings/service.ts';
import { recordInteraction } from '../../src/domain/pipeline/interactions.ts';
import { nowIso } from '../../src/core/time.ts';
import type { FetchLike } from '../../src/adapters/types.ts';

const TWILIO_ENV = {
  TELEPHONY_PROVIDER: 'twilio',
  TELEPHONY_ACCOUNT_SID: 'ACtestcall',
  TELEPHONY_AUTH_TOKEN: 'testcall-token',
  TELEPHONY_FROM_NUMBER: '+922111111111',
  PUBLIC_BASE_URL: 'https://uws-ai-agent-backend.onrender.com',
};

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}
interface AllowlistBody {
  items: { id: string; phoneE164: string; label: string | null }[];
}
interface TestCallBody {
  decision: string;
  simulated?: boolean;
  attempt: { id: string; mode: string; blockedCode: string | null };
}
interface StopBody {
  state: { emergencyStop: boolean };
  hangup: { scanned: number; hungUp: number; failed: number; failures: { callId: string; message: string }[] };
}

function fakeFetch(reply: { status?: number; body?: unknown } = {}): {
  fetchImpl: FetchLike;
  calls: { url: string; init: RequestInit }[];
} {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls };
}

/** One live (non-simulated) call already in flight, as a real dial would be. */
async function insertLiveCall(db: TestServer['db'], id: string, businessId: string, providerCallId: string): Promise<void> {
  const at = nowIso();
  await db.prepare(
    `INSERT INTO calls (id, attempt_id, business_id, direction, channel, provider, provider_call_id, status,
       outcome, to_number_e164, recording_enabled, recording_consent, simulation, counts_against_daily_limit,
       daily_bucket, cost_state, created_at, updated_at)
     VALUES (?, NULL, ?, 'outbound', 'call', 'twilio', ?, 'in_progress', 'unknown', ?, 0, 0, 0, 1,
       '2026-11-01', 'unavailable', ?, ?)`,
  ).run(id, businessId, providerCallId, '+923000000000', at, at);
}

describe('telephony hardening API', () => {
  let server: TestServer;
  let ownerClient: TestClient;
  let staffClient: TestClient;
  let anonymous: TestClient;
  let ownerPassword: string;
  const fetchState = fakeFetch({ body: { sid: 'CA0001', status: 'queued' } });
  let seq = 0;

  async function makeLead(name: string, phone?: string): Promise<{ id: string; phoneE164: string }> {
    const n = seq++;
    const res = await ownerClient.post<{ id: string }>('/api/leads', {
      displayName: `${name} ${n}`,
      city: 'Lahore',
      phone: phone ?? `0321${String(2000000 + n).slice(-7)}`,
    });
    assert.equal(res.status, 201, res.raw);
    const row = (await server.db.prepare('SELECT phone_e164 FROM businesses WHERE id = ?').get(res.body.id)) as {
      phone_e164: string;
    };
    assert.ok(row.phone_e164, 'the lead must have a normalised number to test-dial');
    return { id: res.body.id, phoneE164: row.phone_e164 };
  }

  async function consentTo(businessId: string): Promise<void> {
    await recordInteraction(server.db, { businessId, kind: 'consent', summary: 'agreed to be contacted by phone' });
  }

  async function allowlist(phoneE164: string): Promise<string> {
    const res = await ownerClient.post<{ id: string }>('/api/telephony/test-call/allowlist', { phoneE164 });
    assert.equal(res.status, 201, res.raw);
    return res.body.id;
  }

  async function reauth(): Promise<void> {
    const res = await ownerClient.post('/api/auth/reauth', { password: ownerPassword });
    assert.equal(res.status, 200, res.raw);
  }

  before(async () => {
    server = await startTestServer(TWILIO_ENV, { fetchImpl: fetchState.fetchImpl });
    const seeded = await seedOwner(server, { email: 'owner@telephony-hardening.test' });
    ownerPassword = seeded.password;
    ownerClient = await loginAs(server, seeded.email, seeded.password);
    anonymous = server.client();

    const staffUser = await createUser(
      server.db,
      server.config,
      { email: 'staff@telephony-hardening.test', password: 'Staff-Password-123!', displayName: 'Staff', role: 'staff' },
      { userId: null, label: 'owner' },
    );
    staffClient = await loginAs(server, staffUser.email, 'Staff-Password-123!');

    const res = await updateSettings(
      server.db,
      server.config,
      { eligible_channels: { call: true, whatsappMessage: true, whatsappCall: false, email: false, sms: false } },
      { userId: null, label: 'owner' },
    );
    if (res.rejected.length > 0) throw new Error(JSON.stringify(res.rejected));
  });
  after(async () => server.close());

  async function clearStop(): Promise<void> {
    await server.db
      .prepare(
        `UPDATE operating_state SET emergency_stop = 0, emergency_stop_reason = NULL, emergency_stop_at = NULL,
           emergency_stop_by = NULL, paused = 0, pause_reason = NULL, paused_at = NULL WHERE id = 1`,
      )
      .run();
  }

  async function attemptsFor(businessId: string): Promise<number> {
    return (
      (await server.db.prepare('SELECT COUNT(*) c FROM outreach_attempts WHERE business_id = ?').get(businessId)) as {
        c: number;
      }
    ).c;
  }

  // ------------------------------------------------- (d) allowlist -------

  test('the allowlist and test-call routes are owner-only, CSRF and reauth gated', async () => {
    assert.equal((await anonymous.get('/api/telephony/test-call/allowlist')).status, 401);
    assert.equal((await anonymous.post('/api/telephony/test-call', { businessId: 'x' })).status, 401);

    assert.equal((await staffClient.get('/api/telephony/test-call/allowlist')).status, 403);
    assert.equal((await staffClient.post('/api/telephony/test-call', { businessId: 'x' })).status, 403);

    const noCsrf = await ownerClient.request<ErrorBody>('/api/telephony/test-call/allowlist', {
      method: 'POST',
      body: { phoneE164: '+923001112233' },
      csrf: false,
    });
    assert.equal(noCsrf.status, 403, 'CSRF must protect every state-changing route');

    // A fresh owner session has no reauth grant yet.
    const noReauth = await ownerClient.post<ErrorBody>('/api/telephony/test-call/allowlist', {
      phoneE164: '+923001112233',
    });
    assert.equal(noReauth.status, 401, noReauth.raw);
    assert.equal(noReauth.body.error.code, 'reauth_required');

    await reauth();
    const ok = await ownerClient.post<{ id: string; phoneE164: string }>('/api/telephony/test-call/allowlist', {
      phoneE164: '+923001112233',
      label: 'my own phone',
    });
    assert.equal(ok.status, 201, ok.raw);
    assert.equal(ok.body.phoneE164, '+923001112233', 'numbers are stored normalised');
  });

  test('a test call can only dial an allowlisted number — the body cannot redirect it', async () => {
    const lead = await makeLead('TestCall');
    await consentTo(lead.id);

    // 1. Not on the allowlist: refused before the guard, nothing ledgered.
    const refused = await ownerClient.post<ErrorBody>('/api/telephony/test-call', { businessId: lead.id });
    assert.equal(refused.status, 403, refused.raw);
    assert.equal(refused.body.error.code, 'blocked_by_safeguard');
    assert.equal(await attemptsFor(lead.id), 0, 'an unapproved destination never becomes an attempt');
    const callsMade = (await server.db.prepare('SELECT COUNT(*) c FROM calls WHERE business_id = ?').get(lead.id)) as {
      c: number;
    };
    assert.equal(callsMade.c, 0, 'and never becomes a call');

    // 2. Allowlisting somebody ELSE's number does not unlock this lead.
    await allowlist('+923009998877');
    const stillRefused = await ownerClient.post<ErrorBody>('/api/telephony/test-call', {
      businessId: lead.id,
      // A hostile/incorrect body field is ignored: the destination is the
      // lead's stored number, checked against the allowlist.
      phoneE164: '+15551234567',
    });
    assert.equal(stillRefused.status, 403, stillRefused.raw);
    assert.equal(stillRefused.body.error.code, 'blocked_by_safeguard');

    // 3. Allowlist THIS lead's number: the dial proceeds (rehearsal, because
    //    the operating mode is simulation — no real call is placed).
    await allowlist(lead.phoneE164);
    const allowed = await ownerClient.post<TestCallBody>('/api/telephony/test-call', { businessId: lead.id });
    assert.equal(allowed.status, 201, allowed.raw);
    assert.equal(allowed.body.decision, 'allowed');
    assert.equal(allowed.body.simulated, true, 'simulation mode must never dial');
    assert.equal(allowed.body.attempt.mode, 'simulation');

    // 4. Removing the number locks the route again.
    const list = await ownerClient.get<AllowlistBody>('/api/telephony/test-call/allowlist');
    const entry = list.body.items.find((i) => i.phoneE164 === lead.phoneE164);
    assert.ok(entry, 'the allowlist must show the entry that was added');
    const removed = await ownerClient.request(`/api/telephony/test-call/allowlist/${entry!.id}`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 204, removed.raw);

    const lockedAgain = await ownerClient.post<ErrorBody>('/api/telephony/test-call', { businessId: lead.id });
    assert.equal(lockedAgain.status, 403, lockedAgain.raw);
    assert.equal(lockedAgain.body.error.code, 'blocked_by_safeguard');
  });

  test('the test call still runs the whole guard (stop, consent) — no shortcut', async () => {
    const lead = await makeLead('TestGuard');
    await allowlist(lead.phoneE164); // consent deliberately NOT recorded

    // Consent gate: unconfirmed consent blocks with needs_review.
    const noConsent = await ownerClient.post<TestCallBody>('/api/telephony/test-call', { businessId: lead.id });
    assert.equal(noConsent.status, 200, noConsent.raw);
    assert.equal(noConsent.body.decision, 'blocked');
    assert.equal(noConsent.body.attempt.blockedCode, 'needs_review');
    assert.equal(noConsent.body.attempt.mode, 'simulation');

    // STOP ALL blocks a test call exactly like any other outreach.
    await consentTo(lead.id);
    const stopped = await ownerClient.post('/api/state/emergency-stop', { reason: 'test: hold everything' });
    assert.equal(stopped.status, 200, stopped.raw);
    const duringStop = await ownerClient.post<TestCallBody>('/api/telephony/test-call', { businessId: lead.id });
    assert.equal(duringStop.status, 200, duringStop.raw);
    assert.equal(duringStop.body.decision, 'blocked');
    assert.equal(duringStop.body.attempt.blockedCode, 'emergency_stop');

    await clearStop();
    const afterStop = await ownerClient.post<TestCallBody>('/api/telephony/test-call', { businessId: lead.id });
    assert.equal(afterStop.status, 201, afterStop.raw);
    assert.equal(afterStop.body.decision, 'allowed');
  });

  // -------------------------------------------------- (c) hang-up -------

  test('STOP ALL hangs up every call already in flight', async () => {
    const lead = await makeLead('Hangup');
    await insertLiveCall(server.db, 'cal_stop_hangup_1', lead.id, 'CAstopall0000000000000000000001');
    const before = fetchState.calls.length;

    const res = await ownerClient.post<StopBody>('/api/state/emergency-stop', { reason: 'test: hang up active calls' });
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.state.emergencyStop, true, 'the state flip still happens first');
    assert.equal(res.body.hangup.scanned, 1);
    assert.equal(res.body.hangup.hungUp, 1, res.raw);
    assert.equal(res.body.hangup.failed, 0);

    // The provider was asked to end THIS call, by moving it to completed.
    const hangupCall = fetchState.calls.slice(before).find((c) => c.url.includes('/Calls/CAstopall0000000000000000000001'));
    assert.ok(hangupCall, 'the adapter must call the provider hangup endpoint');
    assert.ok(hangupCall!.url.includes('/2010-04-01/Accounts/ACtestcall/Calls/'), hangupCall!.url);
    assert.equal(hangupCall!.init.method, 'POST');
    assert.match(String(hangupCall!.init.body ?? ''), /Status=completed/);

    // The ledger row is closed locally with a factual outcome.
    const row = (await server.db
      .prepare('SELECT status, outcome, ended_at FROM calls WHERE id = ?')
      .get('cal_stop_hangup_1')) as {
      status: string;
      outcome: string;
      ended_at: string | null;
    };
    assert.equal(row.status, 'cancelled');
    assert.equal(row.outcome, 'unanswered', 'nobody had answered, so it is not "answered"');
    assert.ok(row.ended_at);

    await clearStop();
  });

  test('a provider that cannot hang up never aborts the stop', async () => {
    // Same fake, but the provider rejects the hangup.
    const failing = fakeFetch({ status: 500, body: { message: 'internal error' } });
    const failingServer = await startTestServer(TWILIO_ENV, { fetchImpl: failing.fetchImpl });
    try {
      const seeded = await seedOwner(failingServer, { email: 'owner@hangup-failure.test' });
      const client = await loginAs(failingServer, seeded.email, seeded.password);
      const lead = await client.post<{ id: string }>('/api/leads', {
        displayName: 'Hangup Failure Co',
        city: 'Karachi',
        phone: '03007778889',
      });
      assert.equal(lead.status, 201, lead.raw);
      await insertLiveCall(failingServer.db, 'cal_stop_hangup_2', lead.body.id, 'CAstopall0000000000000000000002');

      const res = await client.post<StopBody>('/api/state/emergency-stop', { reason: 'test: provider unreachable' });
      assert.equal(res.status, 200, res.raw);
      assert.equal(res.body.state.emergencyStop, true, 'the stop lands even when the provider does not answer');
      assert.equal(res.body.hangup.scanned, 1);
      assert.equal(res.body.hangup.hungUp, 0);
      assert.equal(res.body.hangup.failed, 1);
      assert.match(res.body.hangup.failures[0]!.message, /500|internal error/i);

      // The row is left alone: the provider may still be ringing it, and we
      // must not pretend it ended.
      const row = (await failingServer.db
        .prepare('SELECT status FROM calls WHERE id = ?')
        .get('cal_stop_hangup_2')) as {
        status: string;
      };
      assert.equal(row.status, 'in_progress', 'a failed hangup is reported, never faked as done');
    } finally {
      await failingServer.close();
    }
  });
});

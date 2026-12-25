/**
 * Owner test calls: the go-live dial that proves the telephony path works.
 *
 * A test call is deliberately the MOST restricted dial in the system, not the
 * least:
 *
 *   1. it is owner-only at the HTTP layer and needs a fresh re-authentication
 *      (a stolen staff session can never turn it into a dial);
 *   2. it can only reach a number the owner has explicitly allowlisted — the
 *      destination is never taken from the request body, it is the lead's own
 *      stored `phone_e164`, checked against `test_call_allowlist`;
 *   3. it then runs through `placeCall()`, i.e. the SAME guard as every other
 *      call: emergency stop, pause, operating mode, consent/suppression
 *      eligibility, the daily call cap, the daily budget and the calling
 *      window. There is no "test mode" that bypasses a safeguard;
 *   4. in simulation mode it rehearses and dials nothing, exactly like any
 *      other call — a real dial needs live mode as well.
 *
 * The allowlist is storage, not a policy: it only ever ADDS a restriction.
 */
import type { DB } from '../../db/index.ts';
import type { Config } from '../../core/config.ts';
import { AppError } from '../../core/errors.ts';
import { newId } from '../../core/ids.ts';
import { nowIso } from '../../core/time.ts';
import { normalizePhone } from '../leads/normalize.ts';
import { placeCall, type OutreachAdapters, type OutreachActor, type PlaceCallResult } from './service.ts';

export interface TestCallAllowlistEntry {
  id: string;
  phoneE164: string;
  label: string | null;
  createdBy: string | null;
  createdAt: string;
}

interface AllowlistRow {
  id: string;
  phone_e164: string;
  label: string | null;
  created_by: string | null;
  created_at: string;
}

function toEntry(r: AllowlistRow): TestCallAllowlistEntry {
  return {
    id: r.id,
    phoneE164: r.phone_e164,
    label: r.label,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

export async function listTestCallAllowlist(db: DB): Promise<TestCallAllowlistEntry[]> {
  const rows = (await db
    .prepare('SELECT * FROM test_call_allowlist ORDER BY created_at DESC, id DESC')
    .all()) as AllowlistRow[];
  return rows.map(toEntry);
}

/** Normalise and store one owner-approved test number. Idempotent per number. */
export async function addTestCallNumber(
  db: DB,
  input: { phoneE164: string; label?: string | null; createdBy: string | null },
): Promise<TestCallAllowlistEntry> {
  const norm = normalizePhone(input.phoneE164);
  if (!norm.valid || !norm.e164) {
    throw new AppError('validation_failed', `Not a dialable phone number (${norm.reason ?? 'invalid format'})`, {
      field: 'phoneE164',
    });
  }
  const existing = (await db.prepare('SELECT * FROM test_call_allowlist WHERE phone_e164 = ?').get(norm.e164)) as
    | AllowlistRow
    | undefined;
  if (existing) return toEntry(existing);

  const id = newId('tca');
  await db
    .prepare(
      'INSERT INTO test_call_allowlist (id, phone_e164, label, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(id, norm.e164, input.label?.trim() || null, input.createdBy, nowIso());
  return toEntry((await db.prepare('SELECT * FROM test_call_allowlist WHERE id = ?').get(id)) as AllowlistRow);
}

export async function removeTestCallNumber(db: DB, id: string): Promise<void> {
  const res = await db.prepare('DELETE FROM test_call_allowlist WHERE id = ?').run(id);
  if (res.changes === 0) throw new AppError('not_found', 'Allowlist entry not found');
}

/** True when the number is explicitly approved for a test dial. */
export async function isTestCallNumberAllowed(db: DB, phoneE164: string): Promise<boolean> {
  const row = await db.prepare('SELECT 1 AS ok FROM test_call_allowlist WHERE phone_e164 = ?').get(phoneE164);
  return row !== undefined;
}

export interface PlaceTestCallInput {
  businessId: string;
  actor: OutreachActor;
  idempotencyKey?: string | null;
  adapters?: OutreachAdapters;
}

/**
 * Place an owner test call to a lead whose number is on the allowlist.
 *
 * The destination comes from the DATABASE (the lead's stored number), never
 * from the request body, so there is no parameter to tamper with: the only
 * question is whether that number was approved for testing.
 */
export async function placeTestCall(
  db: DB,
  cfg: Config,
  input: PlaceTestCallInput,
): Promise<PlaceCallResult> {
  const lead = (await db.prepare('SELECT id, phone_e164 FROM businesses WHERE id = ?').get(input.businessId)) as
    | { id: string; phone_e164: string | null }
    | undefined;
  if (!lead) throw new AppError('not_found', 'Lead not found');

  if (!lead.phone_e164) {
    throw new AppError('validation_failed', 'This lead has no phone number, so there is nothing to test-dial', {
      businessId: lead.id,
    });
  }

  if (!(await isTestCallNumberAllowed(db, lead.phone_e164))) {
    // Refused BEFORE the guard runs and before any counter is touched: an
    // unapproved destination never becomes an attempt, a dial or a ledger row.
    throw new AppError(
      'blocked_by_safeguard',
      'This number is not on the test-call allowlist. Add it first (owner only) so a test dial can only ever reach a number you approved.',
      { phoneE164: lead.phone_e164 },
    );
  }

  // Owner-initiated 'callback': the same path as the normal call route, so the
  // guard, the ledger, the daily cap and the consent gate all apply unchanged.
  return placeCall(db, cfg, {
    businessId: input.businessId,
    purpose: 'callback',
    idempotencyKey: input.idempotencyKey ?? null,
    actor: input.actor,
    adapters: input.adapters,
  });
}

/**
 * STOP ALL: hang up the calls that are already in flight.
 *
 * `emergencyStop()` flips the database state so no NEW outbound action can be
 * placed; this is the other half of the promise — a stop that leaves a live
 * human talking to the agent is not a stop. It is called by the emergency-stop
 * route immediately after the state flips, so the ordering is always:
 *
 *   1. state flips to emergency-stop (every subsequent dial is blocked),
 *   2. every active call is asked to end at the provider,
 *   3. each row is closed locally with a FACTUAL outcome (answered only when
 *      the provider had already reported the call connected),
 *   4. the provider's own status callback, when it arrives, refines the row
 *      idempotently through the normal webhook path.
 *
 * A provider that cannot be reached must not abort the stop: failures are
 * collected and reported, the remaining calls are still hung up, and the
 * per-turn state re-check in the duplex session ends any media conversation
 * that outlives its provider call.
 */
import type { DB } from '../../db/index.ts';
import type { TelephonyPort } from '../../adapters/types.ts';

/** The same in-flight set the in-flight-per-lead guard uses. */
const ACTIVE_CALL_STATUSES = "('queued','initiated','ringing','in_progress')";

const ACTIVE_CALLS_SQL = `SELECT id, provider_call_id, status
  FROM calls
 WHERE simulation = 0
   AND provider_call_id IS NOT NULL
   AND status IN ${ACTIVE_CALL_STATUSES}`;

export interface HangupFailure {
  callId: string;
  providerCallId: string;
  /** Redacted provider message — never contains credentials. */
  message: string;
}

export interface HangupSummary {
  /** Active, live calls found in the ledger. */
  scanned: number;
  /** Calls the provider confirmed it ended (or had already ended). */
  hungUp: number;
  /** Calls we could NOT end — the caller must surface these. */
  failed: number;
  failures: HangupFailure[];
}

/**
 * Hang up every active live call. Never throws: one bad call must not stop
 * the rest, and the caller (the STOP ALL route) has already succeeded at the
 * part that matters most — the state flip that blocks new dials.
 */
export async function hangupActiveCalls(db: DB, telephony: TelephonyPort | null): Promise<HangupSummary> {
  const rows = (await db.prepare(ACTIVE_CALLS_SQL).all()) as {
    id: string;
    provider_call_id: string;
    status: string;
  }[];
  const summary: HangupSummary = { scanned: rows.length, hungUp: 0, failed: 0, failures: [] };
  if (rows.length === 0) return summary;

  if (!telephony) {
    // The calls were placed through an adapter that is no longer installed:
    // we cannot reach the provider, and pretending otherwise would be a lie.
    summary.failed = rows.length;
    summary.failures = rows.map((r) => ({
      callId: r.id,
      providerCallId: r.provider_call_id,
      message: 'no telephony adapter is installed; the provider call could not be ended',
    }));
    return summary;
  }

  const at = new Date().toISOString();
  for (const row of rows) {
    try {
      await telephony.hangupCall({ providerCallId: row.provider_call_id });
    } catch (err) {
      summary.failed += 1;
      summary.failures.push({
        callId: row.id,
        providerCallId: row.provider_call_id,
        message: err instanceof Error ? err.message : 'unknown provider failure',
      });
      continue; // leave the row alone: the provider may still be ringing it
    }
    // Factual close: 'answered' only when the provider had already reported
    // the call as connected; anything still pre-answer is 'unanswered'.
    await db
      .prepare(
        `UPDATE calls
            SET status = 'cancelled',
                ended_at = COALESCE(ended_at, ?),
                outcome = CASE WHEN answered_at IS NOT NULL THEN 'answered' ELSE 'unanswered' END,
                updated_at = ?
          WHERE id = ?`,
      )
      .run(at, at, row.id);
    summary.hungUp += 1;
  }
  return summary;
}

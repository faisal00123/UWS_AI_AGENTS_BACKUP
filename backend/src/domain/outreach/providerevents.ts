/**
 * Provider event ingestion (Section 3.6 / Phase 7).
 *
 * Every callback from a provider (Twilio status, Meta delivery receipt,
 * inbound WhatsApp message) enters through `ingestProviderEvent`:
 *
 *  - IDEMPOTENT: (provider, event_id) is UNIQUE in `provider_events`; a
 *    replayed webhook increments `duplicate_count` and changes nothing else,
 *    so a provider that retries can never double-apply a delivery receipt or
 *    double-count a suppression.
 *  - AUDITABLE: the raw payload is stored once, with the apply result, so a
 *    reconciliation question ("did Meta really report this as read?") has an
 *    answer.
 *  - CONSERVATIVE: an event that matches nothing (unknown call/message/sender)
 *    is recorded as `ignored` with a reason — never an error, never a guess.
 *
 * Opt-out handling lives here too: an inbound STOP-class message from a known
 * number suppresses the lead IMMEDIATELY (authoritative, append-only) before
 * anything else is recorded, so even a later crash cannot un-suppress them.
 */
import type { DB } from "../../db/index.ts";
import { tx } from "../../db/index.ts";
import type { Config } from "../../core/config.ts";
import { nowIso } from "../../core/time.ts";
import { recordInteraction } from "../pipeline/interactions.ts";
import { suppress } from "../eligibility/service.ts";
import { notify } from "../notifications/service.ts";

export type EventResult = "applied" | "duplicate" | "ignored";

export interface ProviderEventInput {
  provider: string;
  /** Stable unique id for this event (provider-specific, dedupe key). */
  eventId: string;
  eventType: string;
  resourceType: "call" | "message" | "unknown";
  resourceId: string | null;
  payload: unknown;
}

export interface IngestOutcome {
  result: EventResult;
  detail: string;
}

/**
 * Idempotently record an event and apply it. `apply` runs inside the same
 * transaction as the event row; returning null means "nothing matched" and is
 * stored as an ignored result.
 */
export async function ingestProviderEvent(
  db: DB,
  input: ProviderEventInput,
  apply: (payload: unknown) => string | null | Promise<string | null>,
): Promise<IngestOutcome> {
  const at = nowIso();
  let eventId: number;
  try {
    const baseSql = `INSERT INTO provider_events (provider, event_id, event_type, resource_type, resource_id, payload_json, received_at, processed_at, process_result)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const sql = db.dialect === "postgres" ? baseSql + " RETURNING id" : baseSql;
    const res = await db
      .prepare(sql)
      .run(
        input.provider,
        input.eventId,
        input.eventType,
        input.resourceType,
        input.resourceId,
        JSON.stringify(input.payload ?? null),
        at,
        at,
        "pending",
      );
    eventId = Number(res.lastInsertRowid);
  } catch (err) {
    const msg = (err as Error).message ?? "";
    if (msg.includes("UNIQUE") || msg.includes("ux_provider_events")) {
      await db
        .prepare(
          `UPDATE provider_events SET duplicate_count = duplicate_count + 1
          WHERE provider = ? AND event_id = ?`,
        )
        .run(input.provider, input.eventId);
      return {
        result: "duplicate",
        detail: "Event already ingested; duplicate ignored",
      };
    }
    throw err;
  }

  const detail = await tx(db, async () => {
    const applied = await apply(input.payload);
    const d = applied ?? "No matching resource; event recorded but not applied";
    await db
      .prepare(`UPDATE provider_events SET process_result = ? WHERE id = ?`)
      .run(applied ? `applied: ${d}` : `ignored: ${d}`, eventId);
    return d;
  });

  return detail.startsWith("No matching") || !detail ?
      { result: "ignored", detail }
    : { result: "applied", detail };
}

// --------------------------------------------------------------- applying ---

/** Twilio CallStatus -> our calls.status vocabulary. */
const TWILIO_CALL_STATUS: Record<string, string> = {
  queued: "queued",
  initiated: "queued",
  ringing: "ringing",
  "in-progress": "in_progress",
  in_progress: "in_progress",
  completed: "completed",
  busy: "busy",
  "no-answer": "no_answer",
  no_answer: "no_answer",
  failed: "failed",
  canceled: "cancelled",
  cancelled: "cancelled",
};

export interface TwilioCallCallback {
  CallSid?: string;
  CallStatus?: string;
  CallDuration?: string;
  businessId?: string;
  attemptId?: string;
}

/** Apply one Twilio status callback. Returns detail, or null if unknown. */
export async function applyCallStatusEvent(
  db: DB,
  payload: unknown,
): Promise<string | null> {
  const p = (payload ?? {}) as TwilioCallCallback;
  if (!p.CallSid) return null;
  const call = (await db
    .prepare("SELECT id, status FROM calls WHERE provider_call_id = ?")
    .get(p.CallSid)) as { id: string; status: string } | undefined;
  if (!call) return null;

  const mapped = p.CallStatus ? TWILIO_CALL_STATUS[p.CallStatus] : undefined;
  if (!mapped) return null;

  const at = nowIso();
  const duration = p.CallDuration ? Number.parseInt(p.CallDuration, 10) : null;
  const terminal = [
    "completed",
    "busy",
    "no_answer",
    "failed",
    "cancelled",
  ].includes(mapped);

  // Outcome is only asserted from facts the provider reported.
  let outcome: string | null = null;
  if (mapped === "completed")
    outcome = duration && duration > 0 ? "answered" : "unanswered";
  else if (
    mapped === "busy" ||
    mapped === "no_answer" ||
    mapped === "cancelled"
  )
    outcome = "unanswered";
  else if (mapped === "failed") outcome = "failed";

  await db
    .prepare(
      `UPDATE calls
        SET status = ?,
            answered_at = CASE WHEN ? = 1 AND answered_at IS NULL THEN ? ELSE answered_at END,
            ended_at = CASE WHEN ? = 1 THEN ? ELSE ended_at END,
            duration_seconds = CASE WHEN ? = 1 AND ? IS NOT NULL THEN ? ELSE duration_seconds END,
            outcome = COALESCE(?, outcome),
            updated_at = ?
      WHERE id = ?`,
    )
    .run(
      mapped,
      mapped === "in_progress" ? 1 : 0,
      at,
      terminal ? 1 : 0,
      at,
      terminal ? 1 : 0,
      duration,
      duration,
      outcome,
      at,
      call.id,
    );
  return `call ${p.CallSid} -> ${mapped}`;
}

export interface MetaMessageStatus {
  id?: string;
  status?: string;
  timestamp?: string;
  errors?: { code?: number; message?: string }[];
}

/** Apply one Meta delivery status. Returns detail, or null if unknown. */
export async function applyMessageStatusEvent(
  db: DB,
  payload: unknown,
): Promise<string | null> {
  const p = (payload ?? {}) as MetaMessageStatus;
  if (!p.id || !p.status) return null;
  const msg = (await db
    .prepare("SELECT id FROM messages WHERE provider_message_id = ?")
    .get(p.id)) as { id: string } | undefined;
  if (!msg) return null;

  // Meta statuses map onto ours; unknown values are recorded as 'unknown'.
  const mapped =
    (
      ["sent", "delivered", "read", "failed", "rejected", "blocked"].includes(
        p.status,
      )
    ) ?
      p.status
    : "unknown";
  const err = p.errors?.[0];
  await db
    .prepare(
      `UPDATE messages
        SET status = ?, status_source = 'provider_event', last_status_at = ?,
            error_code = COALESCE(?, error_code), error_detail = COALESCE(?, error_detail),
            updated_at = ?
      WHERE id = ?`,
    )
    .run(
      mapped,
      nowIso(),
      err?.code != null ? String(err.code) : null,
      err?.message ?? null,
      nowIso(),
      msg.id,
    );
  return `message ${p.id} -> ${mapped}`;
}

/** Words that unambiguously mean "never contact me again". */
const OPT_OUT_WORDS = [
  "stop",
  "stop texting",
  "stop calling",
  "unsubscribe",
  "opt out",
  "optout",
  "remove me",
  "remove my number",
  "do not call",
  "don't call",
  "no messages",
  "band karo",
  "ruk jao",
];

/** Words that unambiguously mean "yes, you may contact me" (Phase 11A). */
const OPT_IN_WORDS = [
  "yes",
  "ok",
  "okay",
  "interested",
  "interested yes",
  "sure",
  "haan",
  "han",
  "bilkul",
  "theek hai",
  "chalo",
  "continue",
  "keep me updated",
  "send portfolio",
  "haan bhejo",
];

export function isOptOutText(body: string): boolean {
  const t = body
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "");
  return OPT_OUT_WORDS.includes(t);
}

/**
 * Opt-IN detection (Phase 11A): a known sender explicitly consenting to
 * contact. Policy:
 *  - records an inbound interaction + notifies the owner (dashboard/email);
 *  - does NOT automatically lift an existing suppression — suppression is
 *    append-only and only an owner action may remove it (kept for 11B where
 *    the owner reviews and approves unsuppression explicitly).
 */
export function isOptInText(body: string): boolean {
  const t = body
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "");
  return OPT_IN_WORDS.includes(t);
}

interface MetaInboundMessage {
  id?: string;
  from?: string;
  type?: string;
  timestamp?: string;
  text?: { body?: string };
}

interface MetaInboundPayload {
  value?: {
    messages?: MetaInboundMessage[];
  };
}

/**
 * Apply an inbound WhatsApp message for a known sender:
 *   1. opt-out words -> suppress FIRST (authoritative, survives everything)
 *   2. opt-in words  -> record consent + notify owner (does NOT auto-lift an
 *      existing suppression: that stays an explicit owner action, 11B)
 *   3. record an inbound interaction (real customer contact: direction
 *      'inbound', simulation 0)
 * Returns detail, or null when no lead matches the sender.
 */
export async function applyInboundMessageEvent(
  db: DB,
  payload: unknown,
  cfg?: Config,
): Promise<string | null> {
  const p = (payload ?? {}) as MetaInboundPayload;
  const msg = p.value?.messages?.[0];
  if (!msg?.from || !msg.id) return null;

  const raw = msg.from.trim();
  const e164 = raw.startsWith("+") ? raw : `+${raw}`;
  const lead = (await db
    .prepare(
      `SELECT id, display_name FROM businesses
        WHERE (whatsapp_e164 IS NOT NULL AND whatsapp_e164 = ?)
           OR (phone_e164 IS NOT NULL AND phone_e164 = ?)
        ORDER BY merged_into_id IS NULL DESC, created_at ASC LIMIT 1`,
    )
    .get(e164, e164)) as { id: string; display_name: string } | undefined;
  if (!lead) return null;

  const body = msg.type === "text" ? (msg.text?.body ?? "") : "";
  const optedOut = body.length > 0 && isOptOutText(body);
  const optedIn = !optedOut && body.length > 0 && isOptInText(body);

  // 1. Suppression first: append-only and authoritative.
  if (optedOut) {
    await suppress(db, {
      businessId: lead.id,
      scope: "business",
      reason: "opt_out",
      source: "message",
      evidence: `WhatsApp inbound "${body.slice(0, 60)}" (${msg.id})`,
      createdBy: null,
    });
  }

  // 2. Timeline entry. Preview truncated; full payload already in provider_events.
  const preview =
    msg.type === "text" ?
      body.slice(0, 200)
    : `(non-text inbound: ${msg.type ?? "unknown type"})`;
  await recordInteraction(db, {
    businessId: lead.id,
    kind: "whatsapp_message",
    direction: "inbound",
    summary:
      optedOut ? `Inbound WhatsApp OPT-OUT: "${preview}"`
      : optedIn ? `Inbound WhatsApp OPT-IN: "${preview}"`
      : `Inbound WhatsApp: ${preview}`,
    outcome:
      optedOut ? "opted_out"
      : optedIn ? "opt_in_received"
      : "inbound_received",
    evidence: {
      providerMessageId: msg.id,
      optOut: optedOut,
      optIn: optedIn,
      simulated: false,
    },
    occurredAt:
      msg.timestamp ?
        new Date(Number(msg.timestamp) * 1000).toISOString()
      : null,
    simulation: false,
  });

  // 2b. Opt-in: notify the owner (dashboard/email per destinations). The
  //     suppression list is NOT modified — consent to contact does not by
  //     itself erase a prior STOP (append-only policy; owner approves any
  //     unsuppression explicitly in 11B).
  if (optedIn && cfg) {
    try {
      await notify(db, cfg, {
        kind: "whatsapp_opt_in",
        severity: "info",
        title: `WhatsApp opt-in from ${lead.display_name}`,
        body:
          `Sender ${e164} replied with an opt-in message: "${body.slice(0, 120)}". ` +
          `Lead ${lead.id} may now be contacted — review any existing suppression before outreach.`,
        dedupeKey: `whatsapp_opt_in:${lead.id}:${msg.id}`,
        entityType: "business",
        entityId: lead.id,
      });
    } catch {
      // notification failure must never break webhook processing
    }
  }

  if (optedOut) {
    return `inbound opt-out from ${e164} suppressed lead ${lead.id}`;
  }
  if (optedIn) {
    return `inbound opt-in from ${e164} recorded for lead ${lead.id} (owner notified)`;
  }
  return `inbound message from ${e164} recorded for lead ${lead.id}`;
}

// --------------------------------------------------------------- Retell ----

/** Retell call_status -> our calls.status vocabulary. */
const RETELL_CALL_STATUS: Record<string, string> = {
  registered: "queued",
  ongoing: "in_progress",
  ended: "completed",
  error: "failed",
};

interface RetellCallPayload {
  event?: string;
  call?: {
    call_id?: string;
    call_status?: string;
    duration_ms?: number;
    transcript?: string;
    disconnection_reason?: string;
    metadata?: { businessId?: string; attemptId?: string };
    call_analysis?: {
      call_summary?: string;
      user_sentiment?: string;
      call_successful?: boolean;
      custom_analysis_data?: Record<string, unknown>;
    };
  };
}

/**
 * Apply one Retell webhook event. Status and duration land on the calls row
 * matched by provider_call_id. Transcript and analysis are saved only from
 * call_analyzed, never from call_ended. Opt-out suppression runs first.
 */
export async function applyRetellCallEvent(
  db: DB,
  payload: unknown,
): Promise<string | null> {
  const p = (payload ?? {}) as RetellCallPayload;
  const callData = p.call;
  if (!callData?.call_id) return null;

  const call = (await db
    .prepare(
      "SELECT id, business_id, status FROM calls WHERE provider_call_id = ?",
    )
    .get(callData.call_id)) as
    | { id: string; business_id: string; status: string }
    | undefined;
  if (!call) return null;

  const mapped =
    callData.call_status ? RETELL_CALL_STATUS[callData.call_status] : undefined;
  const at = nowIso();
  const durationSeconds =
    typeof callData.duration_ms === "number" ?
      Math.round(callData.duration_ms / 1000)
    : null;
  const terminal = mapped === "completed" || mapped === "failed";

  let outcome: string | null = null;
  if (mapped === "completed") {
    outcome =
      durationSeconds && durationSeconds > 0 ? "answered" : "unanswered";
  } else if (mapped === "failed") {
    outcome = "failed";
  }

  if (mapped) {
    await db
      .prepare(
        `UPDATE calls
            SET status = ?,
                answered_at = CASE WHEN ? = 1 AND answered_at IS NULL THEN ? ELSE answered_at END,
                ended_at = CASE WHEN ? = 1 THEN ? ELSE ended_at END,
                duration_seconds = CASE WHEN ? IS NOT NULL THEN ? ELSE duration_seconds END,
                outcome = COALESCE(?, outcome),
                updated_at = ?
          WHERE id = ?`,
      )
      .run(
        mapped,
        mapped === "in_progress" ? 1 : 0,
        at,
        terminal ? 1 : 0,
        at,
        durationSeconds,
        durationSeconds,
        outcome,
        at,
        call.id,
      );
  }

  if (p.event !== "call_analyzed") {
    return `retell call ${callData.call_id} -> ${mapped ?? "recorded"}`;
  }

  const analysis = callData.call_analysis;
  const custom = analysis?.custom_analysis_data ?? {};
  const optedOut =
    custom["opt_out"] === true ||
    custom["do_not_call"] === true ||
    callData.disconnection_reason === "user_hangup_opt_out";

  if (optedOut) {
    await suppress(db, {
      businessId: call.business_id,
      scope: "business",
      reason: "opt_out",
      source: "call",
      evidence: `Retell call opt-out (${callData.call_id})`,
      createdBy: null,
    });
  }

  const summaryParts = [
    analysis?.call_summary ? `Summary: ${analysis.call_summary}` : null,
    custom["email"] ? `Email captured: ${String(custom["email"])}` : null,
    custom["interest_level"] ?
      `Interest: ${String(custom["interest_level"])}`
    : null,
    custom["next_step"] ? `Next step: ${String(custom["next_step"])}` : null,
    callData.transcript ? `Transcript:\n${callData.transcript}` : null,
  ].filter(Boolean);

  await recordInteraction(db, {
    businessId: call.business_id,
    kind: "call",
    direction: "outbound",
    summary:
      summaryParts.length > 0 ?
        summaryParts.join("\n")
      : "Retell call analyzed, no summary returned",
    outcome: optedOut ? "opt_out" : (outcome ?? "unknown"),
    evidence: {
      providerCallId: callData.call_id,
      event: p.event,
      simulated: false,
    },
    simulation: false,
    createdBy: null,
  });

  return `retell call ${callData.call_id} analyzed${optedOut ? ", opt-out suppressed" : ""}`;
}

/**
 * One-click email outreach to discovered leads.
 *
 * Picks only leads that have an email and email_outreach_status='not_sent',
 * sends the generic UWS services email through the configured SMTP adapter,
 * then marks the lead 'sent' with email_sent_at so the next click only
 * reaches new leads. Suppressed leads are marked 'suppressed' and skipped.
 * Failed sends are marked 'failed' and can be retried by resetting status.
 *
 * Safety: real sending requires LIVE mode, outreach not paused, no
 * emergency stop, and the email integration enabled. Test send goes to one
 * owner-chosen address and marks nobody.
 */
import type { DB } from "../../db/index.ts";
import type { Config } from "../../core/config.ts";
import { AppError } from "../../core/errors.ts";
import { newId } from "../../core/ids.ts";
import { nowIso } from "../../core/time.ts";
import { recordAudit } from "../audit/service.ts";
import { isIntegrationEnabled } from "../integrations/service.ts";
import { getOperatingState, type Actor } from "../state/service.ts";
import type { AdapterRegistry } from "../../adapters/registry.ts";

export const EMAIL_TEMPLATE_KEY = "uws_services_v1";
export const MAX_EMAILS_PER_CLICK = 20;
const DELAY_BETWEEN_SENDS_MS = 1000;

export function buildServicesEmail(lead: {
  displayName: string;
  city: string | null;
}): { subject: string; text: string } {
  const city = lead.city?.trim() ? ` in ${lead.city.trim()}` : "";
  return {
    subject: `Website and AI agent services for ${lead.displayName}`,
    text: [
      `Hi ${lead.displayName} team,`,
      "",
      `We found your business${city} and wanted to introduce Lumen Edge.`,
      "",
      "We help businesses with:",
      "- Professional websites that bring in customers",
      "- AI agents that answer customer calls and messages, day and night",
      "- Automation for follow-ups, bookings, and lead handling",
      "",
      "If you want, we can show you a free demo built around your business, no commitment.",
      "",
      "Reply to this email and we will set it up.",
      "",
      "Best regards,",
      "Lumen Edge",
      "",
      "Not interested? Reply STOP and we will not email you again.",
    ].join("\n"),
  };
}

interface ReadyLead {
  id: string;
  display_name: string;
  city: string | null;
  email: string;
}

export async function getEmailOutreachStatus(db: DB): Promise<{
  ready: number;
  sent: number;
  failed: number;
  suppressed: number;
  templateKey: string;
  subjectPreview: string;
  bodyPreview: string;
}> {
  const rows = (await db
    .prepare(
      `SELECT email_outreach_status AS status, COUNT(*) AS c
       FROM businesses
       WHERE merged_into_id IS NULL AND email IS NOT NULL AND email <> ''
       GROUP BY email_outreach_status`,
    )
    .all()) as Array<{ status: string; c: number }>;
  const by = new Map(rows.map((r) => [r.status, Number(r.c)]));
  const preview = buildServicesEmail({
    displayName: "Your Business",
    city: "Karachi",
  });
  return {
    ready: by.get("not_sent") ?? 0,
    sent: by.get("sent") ?? 0,
    failed: by.get("failed") ?? 0,
    suppressed: by.get("suppressed") ?? 0,
    templateKey: EMAIL_TEMPLATE_KEY,
    subjectPreview: preview.subject,
    bodyPreview: preview.text,
  };
}

async function assertCanSend(
  db: DB,
  cfg: Config,
  registry: AdapterRegistry,
): Promise<void> {
  if (!(await isIntegrationEnabled(db, cfg, "email"))) {
    throw new AppError(
      "blocked_by_safeguard",
      "Email integration is disabled. Enable it on the System page first.",
      {
        integration: "email",
      },
    );
  }
  if (!registry.email) {
    throw new AppError(
      "provider_unavailable",
      "Email SMTP is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS and MAIL_FROM.",
      {
        integration: "email",
      },
    );
  }
  const state = await getOperatingState(db);
  if (state.emergencyStop) {
    throw new AppError(
      "blocked_by_safeguard",
      "Emergency stop is active. Clear it before sending email.",
    );
  }
  if (state.mode !== "live") {
    throw new AppError(
      "mode_is_simulation",
      "System is in simulation mode. Switch to LIVE mode before sending real email.",
    );
  }
  if (state.paused) {
    throw new AppError(
      "blocked_by_safeguard",
      "Outreach is paused. Resume outreach before sending email.",
    );
  }
}

export async function sendTestEmail(
  db: DB,
  cfg: Config,
  registry: AdapterRegistry,
  input: { to: string },
  actor: Actor,
): Promise<{ to: string; messageId: string }> {
  if (!registry.email) {
    throw new AppError(
      "provider_unavailable",
      "Email SMTP is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS and MAIL_FROM.",
      {
        integration: "email",
      },
    );
  }
  const mail = buildServicesEmail({
    displayName: "Test Business",
    city: "Karachi",
  });
  const res = await registry.email.send({
    to: input.to,
    subject: `[TEST] ${mail.subject}`,
    text: mail.text,
  });
  await recordAudit(db, {
    actorUserId: actor.userId,
    actorLabel: actor.label,
    action: "email_outreach.test_sent",
    entityType: "email_outreach",
    entityId: EMAIL_TEMPLATE_KEY,
    summary: `Test services email sent to ${input.to}`,
    details: { to: input.to, messageId: res.messageId },
  });
  return { to: input.to, messageId: res.messageId };
}

export interface SendNewLeadsResult {
  attempted: number;
  sent: number;
  failed: number;
  suppressed: number;
  remainingReady: number;
}

export async function sendEmailsToNewLeads(
  db: DB,
  cfg: Config,
  registry: AdapterRegistry,
  input: { limit?: number },
  actor: Actor,
): Promise<SendNewLeadsResult> {
  await assertCanSend(db, cfg, registry);
  const limit = Math.min(
    MAX_EMAILS_PER_CLICK,
    Math.max(1, input.limit ?? MAX_EMAILS_PER_CLICK),
  );

  const leads = (await db
    .prepare(
      `SELECT id, display_name, city, email
       FROM businesses
       WHERE merged_into_id IS NULL
         AND email IS NOT NULL AND email <> ''
         AND email_outreach_status = 'not_sent'
       ORDER BY created_at ASC
       LIMIT ?`,
    )
    .all(limit)) as ReadyLead[];

  let sent = 0;
  let failed = 0;
  let suppressed = 0;

  for (const [index, lead] of leads.entries()) {
    const suppression = (await db
      .prepare(
        `SELECT id FROM suppression_list
         WHERE business_id = ? OR (scope = 'email' AND lower(email) = lower(?))
         LIMIT 1`,
      )
      .get(lead.id, lead.email)) as { id: string } | undefined;

    if (suppression) {
      await db
        .prepare(
          `UPDATE businesses SET email_outreach_status = 'suppressed' WHERE id = ?`,
        )
        .run(lead.id);
      suppressed += 1;
      continue;
    }

    const mail = buildServicesEmail({
      displayName: lead.display_name,
      city: lead.city,
    });
    const at = nowIso();
    try {
      const res = await registry.email!.send({
        to: lead.email,
        subject: mail.subject,
        text: mail.text,
      });
      await db
        .prepare(
          `UPDATE businesses
           SET email_outreach_status = 'sent', email_sent_at = ?, email_template_key = ?
           WHERE id = ?`,
        )
        .run(at, EMAIL_TEMPLATE_KEY, lead.id);
      await db
        .prepare(
          `INSERT INTO messages (id, attempt_id, business_id, channel, provider, provider_message_id, template_key,
             purpose, number_used, number_source, body_preview, status, status_source, error_code, error_detail,
             simulation, counts_against_daily_limit, daily_bucket, cost_minor, cost_currency, cost_state,
             sent_at, last_status_at, created_at, updated_at)
           VALUES (?, NULL, ?, 'email', ?, ?, ?, 'proposal', NULL, NULL, ?, 'sent', 'provider_event', NULL, NULL,
             0, 1, ?, NULL, NULL, 'unavailable', ?, ?, ?, ?)`,
        )
        .run(
          newId("msg"),
          lead.id,
          registry.email!.key,
          res.messageId,
          EMAIL_TEMPLATE_KEY,
          `${mail.subject}\n${mail.text}`.slice(0, 500),
          at.slice(0, 10),
          at,
          at,
          at,
          at,
        );
      sent += 1;
    } catch (err) {
      await db
        .prepare(
          `UPDATE businesses
           SET email_outreach_status = 'failed', email_template_key = ?
           WHERE id = ?`,
        )
        .run(EMAIL_TEMPLATE_KEY, lead.id);
      failed += 1;
      await recordAudit(db, {
        actorUserId: actor.userId,
        actorLabel: actor.label,
        action: "email_outreach.send_failed",
        entityType: "business",
        entityId: lead.id,
        summary: `Services email failed for ${lead.display_name}`,
        details: {
          error:
            err instanceof Error ? err.message.slice(0, 300) : "send failed",
        },
      });
    }

    if (index < leads.length - 1) {
      await new Promise((resolve) =>
        setTimeout(resolve, DELAY_BETWEEN_SENDS_MS),
      );
    }
  }

  const status = await getEmailOutreachStatus(db);
  await recordAudit(db, {
    actorUserId: actor.userId,
    actorLabel: actor.label,
    action: "email_outreach.batch_sent",
    entityType: "email_outreach",
    entityId: EMAIL_TEMPLATE_KEY,
    summary: `Email outreach batch: ${sent} sent, ${failed} failed, ${suppressed} suppressed, ${status.ready} still ready`,
    details: {
      attempted: leads.length,
      sent,
      failed,
      suppressed,
      remainingReady: status.ready,
    },
  });

  return {
    attempted: leads.length,
    sent,
    failed,
    suppressed,
    remainingReady: status.ready,
  };
}

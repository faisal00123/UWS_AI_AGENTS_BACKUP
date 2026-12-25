/**
 * Lead repository: list/search/filter/paginate, detail aggregation, safe
 * edits (audited), stage changes (evidence enforced) and creation.
 *
 * Every mutation writes an audit event; conflicting values are never silently
 * overwritten - the previous value is recorded.
 */
import type { DB } from "../../db/index.ts";
import { AppError, notFound } from "../../core/errors.ts";
import { newId } from "../../core/ids.ts";
import { nowIso } from "../../core/time.ts";
import { recordAudit } from "../audit/service.ts";
import {
  findDuplicate,
  flagForReview,
  markMerged,
  reconcileSurvivor,
  recordMerge,
  type LeadCandidate,
} from "./dedupe.ts";
import {
  isMachineMailbox,
  normalizeCity,
  normalizeEmail,
  normalizeName,
  normalizePhone,
  normalizeWebsite,
} from "./normalize.ts";

export type LeadStage =
  | "new_lead"
  | "website_analyzed"
  | "eligible_to_contact"
  | "call_attempted"
  | "contacted"
  | "interested"
  | "qualified"
  | "meeting_callback"
  | "proposal_sent"
  | "negotiation"
  | "won"
  | "lost";

export const LEAD_STAGES: LeadStage[] = [
  "new_lead",
  "website_analyzed",
  "eligible_to_contact",
  "call_attempted",
  "contacted",
  "interested",
  "qualified",
  "meeting_callback",
  "proposal_sent",
  "negotiation",
  "won",
  "lost",
];

/** Stages that cannot be reached without a supporting interaction record. */
export const STAGES_REQUIRING_EVIDENCE: LeadStage[] = [
  "contacted",
  "interested",
  "qualified",
];

export interface LeadListQuery {
  q?: string;
  stage?: string | string[];
  city?: string;
  category?: string;
  eligibility?: string;
  emailStatus?: string;
  hasEmail?: boolean;
  minScore?: number;
  maxScore?: number;
  needsReview?: boolean;
  duplicatesOnly?: boolean;
  source?: string;
  salesStatus?: string;
  unique?: "unique" | "duplicates" | "needs_review";
  contact?:
    | "has_email"
    | "has_phone"
    | "has_website"
    | "email_and_phone"
    | "missing_email";
  discovered?: "today" | "7d" | "30d";
  /** Calendar range on discovered_at, YYYY-MM-DD, Asia/Karachi days,
   *  both ends inclusive (Salman/Faisal filtration v2, 2026-12-15). */
  discoveredFrom?: string;
  discoveredTo?: string;
  sort?: "score" | "discovered_at" | "name" | "stage";
  order?: "asc" | "desc";
  page?: number;
  pageSize?: number;
  /** Include rows merged into another lead (default false). */
  includeMerged?: boolean;
}

export interface LeadListItem {
  id: string;
  displayName: string;
  category: string | null;
  city: string | null;
  /** Physical address when the source record carried one (never invented). */
  address: string | null;
  websiteUrl: string | null;
  phoneE164: string | null;
  email: string | null;
  stage: LeadStage;
  score: number | null;
  scoreBand: string | null;
  eligibilityState: string;
  interestLevel: string;
  qualificationStatus: string;
  duplicateStatus: string;
  sourceType: string;
  sourceRef?: string | null;
  discoveredAt: string;
  updatedAt: string;
  emailOutreachStatus: string;
  emailSentAt: string | null;
  salesStatus: string | null;
  salesRemarks: string | null;
}

export interface LeadListResult {
  items: LeadListItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/**
 * Shared WHERE builder for the list and the filtered export, so the
 * PDF/Excel download always matches exactly what the filters show.
 */
function buildLeadWhere(query: LeadListQuery): {
  clause: string;
  params: unknown[];
} {
  const where: string[] = [];
  const params: unknown[] = [];

  if (!query.includeMerged) where.push("merged_into_id IS NULL");
  if (query.q) {
    where.push(
      "(display_name LIKE ? ESCAPE '\\' OR city LIKE ? ESCAPE '\\'" +
        " OR website_host LIKE ? ESCAPE '\\' OR phone_e164 LIKE ? ESCAPE '\\')",
    );
    // Escape LIKE wildcards (and the escape char itself) so the user's `%`
    // and `_` are matched LITERALLY: deleting them instead made `50%` search
    // for `50` and `a_b` match `ab`.
    const like = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    params.push(like, like, like, like);
  }
  if (query.stage) {
    const stages = Array.isArray(query.stage) ? query.stage : [query.stage];
    const clean = stages.filter((s) => LEAD_STAGES.includes(s as LeadStage));
    if (clean.length > 0) {
      where.push(`stage IN (${clean.map(() => "?").join(",")})`);
      params.push(...clean);
    }
  }
  // City and category are free-text searchable (filtration v2):
  // typing "lah" finds Lahore, "gym" finds "Fitness gym". Contains
  // match, case-insensitive, LIKE wildcards in the term stay literal.
  const contains = (term: string) =>
    `%${term.trim().toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  if (query.city?.trim()) {
    where.push("lower(coalesce(city,'')) LIKE ? ESCAPE '\\'");
    params.push(contains(query.city));
  }
  if (query.category?.trim()) {
    where.push("lower(coalesce(category,'')) LIKE ? ESCAPE '\\'");
    params.push(contains(query.category));
  }
  if (query.eligibility) {
    where.push("eligibility_state = ?");
    params.push(query.eligibility);
  }
  if (query.hasEmail) where.push("email IS NOT NULL AND email <> ''");
  if (query.emailStatus) {
    where.push("email_outreach_status = ?");
    params.push(query.emailStatus);
  }
  if (typeof query.minScore === "number") {
    where.push("score >= ?");
    params.push(query.minScore);
  }
  if (typeof query.maxScore === "number") {
    where.push("score <= ?");
    params.push(query.maxScore);
  }
  if (query.needsReview) where.push("duplicate_status = 'pending_review'");
  if (query.duplicatesOnly)
    where.push("duplicate_status IN ('pending_review','duplicate')");
  if (query.source) {
    where.push("(lower(coalesce(source_ref,'')) = ? OR ((source_ref IS NULL OR source_ref = '') AND lower(coalesce(source_type,'')) = ?))");
    params.push(query.source.toLowerCase());
    params.push(
      ({ google_maps: "directory", linkedin: "social", website: "web_search", openstreetmap: "directory" } as Record<string, string>)[
        query.source.toLowerCase()
      ] ?? query.source.toLowerCase(),
    );
  }
  if (query.salesStatus === "reviewed") where.push("sales_status IS NOT NULL AND sales_status <> ''");
  else if (query.salesStatus) { where.push("sales_status = ?"); params.push(query.salesStatus); }
  if (query.unique === "unique") where.push("duplicate_status = 'unique'");
  if (query.unique === "duplicates")
    where.push("duplicate_status IN ('pending_review','duplicate')");
  if (query.unique === "needs_review")
    where.push("duplicate_status = 'pending_review'");
  if (query.contact === "has_email")
    where.push("email IS NOT NULL AND email <> ''");
  if (query.contact === "has_phone")
    where.push("phone_e164 IS NOT NULL AND phone_e164 <> ''");
  if (query.contact === "has_website")
    where.push("website_url IS NOT NULL AND website_url <> ''");
  if (query.contact === "email_and_phone")
    where.push(
      "email IS NOT NULL AND email <> '' AND phone_e164 IS NOT NULL AND phone_e164 <> ''",
    );
  if (query.contact === "missing_email")
    where.push("(email IS NULL OR email = '')");
  if (query.discovered) {
    const cutoff = new Date();
    if (query.discovered === "today") cutoff.setHours(0, 0, 0, 0);
    else
      cutoff.setDate(cutoff.getDate() - (query.discovered === "7d" ? 7 : 30));
    where.push("discovered_at >= ?");
    params.push(cutoff.toISOString());
  }
  // Calendar from/to on discovered_at. Dates are Asia/Karachi days
  // (UTC+05:00, no DST): from = that day 00:00 PKT, to = next day
  // 00:00 PKT exclusive, so both picked dates are fully included.
  const karachiDayStartUtc = (ymd: string, addDays = 0): string | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
    if (!m) return null;
    const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + addDays);
    return new Date(utc - 5 * 60 * 60 * 1000).toISOString();
  };
  if (query.discoveredFrom) {
    const from = karachiDayStartUtc(query.discoveredFrom);
    if (from) {
      where.push("discovered_at >= ?");
      params.push(from);
    }
  }
  if (query.discoveredTo) {
    const toExclusive = karachiDayStartUtc(query.discoveredTo, 1);
    if (toExclusive) {
      where.push("discovered_at < ?");
      params.push(toExclusive);
    }
  }

  return {
    clause: where.length ? `WHERE ${where.join(" AND ")}` : "",
    params,
  };
}

export async function listLeads(
  db: DB,
  query: LeadListQuery = {},
): Promise<LeadListResult> {
  const { clause, params } = buildLeadWhere(query);
  const total = (
    (await db
      .prepare(`SELECT COUNT(*) c FROM businesses ${clause}`)
      .get(...(params as never[]))) as {
      c: number;
    }
  ).c;

  // Each entry is a TEMPLATE with exactly one %ORDER% placeholder: the sort
  // direction is substituted ONCE, into the primary key only, while
  // tie-breakers keep their fixed direction. Never append `order` to an
  // expression that already contains directions - that produced
  // "… discovered_at ASC DESC" and SQLite threw a syntax error (500 on the
  // dashboard Leads list, fixed in Phase 11).
  const DEFAULT_SORT = "score IS NULL ASC, score %ORDER%, discovered_at ASC";
  const sortMap: Record<string, string> = {
    score: DEFAULT_SORT,
    discovered_at: "discovered_at %ORDER%",
    name: "display_name COLLATE NOCASE %ORDER%",
    stage: "stage %ORDER%, score DESC",
  };
  const sortKey = query.sort ?? "score";
  const order = query.order === "asc" ? "ASC" : "DESC";
  // Default ordering: highest score first, ties broken by OLDEST eligible lead.
  const orderBy = (sortMap[sortKey] ?? DEFAULT_SORT).replace(/%ORDER%/g, order);

  const pageSize = Math.min(Math.max(query.pageSize ?? 25, 1), 200);
  const page = Math.max(query.page ?? 1, 1);
  const offset = (page - 1) * pageSize;

  const rows = (await db
    .prepare(
      `SELECT id, display_name, category, city, address, website_url, phone_e164, email, stage, score,
              score_band, eligibility_state, interest_level, qualification_status,
              duplicate_status, source_type, source_ref, discovered_at, updated_at, email_outreach_status, email_sent_at, sales_status, sales_remarks
         FROM businesses
         ${clause}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
    )
    .all(...([...params, pageSize, offset] as never[]))) as unknown as Record<
    string,
    unknown
  >[];

  return {
    items: rows.map((r): LeadListItem => ({
      id: String(r.id),
      displayName: String(r.display_name),
      category: (r.category as string | null) ?? null,
      city: (r.city as string | null) ?? null,
      address: (r.address as string | null) ?? null,
      websiteUrl: (r.website_url as string | null) ?? null,
      phoneE164: (r.phone_e164 as string | null) ?? null,
      email: (r.email as string | null) ?? null,
      stage: r.stage as LeadStage,
      score: (r.score as number | null) ?? null,
      scoreBand: (r.score_band as string | null) ?? null,
      eligibilityState: String(r.eligibility_state),
      interestLevel: String(r.interest_level),
      qualificationStatus: String(r.qualification_status),
      duplicateStatus: String(r.duplicate_status),
      sourceType: String(r.source_type),
      sourceRef: r.source_ref ? String(r.source_ref) : null,
      discoveredAt: String(r.discovered_at),
      updatedAt: String(r.updated_at),
      emailOutreachStatus: String(r.email_outreach_status ?? "not_sent"),
      emailSentAt: (r.email_sent_at as string | null) ?? null,
      salesStatus: (r.sales_status as string | null) ?? null,
      salesRemarks: (r.sales_remarks as string | null) ?? null,
    })),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

/**
 * Distinct city / category / source values across live leads (merged rows
 * excluded), for the leads page filter dropdowns. Column names below are
 * hard-coded literals, never user input. Values are deduped
 * case-insensitively, keeping the first spelling seen.
 */
export async function leadFacets(db: DB): Promise<{
  cities: string[];
  categories: string[];
  sources: string[];
}> {
  const distinct = async (
    column: "city" | "category" | "source_type",
  ): Promise<string[]> => {
    const rows = (await db
      .prepare(
        `SELECT DISTINCT ${column} AS v FROM businesses
          WHERE merged_into_id IS NULL AND ${column} IS NOT NULL AND ${column} <> ''
          ORDER BY v ASC`,
      )
      .all()) as unknown as { v: string }[];
    const seen = new Set<string>();
    const values: string[] = [];
    for (const row of rows) {
      const value = String(row.v);
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      values.push(value);
    }
    return values.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  };
  return {
    cities: await distinct("city"),
    categories: await distinct("category"),
    sources: await distinct("source_type"),
  };
}

/**
 * LIVE leads (merged rows excluded) as raw rows for export, filtered by
 * the same query the leads page shows (filtration v2: the PDF/Excel
 * download matches the current search, city, category and date range).
 * No query means every live lead, the old full-export behaviour.
 * Whitelisted columns, newest discovered first. No page cap.
 */
export async function selectLeadsForExport(
  db: DB,
  query: LeadListQuery = {},
): Promise<Record<string, unknown>[]> {
  const { clause, params } = buildLeadWhere(query);
  // Same sort the page shows, so the download row order matches the
  // table exactly (2026-12-15: export always used discovered DESC,
  // whatever sort/order the page had). No sort given keeps the old
  // newest-first full-export order. Map mirrors listLeads.
  const sortMap: Record<string, string> = {
    score: "score IS NULL ASC, score %ORDER%, discovered_at ASC",
    discovered_at: "discovered_at %ORDER%",
    name: "display_name COLLATE NOCASE %ORDER%",
    stage: "stage %ORDER%, score DESC",
  };
  const order = query.order === "asc" ? "ASC" : "DESC";
  const orderBy = query.sort
    ? (sortMap[query.sort] ?? "discovered_at %ORDER%").replace(
        /%ORDER%/g,
        order,
      )
    : "discovered_at DESC";
  return (await db
    .prepare(
      `SELECT display_name, category, city, address, latitude, longitude,
              website_url, phone_e164, whatsapp_e164, email, contact_person_name,
              requirements, stage, score, interest_level, duplicate_status,
              coalesce(source_ref, source_type) AS source_type, source_url, discovered_at, email_outreach_status,
              email_sent_at, sales_status, sales_remarks
       FROM businesses
       ${clause}
       ORDER BY ${orderBy}`,
    )
    .all(...(params as never[]))) as unknown as Record<string, unknown>[];
}

export interface LeadDetail {
  business: Record<string, unknown>;
  sources: unknown[];
  contactPoints: unknown[];
  fieldVerifications: unknown[];
  analyses: unknown[];
  scores: { score: Record<string, unknown>; factors: unknown[] }[];
  eligibility: unknown[];
  stageHistory: unknown[];
  interactions: unknown[];
  followups: unknown[];
  calls: unknown[];
  messages: unknown[];
  duplicates: unknown[];
  merges: unknown[];
  suppression: unknown[];
  deals: unknown[];
  meetings: unknown[];
  proposals: unknown[];
}

export async function getLeadDetail(db: DB, id: string): Promise<LeadDetail> {
  const business = (await db
    .prepare("SELECT * FROM businesses WHERE id = ?")
    .get(id)) as Record<string, unknown> | undefined;
  if (!business) throw notFound("Lead");

  const q = async (sql: string, ...args: unknown[]): Promise<unknown[]> =>
    (await db.prepare(sql).all(...(args as never[]))) as unknown[];

  // The scores map runs a per-row query, so it is a for...of loop: Array.map
  // callbacks cannot await (order and result shape are unchanged).
  const scoreRows = (await q(
    "SELECT * FROM lead_scores WHERE business_id = ? ORDER BY computed_at DESC LIMIT 5",
    id,
  )) as Record<string, unknown>[];
  const scores: { score: Record<string, unknown>; factors: unknown[] }[] = [];
  for (const score of scoreRows) {
    scores.push({
      score,
      factors: await q(
        "SELECT * FROM score_factors WHERE score_id = ?",
        String(score.id),
      ),
    });
  }

  return {
    business,
    sources: await q(
      "SELECT * FROM lead_sources WHERE business_id = ? ORDER BY imported_at DESC",
      id,
    ),
    contactPoints: await q(
      "SELECT * FROM contact_points WHERE business_id = ? ORDER BY kind",
      id,
    ),
    fieldVerifications: await q(
      "SELECT * FROM field_verifications WHERE business_id = ? ORDER BY field, checked_at DESC",
      id,
    ),
    analyses: await q(
      "SELECT * FROM website_analyses WHERE business_id = ? ORDER BY created_at DESC LIMIT 10",
      id,
    ),
    scores,
    eligibility: await q(
      "SELECT * FROM eligibility_checks WHERE business_id = ? ORDER BY checked_at DESC LIMIT 10",
      id,
    ),
    stageHistory: await q(
      "SELECT * FROM lead_stage_history WHERE business_id = ? ORDER BY changed_at DESC LIMIT 50",
      id,
    ),
    interactions: await q(
      "SELECT * FROM interactions WHERE business_id = ? ORDER BY occurred_at DESC LIMIT 50",
      id,
    ),
    followups: await q(
      "SELECT * FROM followup_tasks WHERE business_id = ? ORDER BY scheduled_for ASC LIMIT 50",
      id,
    ),
    calls: await q(
      "SELECT * FROM calls WHERE business_id = ? ORDER BY created_at DESC LIMIT 50",
      id,
    ),
    messages: await q(
      "SELECT * FROM messages WHERE business_id = ? ORDER BY created_at DESC LIMIT 50",
      id,
    ),
    duplicates: await q(
      `SELECT * FROM duplicate_candidates WHERE business_id_a = ? OR business_id_b = ? ORDER BY created_at DESC`,
      id,
      id,
    ),
    merges: await q(
      "SELECT * FROM merge_history WHERE survivor_id = ? OR merged_id = ? ORDER BY performed_at DESC",
      id,
      id,
    ),
    suppression: await q(
      "SELECT * FROM suppression_list WHERE business_id = ?",
      id,
    ),
    deals: await q(
      "SELECT * FROM deals WHERE business_id = ? ORDER BY created_at DESC",
      id,
    ),
    meetings: await q(
      "SELECT * FROM meetings WHERE business_id = ? ORDER BY starts_at DESC",
      id,
    ),
    proposals: await q(
      "SELECT * FROM proposals WHERE business_id = ? ORDER BY created_at DESC",
      id,
    ),
  };
}

export interface CreateLeadInput {
  displayName: string;
  category?: string | null;
  city?: string | null;
  /** Physical address as recorded by the source (never invented). */
  address?: string | null;
  /** WGS84 coordinates from the source; validated, never fabricated. */
  latitude?: number | null;
  longitude?: number | null;
  websiteUrl?: string | null;
  phone?: string | null;
  email?: string | null;
  whatsapp?: string | null;
  contactPersonName?: string | null;
  sourceUrl?: string | null;
  requirements?: string | null;
}

export interface CreateLeadResult {
  id: string;
  mergedIntoId: string | null;
  duplicate: {
    id: string;
    score: number;
    strategy: string;
    autoMerge: boolean;
  } | null;
  problems: { field: string; message: string }[];
}

export async function createLead(
  db: DB,
  input: CreateLeadInput,
  actor: {
    userId: string | null;
    label: "owner" | "staff" | "system" | "scheduler";
    sourceType?: string;
    sourceRef?: string;
  },
): Promise<CreateLeadResult> {
  const problems: { field: string; message: string }[] = [];
  const name = (input.displayName ?? "").trim();
  if (name.length < 2)
    problems.push({
      field: "displayName",
      message: "Business name is required (min 2 characters)",
    });

  const phone = normalizePhone(input.phone ?? "");
  if ((input.phone ?? "") !== "" && !phone.valid) {
    problems.push({
      field: "phone",
      message: `Phone number is not usable (${phone.reason})`,
    });
  }
  const site = normalizeWebsite(input.websiteUrl ?? "");
  if ((input.websiteUrl ?? "") !== "" && !site.valid) {
    problems.push({
      field: "websiteUrl",
      message: `Website URL is not usable (${site.reason})`,
    });
  }
  const mail = normalizeEmail(input.email ?? "");
  if ((input.email ?? "") !== "" && !mail.valid) {
    problems.push({
      field: "email",
      message: `Email is not valid (${mail.reason})`,
    });
  }
  // Same rule as import and enrichment: a machine mailbox can never reach a
  // human, so it is never written onto a lead (reported, not silently kept).
  const usableEmail =
    mail.valid && mail.email !== null && !isMachineMailbox(mail.email);
  if ((input.email ?? "") !== "" && mail.valid && !usableEmail) {
    problems.push({
      field: "email",
      message:
        "Email is an automated mailbox (noreply-style) - it cannot reach a human",
    });
  }
  const whatsapp = normalizePhone(input.whatsapp ?? "");
  if ((input.whatsapp ?? "") !== "" && !whatsapp.valid) {
    problems.push({
      field: "whatsapp",
      message: `WhatsApp number is not usable (${whatsapp.reason})`,
    });
  }

  // Coordinates come from evidence (OSM/CSV) — out-of-range values are
  // rejected as a warning and stored as NULL, never silently corrupted.
  const address = (input.address ?? "").trim().slice(0, 300) || null;
  let latitude = input.latitude ?? null;
  let longitude = input.longitude ?? null;
  if (
    latitude !== null &&
    (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)
  ) {
    problems.push({
      field: "latitude",
      message: "Latitude must be a number between -90 and 90",
    });
    latitude = null;
  }
  if (
    longitude !== null &&
    (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)
  ) {
    problems.push({
      field: "longitude",
      message: "Longitude must be a number between -180 and 180",
    });
    longitude = null;
  }

  if (problems.some((p) => p.field === "displayName")) {
    throw new AppError("validation_failed", "Business name is required", {
      problems,
    });
  }

  const candidate: LeadCandidate = {
    displayName: name,
    category: input.category?.trim() || null,
    city: input.city?.trim() || null,
    address,
    latitude,
    longitude,
    websiteUrl: site.valid ? site.url : null,
    websiteHost: site.valid ? site.host : null,
    phoneE164: phone.valid ? phone.e164 : null,
    phoneRaw: input.phone?.trim() || null,
    email: usableEmail ? mail.email : null,
    whatsappE164: whatsapp.valid ? whatsapp.e164 : null,
    contactPersonName: input.contactPersonName?.trim() || null,
    sourceUrl: input.sourceUrl?.trim() || null,
    requirements: input.requirements?.trim() || null,
  };

  const duplicate = await findDuplicate(db, candidate);
  const at = nowIso();
  const id = newId("biz");
  const mergedIntoId = duplicate?.autoMerge ? duplicate.businessId : null;
  const hasWarnings = problems.length > 0;

  await db
    .prepare(
      `INSERT INTO businesses (
       id, display_name, normalized_name, category, city, country,
       address, latitude, longitude,
       website_url, website_host, phone_e164, phone_raw, email, whatsapp_e164,
       contact_person_name, source_type, source_url, source_ref, discovered_at, last_checked_at,
       stage, stage_changed_at, stage_change_reason, eligibility_state,
       duplicate_status, merged_into_id, created_by, created_at, updated_at
     ) VALUES (
       ?, ?, ?, ?, ?, 'PK',
       ?, ?, ?,
       ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?, ?,
       'new_lead', ?, ?, 'unknown',
       ?, ?, ?, ?, ?
     )`,
    )
    .run(
      id,
      name,
      normalizeName(name) || name.toLowerCase(),
      candidate.category,
      candidate.city,
      candidate.address ?? null,
      candidate.latitude ?? null,
      candidate.longitude ?? null,
      candidate.websiteUrl,
      candidate.websiteHost,
      candidate.phoneE164,
      candidate.phoneRaw,
      candidate.email,
      candidate.whatsappE164,
      candidate.contactPersonName,
      actor.sourceType ?? "manual",
      candidate.sourceUrl,
      actor.sourceRef ?? null,
      at,
      at,
      at,
      mergedIntoId
        ? "merged_as_duplicate"
        : duplicate
          ? "imported_needs_review"
          : "created_manually",
      duplicate
        ? duplicate.autoMerge
          ? "duplicate"
          : "pending_review"
        : "unique",
      mergedIntoId,
      actor.userId,
      at,
      at,
    );

  await db
    .prepare(
      `INSERT INTO lead_sources (id, business_id, source_type, source_url, source_ref, raw_payload_json, imported_by, imported_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      newId("src"),
      id,
      actor.sourceType ?? "manual",
      candidate.sourceUrl,
      actor.sourceRef ?? "manual_entry",
      JSON.stringify(input),
      actor.userId,
      at,
    );

  if (duplicate?.autoMerge) {
    const outcome = await reconcileSurvivor(db, duplicate.businessId, id);
    await recordMerge(
      db,
      {
        survivorId: duplicate.businessId,
        mergedId: id,
        strategy: duplicate.strategy,
        matchScore: duplicate.score,
        actor: { userId: actor.userId, label: actor.label },
        reason: "auto-merged on manual entry",
      },
      outcome,
    );
  } else if (duplicate) {
    await flagForReview(db, id, duplicate, {
      userId: actor.userId,
      label: actor.label,
    });
  }

  await recordAudit(db, {
    actorUserId: actor.userId,
    actorLabel: actor.label,
    action: "lead.create",
    entityType: "business",
    entityId: id,
    summary: `Lead "${name}" created${mergedIntoId ? ` (merged into ${mergedIntoId})` : ""}`,
    details: {
      problems,
      duplicate: duplicate
        ? { score: duplicate.score, strategy: duplicate.strategy }
        : null,
    },
  });

  return {
    id,
    mergedIntoId,
    duplicate: duplicate
      ? {
          id: duplicate.businessId,
          score: duplicate.score,
          strategy: duplicate.strategy,
          autoMerge: duplicate.autoMerge,
        }
      : null,
    problems,
  };
}

export interface UpdateLeadInput {
  field: string;
  value: string | number | null;
}

const EDITABLE_FIELDS: Record<string, string> = {
  displayName: "display_name",
  category: "category",
  city: "city",
  address: "address",
  websiteUrl: "website_url",
  phone: "phone_e164",
  email: "email",
  whatsapp: "whatsapp_e164",
  contactPersonName: "contact_person_name",
  contactPersonRole: "contact_person_role",
  requirements: "requirements",
  serviceInterest: "service_interest",
  preferredLanguage: "preferred_language",
  timeline: "timeline",
  salesStatus: "sales_status",
  salesRemarks: "sales_remarks",
  // latitude/longitude are deliberately NOT editable: they are source
  // evidence (OSM/CSV), not free text — editing them would break the audit
  // back to the source record.
};

export async function updateLead(
  db: DB,
  id: string,
  updates: UpdateLeadInput[],
  actor: {
    userId: string | null;
    label: "owner" | "staff" | "system" | "scheduler";
  },
): Promise<Record<string, unknown>> {
  const existing = (await db
    .prepare("SELECT * FROM businesses WHERE id = ?")
    .get(id)) as Record<string, unknown> | undefined;
  if (!existing) throw notFound("Lead");

  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const problems: { field: string; message: string }[] = [];

  for (const update of updates) {
    const column = EDITABLE_FIELDS[update.field];
    if (!column) {
      problems.push({ field: update.field, message: "Field is not editable" });
      continue;
    }
    let value: string | number | null = update.value;
    if (typeof value === "string") {
      // Normalise the fields that are used as dedupe / contact keys.
      if (update.field === "phone" || update.field === "whatsapp") {
        const p = normalizePhone(value);
        if (value.trim() !== "" && !p.valid) {
          problems.push({
            field: update.field,
            message: `${update.field === "phone" ? "Phone" : "WhatsApp"} number is not usable (${p.reason})`,
          });
          continue;
        }
        if (update.field === "phone") {
          // keep raw alongside normalised value
          await db
            .prepare("UPDATE businesses SET phone_raw = ? WHERE id = ?")
            .run(value, id);
        }
        value = p.valid ? p.e164 : null;
      } else if (update.field === "websiteUrl") {
        const w = normalizeWebsite(value);
        if (value.trim() !== "" && !w.valid) {
          problems.push({
            field: update.field,
            message: `Website URL is not usable (${w.reason})`,
          });
          continue;
        }
        await db
          .prepare("UPDATE businesses SET website_host = ? WHERE id = ?")
          .run(w.valid ? w.host : null, id);
        value = w.valid ? w.url : null;
      } else if (update.field === "email") {
        const e = normalizeEmail(value);
        if (value.trim() !== "" && !e.valid) {
          problems.push({
            field: update.field,
            message: `Email is not valid (${e.reason})`,
          });
          continue;
        }
        value = e.email;
      } else if (update.field === "city") {
        value = value.trim() || null;
      } else if (update.field === "displayName") {
        if (value.trim().length < 2) {
          problems.push({
            field: update.field,
            message: "Business name is too short",
          });
          continue;
        }
        await db
          .prepare("UPDATE businesses SET normalized_name = ? WHERE id = ?")
          .run(normalizeName(value), id);
        value = value.trim();
      } else {
        value = value.trim() || null;
      }
    }

    const current = existing[column];
    if (String(current ?? "") === String(value ?? "")) continue;
    changes[update.field] = { from: current ?? null, to: value };
    await db
      .prepare(
        `UPDATE businesses SET ${column} = ?, updated_at = ? WHERE id = ?`,
      )
      .run(value as never, nowIso(), id);
  }

  if (problems.length > 0 && Object.keys(changes).length === 0) {
    // Surface the specific reasons so callers see "not usable" / "not editable"
    // rather than a generic rejection.
    throw new AppError(
      "validation_failed",
      `Update rejected: ${problems.map((p) => p.message).join("; ")}`,
      {
        problems,
      },
    );
  }

  if (Object.keys(changes).length > 0) {
    await recordAudit(db, {
      actorUserId: actor.userId,
      actorLabel: actor.label,
      action: "lead.update",
      entityType: "business",
      entityId: id,
      summary: `Lead fields updated: ${Object.keys(changes).join(", ")}`,
      details: { changes, rejected: problems },
    });
  }

  const fresh = (await db
    .prepare("SELECT * FROM businesses WHERE id = ?")
    .get(id)) as Record<string, unknown>;
  return { business: fresh, changes, rejected: problems };
}

/**
 * Stage transitions with evidence rules:
 *   - contacted / interested / qualified require an interaction id
 *   - won / lost require a reason AND owner confirmation semantics
 */
export async function changeStage(
  db: DB,
  id: string,
  toStage: LeadStage,
  opts: {
    reason: string;
    evidenceInteractionId?: string | null;
    actor: {
      userId: string | null;
      label: "owner" | "staff" | "system" | "scheduler";
    };
  },
): Promise<{ from: string; to: LeadStage }> {
  if (!LEAD_STAGES.includes(toStage)) {
    throw new AppError("validation_failed", `Unknown stage "${toStage}"`, {
      allowed: LEAD_STAGES,
    });
  }
  const existing = (await db
    .prepare("SELECT stage FROM businesses WHERE id = ?")
    .get(id)) as { stage: string } | undefined;
  if (!existing) throw notFound("Lead");
  const from = existing.stage;
  if (from === toStage) return { from, to: toStage };

  if (
    STAGES_REQUIRING_EVIDENCE.includes(toStage) &&
    !opts.evidenceInteractionId
  ) {
    throw new AppError(
      "validation_failed",
      `Moving to "${toStage}" requires a supporting interaction (evidence).`,
      { stage: toStage, requiredEvidence: true },
    );
  }
  if (opts.evidenceInteractionId) {
    const exists = await db
      .prepare("SELECT id FROM interactions WHERE id = ? AND business_id = ?")
      .get(opts.evidenceInteractionId, id);
    if (!exists) {
      throw new AppError(
        "validation_failed",
        "Evidence interaction does not belong to this lead",
      );
    }
  }
  if (
    (toStage === "won" || toStage === "lost") &&
    opts.reason.trim().length < 3
  ) {
    throw new AppError(
      "validation_failed",
      "Won/Lost requires a reason (owner confirmation or verified record)",
    );
  }

  const at = nowIso();
  await db
    .prepare(
      `INSERT INTO lead_stage_history (business_id, from_stage, to_stage, reason, evidence_interaction_id, changed_by, changed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      from,
      toStage,
      opts.reason.trim(),
      opts.evidenceInteractionId ?? null,
      opts.actor.userId,
      at,
    );
  await db
    .prepare(
      `UPDATE businesses SET stage = ?, stage_changed_at = ?, stage_change_reason = ?, updated_at = ? WHERE id = ?`,
    )
    .run(toStage, at, opts.reason.trim(), at, id);

  await recordAudit(db, {
    actorUserId: opts.actor.userId,
    actorLabel: opts.actor.label,
    action: "lead.stage_change",
    entityType: "business",
    entityId: id,
    summary: `Stage ${from} -> ${toStage}: ${opts.reason.trim()}`,
    details: {
      from,
      to: toStage,
      evidenceInteractionId: opts.evidenceInteractionId ?? null,
    },
  });
  return { from, to: toStage };
}

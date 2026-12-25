/**
 * Routes: leads (list/detail/create/edit/stage), import (preview & commit),
 * duplicate review, audit history.
 *
 * Import accepts either:
 *   - text/csv body (raw file contents)
 *   - application/json { format: 'xlsx', filename, base64 }
 */
import { Router, text, type Request } from "express";
import ExcelJS from "exceljs";
import { z } from "zod";
import { asyncRoute, type AppDeps } from "../types.ts";
import {
  requireAuth,
  requireCsrf,
  requireRole,
} from "../middleware/session.ts";
import { AppError } from "../../core/errors.ts";
import { parseCsv, leadsToCsv } from "../../domain/leads/csv.ts";
import { readExcelBuffer } from "../../domain/leads/excel.ts";
import {
  analyzeRecords,
  analyzeCsv,
  commitImport,
  summaryFromRows,
  MAX_IMPORT_ROWS,
  type ImportAnalysis,
  type ImportMeta,
} from "../../domain/leads/import.ts";
import {
  LEAD_STAGES,
  changeStage,
  createLead,
  getLeadDetail,
  leadFacets,
  listLeads,
  selectLeadsForExport,
  updateLead,
} from "../../domain/leads/repository.ts";
import { listAudit } from "../../domain/audit/service.ts";
import { enrichLeadContacts } from "../../domain/leads/enrich.ts";
import { latestScore, recordScore } from "../../domain/scoring/service.ts";
import { discoverFromWebsite } from "../../adapters/discovery/website.ts";
import {
  getDiscoveryCaps,
  startDiscoveryRun,
} from "../../domain/leads/discovery-runs.ts";
import { newId } from "../../core/ids.ts";
import { nowIso } from "../../core/time.ts";

const csvBody = text({
  type: ["text/csv", "text/plain", "application/csv"],
  limit: "8mb",
});

/**
 * Rows returned in preview / commit responses. The dashboard renders at most
 * 200, so this bounds response size for a full-cap import while every COUNT
 * (totalRows / imported / merged / …) stays exact over all rows. `rowsTruncated`
 * tells a client the row list was cut.
 */
const MAX_RESPONSE_ROWS = 500;

const listQuerySchema = z.object({
  q: z.string().max(120).optional(),
  stage: z.union([z.string(), z.array(z.string())]).optional(),
  city: z.string().max(80).optional(),
  category: z.string().max(80).optional(),
  eligibility: z
    .enum(["unknown", "eligible", "ineligible", "needs_review"])
    .optional(),
  minScore: z.coerce.number().min(0).max(100).optional(),
  maxScore: z.coerce.number().min(0).max(100).optional(),
  needsReview: z.coerce.boolean().optional(),
  duplicatesOnly: z.coerce.boolean().optional(),
  emailStatus: z.enum(["not_sent", "sent", "failed", "suppressed"]).optional(),
  hasEmail: z.coerce.boolean().optional(),
  source: z.string().max(80).optional(),
  unique: z.enum(["unique", "duplicates", "needs_review"]).optional(),
  contact: z
    .enum([
      "has_email",
      "has_phone",
      "has_website",
      "email_and_phone",
      "missing_email",
    ])
    .optional(),
  discovered: z.enum(["today", "7d", "30d"]).optional(),
  // Calendar range, YYYY-MM-DD, Asia/Karachi days, inclusive both ends.
  discoveredFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  discoveredTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  sort: z.enum(["score", "discovered_at", "name", "stage"]).optional(),
  order: z.enum(["asc", "desc"]).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
  includeMerged: z.coerce.boolean().optional(),
  salesStatus: z.string().max(40).optional(),
});

const createSchema = z.object({
  displayName: z.string().min(1).max(200),
  category: z.string().max(80).nullish(),
  city: z.string().max(80).nullish(),
  address: z.string().max(300).nullish(),
  websiteUrl: z.string().max(300).nullish(),
  phone: z.string().max(40).nullish(),
  email: z.string().max(254).nullish(),
  whatsapp: z.string().max(40).nullish(),
  contactPersonName: z.string().max(120).nullish(),
  sourceUrl: z.string().max(500).nullish(),
  requirements: z.string().max(2000).nullish(),
});

const updateSchema = z.object({
  updates: z
    .array(
      z.object({
        field: z.string().min(1).max(40),
        value: z.union([z.string().max(2000), z.number(), z.null()]),
      }),
    )
    .min(1)
    .max(30),
});

const stageSchema = z.object({
  toStage: z.string().min(1).max(40),
  reason: z.string().min(1).max(500),
  evidenceInteractionId: z.string().max(60).nullish(),
});

const discoverSchema = z.object({
  scraper: z.enum(["google_maps", "linkedin", "website"]),
  city: z.string().trim().min(1).max(80),
  niche: z.string().trim().min(1).max(80),
  limit: z.coerce.number().int().min(1).max(50),
});

const xlsxSchema = z.object({
  format: z.literal("xlsx"),
  filename: z.string().max(200).optional(),
  base64: z.string().min(1),
  dryRun: z.boolean().optional(),
});


/** Columns shown in Excel exports, in display order. */
const EXPORT_COLUMNS: [string, string, number][] = [
  ["display_name", "Business", 34],
  ["category", "Category", 22],
  ["city", "City", 16],
  ["email", "Email", 34],
  ["phone_e164", "Phone", 18],
  ["website_url", "Website", 34],
  ["address", "Address", 42],
  ["stage", "Stage", 14],
  ["score", "Score", 10],
  ["source_type", "Source", 16],
  ["email_outreach_status", "Email status", 16],
  ["sales_status", "Sales Status", 20],
  ["sales_remarks", "Sales Remarks", 36],
  ["discovered_at", "Discovered", 20],
];

const NAVY = "0F2040";
const TEAL = "0E7C86";
const LIGHT = "EEF3F8";

function exportText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().replace("T", " ").slice(0, 19);
  return String(value);
}

async function leadsToXlsx(
  rows: Record<string, unknown>[],
  brand = "Business",
): Promise<ArrayBuffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = brand;
  workbook.title = `${brand} Leads Export`;
  const sheet = workbook.addWorksheet("Leads", {
    pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: "1:4" },
  });
  const lastCol = EXPORT_COLUMNS.length;
  const lastLetter = sheet.getColumn(lastCol).letter;

  sheet.mergeCells(`A1:${lastLetter}1`);
  const title = sheet.getCell("A1");
  title.value = brand;
  title.font = { name: "Calibri", size: 20, bold: true, color: { argb: "FFFFFF" } };
  title.fill = { type: "pattern", pattern: "solid", fgColor: { argb: NAVY } };
  title.alignment = { vertical: "middle" };
  sheet.getRow(1).height = 34;

  sheet.mergeCells(`A2:${lastLetter}2`);
  const subtitle = sheet.getCell("A2");
  subtitle.value = `Leads Export - ${rows.length} leads - ${new Date().toISOString().slice(0, 10)}`;
  subtitle.font = { name: "Calibri", size: 11, color: { argb: "5B6B7F" } };
  subtitle.alignment = { vertical: "middle" };
  sheet.getRow(2).height = 20;
  sheet.getRow(3).height = 6;

  EXPORT_COLUMNS.forEach(([key, header, width], i) => {
    sheet.getColumn(i + 1).width = width;
    const cell = sheet.getCell(4, i + 1);
    cell.value = header;
    cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: TEAL } };
    cell.alignment = { vertical: "middle", wrapText: true };
    cell.border = { bottom: { style: "thin", color: { argb: "D7E1EC" } } };
    void key;
  });
  sheet.getRow(4).height = 24;
  sheet.views = [{ state: "frozen", ySplit: 4 }];
  sheet.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: lastCol } };

  rows.forEach((row, idx) => {
    const excelRow = sheet.getRow(5 + idx);
    excelRow.height = 20;
    EXPORT_COLUMNS.forEach(([key], colIdx) => {
      const cell = excelRow.getCell(colIdx + 1);
      const raw = row[key];
      cell.value = key === "score" && raw !== null && raw !== undefined ? Number(raw) : exportText(raw);
      cell.font = { name: "Calibri", size: 11, color: { argb: "16283F" } };
      cell.alignment = { vertical: "middle", wrapText: key === "address" || key === "website_url" || key === "email" };
      cell.border = { bottom: { style: "thin", color: { argb: "D7E1EC" } } };
      if (idx % 2 === 1) {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: LIGHT } };
      }
      if (key === "phone_e164" || key === "discovered_at") cell.numFmt = "@";
      if (key === "website_url" && exportText(raw)) {
        cell.value = { text: exportText(raw), hyperlink: exportText(raw) };
        cell.font = { name: "Calibri", size: 11, color: { argb: TEAL }, underline: true };
      }
      if (key === "email" && exportText(raw)) {
        cell.value = { text: exportText(raw), hyperlink: `mailto:${exportText(raw)}` };
        cell.font = { name: "Calibri", size: 11, color: { argb: TEAL }, underline: true };
      }
    });
  });

  return workbook.xlsx.writeBuffer() as Promise<ArrayBuffer>;
}

// pdfmake ships no TypeScript declarations; load through createRequire.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfmake = require("pdfmake");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Roboto = require("pdfmake/fonts/Roboto");
pdfmake.addFonts(Roboto);
if (typeof pdfmake.setUrlAccessPolicy === "function") pdfmake.setUrlAccessPolicy(() => false);
if (typeof pdfmake.setLocalAccessPolicy === "function") {
  pdfmake.setLocalAccessPolicy((path: string) => path.includes("pdfmake") && path.endsWith(".ttf"));
}

async function leadsToPdf(rows: Record<string, unknown>[], brand = "Business"): Promise<Buffer> {
  const headerCell = (text: string) => ({
    text, bold: true, color: "#ffffff", fillColor: "#0e7c86", fontSize: 9, margin: [4, 4, 4, 4],
  });
  const cell = (value: unknown) => ({
    text: exportText(value) || "-", fontSize: 9, color: "#16283f", margin: [4, 4, 4, 4],
  });
  const sourceLabel = (value: unknown) => {
    const map: Record<string, string> = {
      google_maps: "Google Maps", linkedin: "LinkedIn", website: "Website",
      openstreetmap: "OpenStreetMap", directory: "Directory", social: "Social",
      web_search: "Web Search",
    };
    const raw = exportText(value);
    return map[raw] ?? raw;
  };

  const docDefinition = {
    pageSize: "A4",
    pageOrientation: "landscape",
    pageMargins: [28, 28, 28, 44],
    info: { title: `${brand} - Leads Export`, author: brand },
    footer: (currentPage: number, pageCount: number) => ({
      columns: [
        { text: `${brand} - system generated`, fontSize: 8, color: "#5b6b7f" },
        { text: `Page ${currentPage} of ${pageCount}`, fontSize: 8, color: "#5b6b7f", alignment: "right" },
      ],
      margin: [32, 0, 32, 0],
    }),
    content: [
      { text: brand, fontSize: 24, bold: true, color: "#0f2040", margin: [0, 0, 0, 4] },
      {
        text: `Leads Export - ${rows.length} leads - ${new Date().toISOString().slice(0, 10)}`,
        fontSize: 11, color: "#5b6b7f", margin: [0, 0, 0, 14],
      },
      rows.length === 0
        ? { text: "No leads match current filters.", fontSize: 11, color: "#5b6b7f" }
        : {
            table: {
              headerRows: 1,
              widths: [112, 72, 50, 112, 76, 96, 62, 86, 62],
              body: [
                ["Business", "Category", "City", "Email", "Phone", "Website", "Source", "Sales Remarks", "Discovered"].map(headerCell),
                ...rows.map((r) => [
                  cell(r.display_name),
                  cell(r.category),
                  cell(r.city),
                  cell(r.email),
                  cell(r.phone_e164),
                  cell(r.website_url),
                  cell(sourceLabel(r.source_type)),
                  cell([exportText(r.sales_status).replaceAll("_", " "), exportText(r.sales_remarks)].filter(Boolean).join(" - ")),
                  cell(exportText(r.discovered_at).slice(0, 10)),
                ]),
              ],
            },
            layout: {
              fillColor: (rowIndex: number) => (rowIndex > 0 && rowIndex % 2 === 0 ? "#eef3f8" : null),
              hLineColor: () => "#d7e1ec",
              vLineColor: () => "#d7e1ec",
            },
          },
    ],
    defaultStyle: { font: "Roboto" },
  };

  const buffer: Buffer = await pdfmake.createPdf(docDefinition).getBuffer();
  return Buffer.from(buffer);
}

export function leadsRoutes(deps: AppDeps): Router {
  const router = Router();
  router.use(requireAuth);

  // ----------------------------------------------------------------- list --
  router.get(
    "/",
    asyncRoute(async (req, res) => {
      const query = listQuerySchema.parse(req.query);
      res.json(await listLeads(req.ctx.deps.db, query));
    }),
  );

  router.get(
    "/stages",
    asyncRoute((_req, res) => {
      res.json({ stages: LEAD_STAGES });
    }),
  );

  // Distinct city/category/source values present in live leads, for the
  // leads page filter dropdowns. Registered BEFORE /:id so "facets" is
  // never parsed as a lead id.
  router.get(
    "/facets",
    asyncRoute(async (req, res) => {
      res.json(await leadFacets(req.ctx.deps.db));
    }),
  );

  // ------------------------------------------------- apify discovery (step 2) --
  // Leads page discovery panel backend: pick scraper + city + niche + limit,
  // press Run. Validation, hard free-tier caps and the run ledger live in
  // discovery-runs.ts; a completed run returns 200, an over-cap run 429
  // cap_exceeded, a missing token 501 apify_not_connected, an actor failure
  // 502 scraper_failed. Every outcome is recorded as a run row. Registered BEFORE
  // /:id so "discover" is never parsed as a lead id. NOTE: this is separate
  // from /api/discovery (OpenStreetMap/Geoapify research runs).
  router.get(
    "/discover/caps",
    requireRole("owner", "staff"),
    asyncRoute(async (req, res) => {
      res.json(await getDiscoveryCaps(req.ctx.deps.db));
    }),
  );

  router.post(
    "/discover",
    requireCsrf,
    requireRole("owner", "staff"),
    asyncRoute(async (req, res) => {
      const body = discoverSchema.parse(req.body ?? {});
      const result = await startDiscoveryRun(req.ctx.deps.db, body, {
        userId: req.ctx.user!.id,
      });
      res
        .status(
          result.ok ? 200
          : result.code === "cap_exceeded" ? 429
          : result.code === "apify_not_connected" ? 501
          : 502,
        )
        .json(result);
    }),
  );

  // ---------------------------------------------------------------- export --
  // Full CSV snapshot of every live lead (address + coordinates included so
  // the file round-trips through the import pipeline unchanged). Read-only
  // GET: session cookie only, no CSRF token needed for a safe method, and
  // requireRole rejects anonymous (401) and non-staff (403) callers.
  // Registered BEFORE /:id so "export" is never parsed as a lead id.
  router.get(
    "/export",
    requireRole("owner", "staff"),
    asyncRoute(async (req, res) => {
      // Filtered export (filtration v2): same filters as the list, so
      // the download matches what the page shows. format=csv|xlsx|pdf,
      // default csv keeps the old full-export behaviour.
      const { format, ...filters } = listQuerySchema
        .extend({ format: z.enum(["csv", "xlsx", "pdf"]).optional() })
        .parse(req.query);
      const rows = await selectLeadsForExport(req.ctx.deps.db, filters);
      // Date plus time in the filename, so every download is a new
      // file and an old leads-YYYY-MM-DD.xlsx in Downloads can never
      // be opened by mistake and look like wrong data.
      const stamp = nowIso().slice(0, 19).replace(/[:T]/g, "-");
      if (format === "xlsx") {
        const buffer = await leadsToXlsx(rows, (req.ctx.user as any)?.displayName ?? "Business");
        res.setHeader(
          "Content-Type",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        );
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="leads-${stamp}.xlsx"`,
        );
        res.send(Buffer.from(buffer));
        return;
      }
      if (format === "pdf") {
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="leads-${stamp}.pdf"`,
        );
        res.send(await leadsToPdf(rows, (req.ctx.user as any)?.displayName ?? "Business"));
        return;
      }
      // UTF-8 BOM so Excel opens the file correctly; the import parser
      // strips it (stripBom), so a round trip stays clean.
      const csv = `\uFEFF${leadsToCsv(rows)}`;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="leads-${stamp}.csv"`,
      );
      res.send(csv);
    }),
  );

  // ---------------------------------------------------------------- detail --
  router.get(
    "/:id",
    asyncRoute(async (req, res) => {
      const id = z.string().min(1).parse(req.params.id);
      const detail = await getLeadDetail(req.ctx.deps.db, id);
      const audit = await listAudit(req.ctx.deps.db, {
        entityType: "business",
        entityId: id,
        limit: 50,
      });
      res.json({ ...detail, audit: audit.rows });
    }),
  );

  // ---------------------------------------------------------------- create --
  router.post(
    "/",
    requireCsrf,
    requireRole("owner", "staff"),
    asyncRoute(async (req, res) => {
      const body = createSchema.parse(req.body);
      const result = await createLead(req.ctx.deps.db, body, {
        userId: req.ctx.user!.id,
        label: req.ctx.user!.role,
      });
      res.status(201).json(result);
    }),
  );

  // ---------------------------------------------------------------- update --
  router.patch(
    "/:id",
    requireCsrf,
    requireRole("owner", "staff"),
    asyncRoute(async (req, res) => {
      const id = z.string().min(1).parse(req.params.id);
      const body = updateSchema.parse(req.body);
      const result = await updateLead(req.ctx.deps.db, id, body.updates, {
        userId: req.ctx.user!.id,
        label: req.ctx.user!.role,
      });
      res.json(result);
    }),
  );

  router.post(
    "/:id/stage",
    requireCsrf,
    requireRole("owner", "staff"),
    asyncRoute(async (req, res) => {
      const id = z.string().min(1).parse(req.params.id);
      const body = stageSchema.parse(req.body);
      const result = await changeStage(
        req.ctx.deps.db,
        id,
        body.toStage as never,
        {
          reason: body.reason,
          evidenceInteractionId: body.evidenceInteractionId ?? null,
          actor: { userId: req.ctx.user!.id, label: req.ctx.user!.role },
        },
      );
      res.json(result);
    }),
  );

  // --------------------------------------------------------------- verify --
  // Lead verification (Phase 11A, Task 6): fetch the lead's OWN public
  // homepage (an unauthenticated GET of a URL the lead itself published) and
  // record what was observed in `field_verifications` with method
  // 'http_fetch'. This is NOT outreach (no message, no call, no paid API)
  // and NOT a crawler: only the exact stored URL is fetched, once, with a
  // hard timeout + size cap. The discovery PORT is not used here because it
  // may be unconfigured — this helper is free by design.
  router.post(
    "/:id/verify",
    requireCsrf,
    requireRole("owner", "staff"),
    asyncRoute(async (req, res) => {
      const id = z.string().min(1).parse(req.params.id);
      const detail = await getLeadDetail(req.ctx.deps.db, id);
      // `business` is the raw row: columns are snake_case.
      const website = (detail.business["website_url"] as string | null) ?? null;
      if (!website) {
        throw new AppError(
          "validation_failed",
          "This lead has no website URL to verify",
        );
      }

      const at = nowIso();
      const insertVerification = req.ctx.deps.db.prepare(
        `INSERT INTO field_verifications (id, business_id, field, value, state, method, evidence, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      );

      let result: {
        ok: boolean;
        title: string | null;
        phones: string[];
        emails: string[];
        state: "verified" | "failed";
        checkedAt: string;
        enrichment: {
          emailFilled: boolean;
          phoneFilled: boolean;
          recorded: number;
        };
      };
      try {
        const found = await discoverFromWebsite(website, {
          ...(req.ctx.deps.fetchImpl ?
            { fetchImpl: req.ctx.deps.fetchImpl }
          : {}),
        });
        const state = "verified" as const;
        await insertVerification.run(
          newId("fv"),
          id,
          "website_url",
          found.finalUrl,
          state,
          "http_fetch",
          `title="${found.title ?? ""}" phones=${found.phones.length} emails=${found.emails.length}`,
          at,
        );
        // Phase 4: apply what was observed — gap-fill only, evidence first.
        // A lead that already has an email/phone is never touched; every
        // valid candidate is recorded in field_verifications.
        const enrichment = await enrichLeadContacts(req.ctx.deps.db, {
          businessId: id,
          emails: found.emails,
          phones: found.phones,
          evidenceUrl: found.finalUrl,
          method: "http_fetch",
        });
        result = {
          ok: true,
          title: found.title,
          phones: found.phones,
          emails: found.emails,
          state,
          checkedAt: at,
          enrichment: {
            emailFilled: enrichment.emailFilled,
            phoneFilled: enrichment.phoneFilled,
            recorded: enrichment.recorded,
          },
        };
        // Phase 6: filling a contact field changes the evidence a stored
        // score was computed from (contactability factor) — refresh it so
        // the dashboard never shows a score that predates the enrichment.
        // Only an EXISTING score is refreshed: creating one is the Score
        // action's job, never a side effect of verifying.
        if (
          (enrichment.emailFilled || enrichment.phoneFilled) &&
          (await latestScore(req.ctx.deps.db, id)) !== null
        ) {
          await recordScore(req.ctx.deps.db, req.ctx.deps.config, {
            businessId: id,
          });
        }
      } catch (err) {
        const state = "failed" as const;
        const message = err instanceof Error ? err.message : "unknown error";
        await insertVerification.run(
          newId("fv"),
          id,
          "website_url",
          website,
          state,
          "http_fetch",
          message.slice(0, 300),
          at,
        );
        result = {
          ok: false,
          title: null,
          phones: [],
          emails: [],
          state,
          checkedAt: at,
          enrichment: { emailFilled: false, phoneFilled: false, recorded: 0 },
        };
      }

      req.ctx.deps.logger.info("lead.verified", {
        businessId: id,
        ok: result.ok,
      });
      res.json(result);
    }),
  );

  // ---------------------------------------------------------------- import --
  /** Preview/dry-run body: exact counts, row list bounded to MAX_RESPONSE_ROWS. */
  const previewBody = (
    analysis: Awaited<ReturnType<typeof parseImportBody>>,
  ) => {
    const summary = summaryFromRows(analysis.rows, analysis.parseErrors, false);
    return {
      ...summary,
      rows: summary.rows.slice(0, MAX_RESPONSE_ROWS),
      rowsTruncated: summary.rows.length > MAX_RESPONSE_ROWS,
      headers: analysis.headers,
      unmappedHeaders: analysis.unmappedHeaders,
    };
  };

  router.post(
    "/import/preview",
    csvBody,
    requireCsrf,
    requireRole("owner", "staff"),
    asyncRoute(async (req, res) => {
      const analysis = await parseImportBody(req, deps);
      res.json(previewBody(analysis));
    }),
  );

  router.post(
    "/import",
    csvBody,
    requireCsrf,
    requireRole("owner", "staff"),
    asyncRoute(async (req, res) => {
      const dryRun = req.query.dryRun === "1" || req.query.dryRun === "true";
      const analysis = await parseImportBody(req, deps);
      if (dryRun) {
        res.json(previewBody(analysis));
        return;
      }
      const meta: ImportMeta = {
        sourceType: analysis.sourceType,
        sourceLabel: analysis.sourceLabel,
        sourceUrl: null,
        importedBy: { userId: req.ctx.user!.id, label: req.ctx.user!.role },
      };
      const summary = await commitImport(
        req.ctx.deps.db,
        req.ctx.deps.config,
        analysis,
        meta,
      );
      const slimRows = summary.rows.map((r) => ({
        line: r.line,
        status: r.status,
        name: r.candidate?.displayName ?? r.raw.name ?? "",
        problems: r.problems,
        duplicate:
          r.duplicate ?
            {
              strategy: r.duplicate.strategy,
              score: r.duplicate.score,
              autoMerge: r.duplicate.autoMerge,
              businessId: r.duplicate.businessId,
            }
          : null,
      }));
      res.json({
        totalRows: summary.totalRows,
        imported: summary.imported,
        needsReview: summary.needsReview,
        merged: summary.merged,
        rejected: summary.rejected,
        parseErrors: summary.parseErrors,
        committed: true,
        rows: slimRows.slice(0, MAX_RESPONSE_ROWS),
        rowsTruncated: slimRows.length > MAX_RESPONSE_ROWS,
        headers: analysis.headers,
        unmappedHeaders: analysis.unmappedHeaders,
      });
    }),
  );

  return router;
}

async function parseImportBody(
  req: Request,
  deps: AppDeps,
): Promise<
  ImportAnalysis & {
    sourceType: "csv_import" | "excel_import";
    sourceLabel: string | null;
  }
> {
  const contentType = req.headers["content-type"] ?? "";
  const filename =
    String(req.headers["x-import-filename"] ?? "").slice(0, 200) || null;

  if (contentType.includes("application/json")) {
    const body = xlsxSchema.parse(req.body);
    if (body.format !== "xlsx") {
      throw new AppError("validation_failed", "Unsupported import format");
    }
    let buffer: Buffer;
    try {
      buffer = Buffer.from(body.base64, "base64");
    } catch {
      throw new AppError(
        "validation_failed",
        "base64 payload could not be decoded",
      );
    }
    if (buffer.length > 10 * 1024 * 1024) {
      throw new AppError("validation_failed", "Workbook is larger than 10 MB");
    }
    const sheet = await readExcelBuffer(buffer);
    const analysis = await analyzeRecords(
      deps.db,
      sheet.headers,
      sheet.records,
      sheet.errors,
    );
    return {
      ...analysis,
      sourceType: "excel_import",
      sourceLabel: body.filename ?? filename,
    };
  }

  if (typeof req.body !== "string" || req.body.trim() === "") {
    throw new AppError(
      "validation_failed",
      'Send the CSV as a raw text/csv body, or an .xlsx as JSON { format:"xlsx", base64 }',
    );
  }
  // Row cap at parse time: stop building row objects past the import limit
  // (+2 = header row + one spare so a file exactly at the data-row cap still
  // parses to completion and a file one row over trips the analyzeRecords
  // guard with a clean 400 instead of being silently truncated).
  const parsed = parseCsv(req.body, { maxRows: MAX_IMPORT_ROWS + 2 });
  const analysis = await analyzeCsv(deps.db, parsed);
  return { ...analysis, sourceType: "csv_import", sourceLabel: filename };
}


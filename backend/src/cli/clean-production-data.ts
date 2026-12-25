/**
 * Clean production LEADS data from the terminal, no Neon dashboard
 * login needed. Uses DATABASE_URL from backend/.env (never paste it
 * in chat). Faisal approved the clean 2026-12-16.
 *
 * Safety rails:
 *   - Default run is DRY RUN: prints row counts, deletes nothing.
 *   - Real clean needs the exact flag: --confirm-clean-production
 *   - Before deleting, every table below is backed up to a JSON file
 *     in the current folder: backup-prod-clean-<timestamp>.json
 *   - Only leads/business data tables are emptied. Users, settings,
 *     templates, services, operating state and migrations are kept,
 *     so login and the system survive the clean.
 *   - Tables that do not exist yet in production (for example
 *     apify_runs before its migration deploys) are skipped.
 *
 * Run from backend folder:
 *   node --env-file=.env src/cli/clean-production-data.ts
 *   node --env-file=.env src/cli/clean-production-data.ts --confirm-clean-production
 */
import { writeFileSync } from "node:fs";
import pg from "pg";

const TABLES_TO_CLEAN = [
  "businesses",
  "contact_points",
  "lead_sources",
  "lead_scores",
  "score_factors",
  "duplicate_candidates",
  "merge_history",
  "lead_stage_history",
  "eligibility_checks",
  "field_verifications",
  "website_analyses",
  "interactions",
  "conversations",
  "messages",
  "calls",
  "transcript_segments",
  "outreach_attempts",
  "followup_tasks",
  "meetings",
  "deals",
  "proposals",
  "campaigns",
  "approval_requests",
  "human_handoffs",
  "daily_reports",
  "budget_usage",
  "cost_records",
  "adapter_usage",
  "apify_runs",
  "audit_events",
  "notifications",
  "data_requests",
  "suppression_list",
  "suppression_reviews",
];

async function main(): Promise<void> {
  const confirm = process.argv.includes("--confirm-clean-production");
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Run from backend with --env-file=.env");
    process.exit(1);
  }
  if (!url.startsWith("postgres")) {
    console.error("DATABASE_URL is not a Postgres URL. Refusing to run.");
    process.exit(1);
  }

  const pool = new pg.Pool({ connectionString: url });
  try {
    const existing = new Set<string>(
      (
        await pool.query(
          "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
        )
      ).rows.map((r: { table_name: string }) => r.table_name),
    );
    const tables = TABLES_TO_CLEAN.filter((t) => existing.has(t));
    const skipped = TABLES_TO_CLEAN.filter((t) => !existing.has(t));
    if (skipped.length) {
      console.log(`Skipping tables not in production yet: ${skipped.join(", ")}`);
    }

    console.log(confirm ? "REAL CLEAN" : "DRY RUN (nothing will be deleted)");
    const counts: Record<string, number> = {};
    for (const table of tables) {
      const res = await pool.query(`SELECT count(*)::int AS c FROM "${table}"`);
      counts[table] = res.rows[0].c as number;
      console.log(`  ${table}: ${counts[table]}`);
    }
    const live = existing.has("businesses")
      ? (
          await pool.query(
            "SELECT count(*)::int AS c FROM businesses WHERE merged_into_id IS NULL",
          )
        ).rows[0].c
      : 0;
    console.log(`  live leads (merged excluded): ${live}`);

    if (!confirm) {
      console.log(
        "\nDry run done. To really clean, run again with --confirm-clean-production",
      );
      return;
    }

    // Backup first. No backup file, no delete.
    const backup: Record<string, unknown[]> = {};
    for (const table of tables) {
      backup[table] = (await pool.query(`SELECT * FROM "${table}"`)).rows;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupFile = `backup-prod-clean-${stamp}.json`;
    writeFileSync(backupFile, JSON.stringify(backup, null, 2));
    console.log(`\nBackup written: ${backupFile}`);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const list = tables.map((t) => `"${t}"`).join(", ");
      await client.query(`TRUNCATE TABLE ${list} CASCADE`);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    console.log("\nClean done. Counts after:");
    for (const table of tables) {
      const res = await pool.query(`SELECT count(*)::int AS c FROM "${table}"`);
      console.log(`  ${table}: ${res.rows[0].c}`);
    }
    console.log(
      "\nKept untouched: users, settings, templates, services, operating state, migrations.",
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("Clean failed, nothing was committed:", err);
  process.exit(1);
});

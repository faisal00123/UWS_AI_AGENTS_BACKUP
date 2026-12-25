import pg from "pg";

const client = new pg.Client({ connectionString: process.env["DATABASE_URL"] });
await client.connect();

const tables = await client.query(
  "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
);
console.log("Tables:", tables.rows.map((r) => r.table_name).join(", "));

for (const name of ["users", "businesses", "calls", "schema_migrations"]) {
  try {
    const res = await client.query(`SELECT COUNT(*)::int AS c FROM ${name}`);
    console.log(name, "rows:", res.rows[0].c);
  } catch {
    console.log(name, "rows: table missing");
  }
}

const mig = await client.query(
  "SELECT name, checksum FROM schema_migrations ORDER BY name",
);
for (const row of mig.rows) console.log("migration", row.name, row.checksum);

await client.end();

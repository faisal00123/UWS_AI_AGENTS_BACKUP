/**
 * Focused boot-gate tests for assertBootableDatabase (src/db/identity.ts).
 *
 * The gate runs BEFORE migrations so an empty production database can never
 * get a schema created by accident — the incident class where a missing
 * DATABASE_URL silently yields a brand-new empty database while the operator
 * believes they are talking to production. Proves the contract:
 *
 *   1. empty PostgreSQL (no schema_migrations, no app tables) -> allowed
 *      first-boot in production (safe boot: migrations then seed identity)
 *   2. PostgreSQL WITH schema_migrations -> returns early (schema exists)
 *   3. PostgreSQL with app tables but NO schema_migrations -> FATAL
 *      (a previously-used database must never be overwritten)
 *   4. empty SQLite in production -> FATAL (strict gate, unchanged)
 *   5. escape hatches: non-production auto-init and explicit allowInit
 *
 * Determinism / isolation: no real server, no network, no env reads.
 * PostgreSQL is PGlite (real Postgres compiled to WASM, in-process),
 * SQLite is ':memory:'. DB_INIT_CONFIRM is NEVER set — allowInit is passed
 * as the explicit function option it is, and its default (false) is what
 * every strict-gate assertion exercises.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/index.ts';
import { assertBootableDatabase, assertDatabaseIdentity, DatabaseIdentityError, APP_NAME } from '../../src/db/identity.ts';
import { runMigrations } from '../../src/db/migrate.ts';
import { openPgliteDatabase } from '../helpers/pglite.ts';

describe('assertBootableDatabase — PostgreSQL safe first-boot', () => {
  test('an empty PostgreSQL database is allowed to boot in production', async () => {
    const { db } = await openPgliteDatabase({ migrate: false });
    try {
      // No schema_migrations and no application tables: genuinely empty.
      // Must NOT throw — this is the Render/Neon first-deploy path.
      await assertBootableDatabase(db, { production: true, allowInit: false });
    } finally {
      await db.close();
    }
  });

  test('PostgreSQL with schema_migrations returns early, even in production', async () => {
    const { db } = await openPgliteDatabase({ migrate: false });
    try {
      await db.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
      // Schema present: the gate must be a silent no-op regardless of flags.
      await assertBootableDatabase(db, { production: true, allowInit: false });
      await assertBootableDatabase(db, { production: false, allowInit: false });
    } finally {
      await db.close();
    }
  });

  test('PostgreSQL with app tables but no schema_migrations refuses to boot', async () => {
    const { db } = await openPgliteDatabase({ migrate: false });
    try {
      // Previously-used database whose migration bookkeeping is missing:
      // starting would run migrations over unknown data.
      await db.exec('CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL)');
      await assert.rejects(
        () => assertBootableDatabase(db, { production: true, allowInit: false }),
        (err: unknown) => {
          assert.ok(err instanceof DatabaseIdentityError, 'must be a DatabaseIdentityError');
          assert.match(err.message, /application tables/, 'discloses the real reason');
          assert.match(err.message, /DB_INIT_CONFIRM/, 'states the explicit remedy');
          return true;
        },
      );
      // allowInit is an explicit owner action: the gate then defers to
      // migrations + assertDatabaseIdentity downstream.
      await assertBootableDatabase(db, { production: true, allowInit: true });
    } finally {
      await db.close();
    }
  });

  test('full first-boot sequence: gate → migrations → identity seed → second boot', async () => {
    // The exact order src/server/index.ts and src/cli/setup.ts execute on a
    // fresh Render/Neon deploy, replayed against real PostgreSQL in-process.
    const { db } = await openPgliteDatabase({ migrate: false });
    try {
      // 1. Boot gate: genuinely empty PG is allowed through (no DB_INIT_CONFIRM).
      await assertBootableDatabase(db, { production: true, allowInit: false });
      // 2. Migrations create the schema.
      await runMigrations(db);
      // 3. Identity gate: PG safe first-boot seeds the identity row.
      const identity = await assertDatabaseIdentity(db, {
        production: true,
        allowInit: false,
        makeInstanceId: () => 'itest-boot-check',
      });
      assert.equal(identity?.app, APP_NAME, 'identity row seeded with the app marker');
      assert.equal(identity?.instanceId, 'itest-boot-check');
      // 4. Second boot: schema exists → gate returns early, identity reads back
      //    unchanged (the "talking to the same database" proof).
      await assertBootableDatabase(db, { production: true, allowInit: false });
      const again = await assertDatabaseIdentity(db, {
        production: true,
        allowInit: false,
        makeInstanceId: () => 'should-not-be-used',
      });
      assert.equal(again?.instanceId, 'itest-boot-check', 'identity preserved across re-boot');
    } finally {
      await db.close();
    }
  });
});

describe('assertBootableDatabase — SQLite strict gate', () => {
  test('an empty SQLite database refuses to boot in production', async () => {
    const db = openDatabase(':memory:');
    try {
      await assert.rejects(
        () => assertBootableDatabase(db, { production: true, allowInit: false }),
        (err: unknown) => {
          assert.ok(err instanceof DatabaseIdentityError, 'must be a DatabaseIdentityError');
          assert.match(err.message, /EMPTY \(no schema_migrations table\)/, 'names the empty signature');
          assert.match(err.message, /DB_INIT_CONFIRM/, 'states the explicit remedy');
          return true;
        },
      );
    } finally {
      await db.close();
    }
  });

  test('SQLite with schema_migrations returns early, even in production', async () => {
    const db = openDatabase(':memory:');
    try {
      await db.exec('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
      await assertBootableDatabase(db, { production: true, allowInit: false });
    } finally {
      await db.close();
    }
  });

  test('non-production (development) empty SQLite auto-initialises', async () => {
    const db = openDatabase(':memory:');
    try {
      await assertBootableDatabase(db, { production: false, allowInit: false });
    } finally {
      await db.close();
    }
  });

  test('explicit allowInit permits an empty SQLite in production', async () => {
    const db = openDatabase(':memory:');
    try {
      await assertBootableDatabase(db, { production: true, allowInit: true });
    } finally {
      await db.close();
    }
  });
});

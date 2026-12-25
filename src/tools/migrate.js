import { z } from 'zod';
import { err, ident, ok } from '../toolkit/common.js';

// Known migration tables we'll probe.
const MIGRATION_TABLES = [
  { schema: 'supabase_migrations', table: 'schema_migrations', versionCol: 'version', nameCol: 'name' },
  { schema: 'public', table: 'schema_migrations', versionCol: 'version', nameCol: null },
  { schema: 'public', table: 'gorp_migrations', versionCol: 'id', nameCol: null },
  { schema: 'sys', table: 'migrations', versionCol: 'version', nameCol: 'name' },
];

async function tableExists(db, schema, table) {
  const r = await db.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2 LIMIT 1;`,
    [schema, table],
  );
  return r.rowCount > 0;
}

export function register(mcp, db, { allowWrites = false } = {}) {
  mcp.tool(
    'list_migrations',
    'List the migrations that this database has recorded, newest version first. It looks in the usual tracking tables (supabase_migrations.schema_migrations, public.schema_migrations, public.gorp_migrations and sys.migrations) and returns for each whether it was found, with the version and, if recorded, the name of its migrations. '
    + 'Use it to see which version a database is on. An empty result means that no such table was found, not that no migration ever ran. Give both schema and table if yours has another name. Use pending_migrations to compare with your migration files, and migration_diff to compare two databases.',
    {
      schema: z.string().optional().describe('Schema of your tracking table. Works only together with table.'),
      table: z.string().optional().describe('Name of your tracking table. Works only together with schema.'),
      version_column: z.string().optional().default('version').describe('Column with the version, for your own tracking table.'),
      name_column: z.string().optional().describe('Column with the migration name, for your own tracking table.'),
      limit: z.number().int().min(1).max(2000).optional().default(500).describe('How many migrations to return per table.'),
    },
    async ({ schema, table, version_column, name_column, limit }) => {
      try {
        const probed = [];
        const candidates = schema && table
          ? [{ schema, table, versionCol: version_column, nameCol: name_column ?? null }]
          : MIGRATION_TABLES;

        for (const cand of candidates) {
          const exists = await tableExists(db, cand.schema, cand.table);
          if (!exists) {
            probed.push({ ...cand, found: false });
            continue;
          }
          const cols = [`${ident(cand.versionCol)} AS version`];
          if (cand.nameCol) cols.push(`${ident(cand.nameCol)} AS name`);
          const sql = `SELECT ${cols.join(', ')} FROM ${ident(cand.schema)}.${ident(cand.table)} ORDER BY 1 DESC LIMIT ${limit};`;
          const r = await db.query(sql);
          probed.push({ ...cand, found: true, count: r.rowCount, rows: r.rows });
        }
        return ok({ probed });
      } catch (e) {
        return err(`list_migrations failed: ${e.message}`);
      }
    },
  );

  if (allowWrites) mcp.tool(
    'apply_migration',
    'Apply a migration SQL block in a transaction, then record it in supabase_migrations.schema_migrations. Do not put BEGIN or COMMIT in the SQL. Override schema/table for non-Supabase migration tracking.',
    {
      version: z.string().describe('Migration version (e.g. "20260525120000" or "0054_outbox_partition").'),
      name: z.string().optional().describe('Human-readable migration name.'),
      sql: z.string().describe('Migration SQL to execute.'),
      tracking_schema: z.string().optional().default('supabase_migrations'),
      tracking_table: z.string().optional().default('schema_migrations'),
      record: z.boolean().optional().default(true).describe('Set false to apply without recording (e.g. for ad-hoc patches).'),
    },
    async ({ version, name, sql, tracking_schema, tracking_table, record }) => {
      const pool = db._pool || db; // db is { query, _pool } — guard
      const client = await (db._pool ? db._pool.connect() : null);
      try {
        if (!client) {
          // Fall back to single-shot if pool is not exposed.
          if (record) {
            await db.query(
              `BEGIN; ${sql}; INSERT INTO ${ident(tracking_schema)}.${ident(tracking_table)} (version, name, statements) VALUES ($1, $2, ARRAY[$3]) ON CONFLICT (version) DO NOTHING; COMMIT;`,
              [version, name || null, sql],
            );
          } else {
            await db.query(sql);
          }
          return ok({ applied: true, version, recorded: record });
        }

        await client.query('BEGIN');
        if (record) {
          // The lock makes a second call with this version wait, then see the record.
          // The table may not exist yet: the first migration can be the one that creates it.
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`apply_migration:${version}`]);
          const tracked = await client.query(
            `SELECT to_regclass(format('%I.%I', $1::text, $2::text)) IS NOT NULL AS yes`,
            [tracking_schema, tracking_table],
          );
          if (tracked.rows[0].yes) {
            const done = await client.query(
              `SELECT 1 FROM ${ident(tracking_schema)}.${ident(tracking_table)} WHERE version::text = $1`,
              [version],
            );
            if (done.rowCount) throw new Error(`version ${version} is already recorded, so its SQL was not run`);
          }
        }
        // Run through PL/pgSQL, where PostgreSQL itself refuses COMMIT, ROLLBACK and SAVEPOINT.
        // The SQL travels in a setting, so no quoting in it can get out.
        await client.query(`SELECT set_config('mirror.migration', $1, true)`, [sql]);
        await client.query(`DO $$ BEGIN EXECUTE current_setting('mirror.migration'); END $$`);
        if (record) {
          // supabase_migrations.schema_migrations columns: version, statements (text[]), name
          const cols = await client.query(
            `SELECT column_name FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = $2;`,
            [tracking_schema, tracking_table],
          );
          const colNames = cols.rows.map((c) => c.column_name);
          const insertCols = ['version'];
          const insertVals = [version];
          if (colNames.includes('name')) { insertCols.push('name'); insertVals.push(name || null); }
          if (colNames.includes('statements')) { insertCols.push('statements'); insertVals.push([sql]); }
          const placeholders = insertVals.map((_, i) => `$${i + 1}`).join(', ');
          await client.query(
            `INSERT INTO ${ident(tracking_schema)}.${ident(tracking_table)} (${insertCols.map(ident).join(', ')})
             VALUES (${placeholders});`,
            insertVals,
          );
        }
        await client.query('COMMIT');
        return ok({ applied: true, version, recorded: record });
      } catch (e) {
        if (client) {
          try { await client.query('ROLLBACK'); } catch {}
        }
        const hint = /transaction (commands|statements)/i.test(e.message)
          ? '. Remove BEGIN, COMMIT, ROLLBACK and SAVEPOINT: the whole migration already runs in one transaction'
          : '';
        return err(`apply_migration rolled back: ${e.message}${hint}`);
      } finally {
        if (client) client.release();
      }
    },
  );

  mcp.tool(
    'pending_migrations',
    'Find out which of your migration files have not run on this database yet. Give it the versions from your migrations folder. It returns the ones that are not recorded, with counts, and runs nothing. '
    + 'It compares versions only, not the SQL. If the tracking table does not exist, it returns an error: list_migrations finds the table that is used.',
    {
      expected: z.array(
        z.object({
          version: z.string().describe('Exactly as it is recorded in the database, such as "20260525120000".'),
          name: z.string().optional().describe('Only for reading. It is not compared.'),
        }),
      ).describe('The migrations that should have run, usually one per file.'),
      tracking_schema: z.string().optional().default('supabase_migrations').describe('Schema of the table that records migrations.'),
      tracking_table: z.string().optional().default('schema_migrations').describe('Name of the table that records migrations.'),
      version_column: z.string().optional().default('version').describe('Column with the version.'),
    },
    async ({ expected, tracking_schema, tracking_table, version_column }) => {
      try {
        const exists = await tableExists(db, tracking_schema, tracking_table);
        if (!exists) {
          return err(`Tracking table ${tracking_schema}.${tracking_table} not found.`);
        }
        const r = await db.query(
          `SELECT ${ident(version_column)} AS version FROM ${ident(tracking_schema)}.${ident(tracking_table)};`,
        );
        const applied = new Set(r.rows.map((row) => String(row.version)));
        const pending = expected.filter((e) => !applied.has(String(e.version)));
        return ok({
          applied_count: applied.size,
          expected_count: expected.length,
          pending_count: pending.length,
          pending,
        });
      } catch (e) {
        return err(`pending_migrations failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'migration_diff',
    'List every migration version recorded in this database, so that two databases can be compared. One call reads one database: call it on each, such as testing and production, and compare the lists to see what is missing where. '
    + 'To compare the tables themselves use schema_snapshot, and to compare with your files use pending_migrations.',
    {
      tracking_schema: z.string().optional().default('supabase_migrations').describe('Schema of the table that records migrations.'),
      tracking_table: z.string().optional().default('schema_migrations').describe('Name of the table that records migrations.'),
      version_column: z.string().optional().default('version').describe('Column with the version.'),
      name_column: z.string().optional().default('name').describe('Column with the migration name, if there is one.'),
    },
    async ({ tracking_schema, tracking_table, version_column, name_column }) => {
      try {
        const exists = await tableExists(db, tracking_schema, tracking_table);
        if (!exists) return err(`Tracking table ${tracking_schema}.${tracking_table} not found.`);
        const cols = await db.query(
          `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2;`,
          [tracking_schema, tracking_table],
        );
        const colNames = cols.rows.map((c) => c.column_name);
        const select = [`${ident(version_column)} AS version`];
        if (colNames.includes(name_column)) select.push(`${ident(name_column)} AS name`);
        const r = await db.query(
          `SELECT ${select.join(', ')} FROM ${ident(tracking_schema)}.${ident(tracking_table)} ORDER BY 1;`,
        );
        return ok({ count: r.rowCount, migrations: r.rows });
      } catch (e) {
        return err(`migration_diff failed: ${e.message}`);
      }
    },
  );
}

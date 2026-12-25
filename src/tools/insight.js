import { z } from 'zod';
import { err, ok } from '../toolkit/common.js';

const USER_SCHEMAS = `n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`;

const words = (s) => String(s || '')
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const stem = (w) => w.replace(/ies$/, 'y').replace(/(?<=[a-z]{3})s$/, '');

function score(term, text) {
  const t = stem(term);
  const all = words(text).map(stem);
  if (all.includes(t)) return 3;
  return t.length >= 3 && all.some((w) => w.startsWith(t) || (w.length >= 3 && t.startsWith(w))) ? 1 : 0;
}

// Each check stands alone, so one missing permission does not hide the others.
const CHECKS = {
  tables_without_primary_key: `
    SELECT n.nspname AS schema, c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND ${USER_SCHEMAS}
      AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary)
    ORDER BY 1, 2 LIMIT 50`,
  foreign_keys_without_index: `
    SELECT n.nspname AS schema, c.relname AS table, k.conname AS constraint, pg_get_constraintdef(k.oid) AS definition
    FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE k.contype = 'f' AND ${USER_SCHEMAS}
      AND NOT EXISTS (
        SELECT 1 FROM pg_index i WHERE i.indrelid = k.conrelid AND i.indisvalid AND i.indpred IS NULL
          AND (SELECT array_agg(a ORDER BY a) FROM unnest((string_to_array(i.indkey::text, ' ')::int2[])[1:cardinality(k.conkey)]) a)
            = (SELECT array_agg(a ORDER BY a) FROM unnest(k.conkey) a))
    ORDER BY c.reltuples DESC LIMIT 50`,
  unverified_constraints: `
    SELECT n.nspname AS schema, c.relname AS table, k.conname AS constraint, pg_get_constraintdef(k.oid) AS definition
    FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT k.convalidated AND ${USER_SCHEMAS} AND pg_get_constraintdef(k.oid) NOT LIKE '%NOT ENFORCED%'
    ORDER BY 1, 2, 3 LIMIT 50`,
  invalid_indexes: `
    SELECT n.nspname AS schema, c.relname AS index FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT i.indisvalid AND ${USER_SCHEMAS} LIMIT 50`,
  duplicate_indexes: `
    SELECT i.indrelid::regclass::text AS table, array_agg(i.indexrelid::regclass::text) AS indexes
    FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${USER_SCHEMAS}
    GROUP BY i.indrelid, i.indkey::text, i.indclass::text, i.indcollation::text, i.indoption::text, i.indisunique,
      coalesce(pg_get_expr(i.indexprs, i.indrelid), ''), coalesce(pg_get_expr(i.indpred, i.indrelid), '')
    HAVING count(*) > 1 LIMIT 50`,
  unused_indexes: `
    SELECT s.schemaname AS schema, s.relname AS table, s.indexrelname AS index,
           pg_size_pretty(pg_relation_size(s.indexrelid)) AS size
    FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
    WHERE s.idx_scan = 0 AND NOT i.indisunique AND pg_relation_size(s.indexrelid) > 1048576
    ORDER BY pg_relation_size(s.indexrelid) DESC LIMIT 25`,
  tables_needing_vacuum: `
    SELECT schemaname AS schema, relname AS table, n_live_tup AS live_rows, n_dead_tup AS dead_rows, last_autovacuum
    FROM pg_stat_user_tables WHERE n_dead_tup > 10000 AND n_dead_tup > n_live_tup * 0.2
    ORDER BY n_dead_tup DESC LIMIT 25`,
  large_tables_mostly_scanned: `
    SELECT schemaname AS schema, relname AS table, seq_scan AS full_scans, coalesce(idx_scan, 0) AS index_scans, n_live_tup AS rows
    FROM pg_stat_user_tables WHERE n_live_tup > 10000 AND seq_scan > 100 AND seq_scan > coalesce(idx_scan, 0)
    ORDER BY seq_tup_read DESC LIMIT 25`,
  tables_never_used: `
    SELECT schemaname AS schema, relname AS table, n_live_tup AS rows, pg_size_pretty(pg_total_relation_size(relid)) AS size
    FROM pg_stat_user_tables WHERE seq_scan + coalesce(idx_scan, 0) = 0 AND n_tup_ins + n_tup_upd + n_tup_del = 0
      AND pg_total_relation_size(relid) > 1048576 ORDER BY pg_total_relation_size(relid) DESC LIMIT 25`,
  very_large_unpartitioned_tables: `
    SELECT n.nspname AS schema, c.relname AS table, pg_size_pretty(pg_table_size(c.oid)) AS size FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND NOT c.relispartition AND ${USER_SCHEMAS} AND pg_table_size(c.oid) > 53687091200 LIMIT 25`,
  names_that_need_quoting: `
    SELECT n.nspname AS schema, c.relname AS table, array_agg(a.attname::text) FILTER (WHERE quote_ident(a.attname) <> a.attname) AS columns
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    WHERE c.relkind IN ('r','p') AND ${USER_SCHEMAS} GROUP BY 1, 2
    HAVING quote_ident(c.relname) <> c.relname OR bool_or(quote_ident(a.attname) <> a.attname) LIMIT 50`,
  settings_to_review: `
    SELECT name, current_setting(name) AS value FROM pg_settings WHERE
      (name IN ('autovacuum', 'fsync', 'full_page_writes', 'track_counts') AND setting = 'off')
      OR (name = 'shared_buffers' AND setting::bigint <= 16384)
      OR (name = 'idle_in_transaction_session_timeout' AND setting = '0')
      OR (name = 'max_connections' AND setting::int > 500)`,
  transaction_id_wraparound: `
    SELECT datname AS database, age(datfrozenxid) AS age FROM pg_database WHERE age(datfrozenxid) > 1000000000`,
};

const ADVICE = {
  tables_without_primary_key: 'Add a primary key, so rows can be identified and replicated.',
  foreign_keys_without_index: 'Consider an index on these columns. Joins, and deletes on the parent table, may scan the whole table.',
  unverified_constraints: 'Added as NOT VALID, so older rows may break them. Check with ALTER TABLE <table> VALIDATE CONSTRAINT <constraint>, which does not block reads or writes.',
  invalid_indexes: 'Probably left by a failed CREATE INDEX CONCURRENTLY. Drop and rebuild them.',
  duplicate_indexes: 'Keep one of each group. The copies slow down writes.',
  unused_indexes: 'Not used since statistics were last reset. Check replicas and rare jobs before dropping any.',
  tables_needing_vacuum: 'Check that autovacuum is keeping up.',
  large_tables_mostly_scanned: 'Look at the queries on these tables. An index may be missing.',
  tables_never_used: 'Neither read nor written since statistics were last reset. Check before removing any.',
  very_large_unpartitioned_tables: 'Over 50 GB. Partitioning can help if queries or deletions follow a date or tenant.',
  names_that_need_quoting: 'These names only work in double quotes, a common cause of errors in generated SQL.',
  settings_to_review: 'fsync, full_page_writes, autovacuum and track_counts should be on. shared_buffers at 128 MB is the small default. An idle_in_transaction_session_timeout stops forgotten transactions from holding locks. For many connections, use a pooler.',
  transaction_id_wraparound: 'Urgent: more than 1 billion transactions since the last freeze. Vacuum before the limit of about 2 billion.',
};

export function register(mcp, db, { serverCanWrite }) {
  mcp.tool(
    'search_schema',
    'Find the tables and columns that match business words, using names, comments and enum values. Use this first '
    + 'on a large or unfamiliar database, before writing SQL. If you know the table, use describe_table, and to search in the rows, use find_text. '
    + 'Returns the best matches first, each with the matching columns, all column names, foreign keys and an estimated row count. Only tables that the current role can read are searched.',
    {
      terms: z.array(z.string().min(1)).min(1).max(20).describe('Business words, with synonyms, such as ["customer", "client", "buyer"].'),
      limit: z.number().int().min(1).max(50).optional().default(10).describe('How many tables to return.'),
    },
    async ({ terms, limit }) => {
      try {
        const r = await db.query(`
          SELECT n.nspname AS schema, c.relname AS table, obj_description(c.oid, 'pg_class') AS comment,
                 c.reltuples::bigint AS estimated_rows,
                 json_agg(json_build_object(
                   'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
                   'comment', col_description(c.oid, a.attnum),
                   'values', (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = a.atttypid)
                 ) ORDER BY a.attnum) AS columns,
                 (SELECT json_agg(pg_get_constraintdef(k.oid)) FROM pg_constraint k
                    WHERE k.conrelid = c.oid AND k.contype = 'f') AS foreign_keys
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          WHERE c.relkind IN ('r','p','v','m','f') AND NOT c.relispartition AND ${USER_SCHEMAS}
            AND has_schema_privilege(n.oid, 'USAGE') AND has_any_column_privilege(c.oid, 'SELECT')
          GROUP BY n.nspname, c.oid, c.relname, c.reltuples`);
        const flat = terms.flatMap(words);
        const ranked = r.rows.map((t) => {
          let total = 0;
          const hit = new Set();
          for (const term of flat) {
            const own = 3 * score(term, t.table) + 2 * score(term, t.comment) + score(term, t.schema);
            let best = 0;
            for (const c of t.columns) {
              const s = 2 * score(term, c.name) + score(term, c.comment) + (c.values || []).reduce((m, v) => Math.max(m, score(term, v)), 0);
              if (s) hit.add(c.name);
              best = Math.max(best, s);
            }
            total += own + best;
          }
          return { t, total, hit };
        }).filter((x) => x.total > 0).sort((a, b) => b.total - a.total || a.t.table.localeCompare(b.t.table));
        return ok({
          searched_tables: r.rows.length,
          matches: ranked.slice(0, limit).map(({ t, hit }) => ({
            schema: t.schema, table: t.table, comment: t.comment ?? undefined, estimated_rows: t.estimated_rows,
            matching_columns: t.columns.filter((c) => hit.has(c.name))
              .map((c) => Object.fromEntries(Object.entries(c).filter(([, v]) => v !== null))),
            all_columns: t.columns.map((c) => c.name),
            foreign_keys: t.foreign_keys ?? [],
          })),
        });
      } catch (e) {
        return err(`search_schema failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'check_access',
    'Show what the current database role may do: whether it is a superuser, and read, insert, update and delete access per table. Use it to plan before trying statements that would be refused, or after an error about permissions. '
    + 'Any role can call it. It also says which tables use row-level security, where list_policies shows the rules, and warns if the role has more rights than an AI needs. '
    + 'It covers whole tables, up to 500, not single columns. To create a limited role, use agent_role_sql.',
    { schema: z.string().optional().describe('Only this schema. Leave it out for all your own schemas.') },
    async ({ schema }) => {
      try {
        const role = (await db.query(`SELECT rolname AS role, rolsuper AS superuser, rolbypassrls AS bypasses_row_security,
          rolcreaterole AS can_create_roles FROM pg_roles WHERE rolname = current_user`)).rows[0];
        const { rows } = await db.query(`
          SELECT n.nspname AS schema, c.relname AS table,
                 has_any_column_privilege(c.oid, 'SELECT') AS read, has_any_column_privilege(c.oid, 'INSERT') AS insert,
                 has_any_column_privilege(c.oid, 'UPDATE') AS update, has_table_privilege(c.oid, 'DELETE') AS delete,
                 c.relrowsecurity AS row_security
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r','p') AND NOT c.relispartition AND ${USER_SCHEMAS} AND ($1::text IS NULL OR n.nspname = $1)
          ORDER BY 1, 2 LIMIT 500`, [schema ?? null]);
        const warnings = [];
        if (role.superuser) warnings.push('This role is a superuser. Use a limited role for AI agents.');
        else if (role.bypasses_row_security) warnings.push('This role ignores row-level security.');
        if (!serverCanWrite && rows.some((t) => t.insert || t.update || t.delete)) {
          warnings.push('The server is read-only, but this role can write. A read-only role would add a second layer of protection.');
        }
        return ok({ role, warnings, tables: rows });
      } catch (e) {
        return err(`check_access failed: ${e.message}`);
      }
    },
  );

  mcp.tool(
    'database_doctor',
    'Read-only health check of the whole database: missing primary keys, foreign keys without an index, duplicate, unused and invalid '
    + 'indexes, constraints never validated, tables needing vacuum, heavy full scans, transaction ID age and, if pg_stat_statements is installed, the slowest queries. '
    + 'Use it for a regular check, or to look for lasting causes when the database gets slower. For what is running right now use live_activity, and for one slow query use explain. '
    + 'Returns findings with advice, the checks that found nothing, and the ones that were skipped with the reason. It changes nothing and reads system tables only, so it is quick.',
    {},
    async () => {
      const findings = {};
      const healthy = [];
      const skipped = {};
      for (const [name, sql] of Object.entries(CHECKS)) {
        try {
          const { rows } = await db.query(sql);
          if (rows.length) findings[name] = { advice: ADVICE[name], items: rows };
          else healthy.push(name);
        } catch (e) {
          skipped[name] = e.message;
        }
      }
      try {
        const ext = await db.query(`SELECT quote_ident(n.nspname) AS schema FROM pg_extension e
          JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_stat_statements'`);
        if (!ext.rows.length) skipped.slowest_queries = 'pg_stat_statements is not installed.';
        else {
          const { rows } = await db.query(`
            SELECT left(query, 500) AS query, calls, round(mean_exec_time::numeric, 1) AS mean_ms, round(total_exec_time::numeric) AS total_ms
            FROM ${ext.rows[0].schema}.pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
            ORDER BY total_exec_time DESC LIMIT 10`);
          if (rows.length) findings.slowest_queries = { advice: 'Ordered by total time. Run explain on the ones that matter.', items: rows };
        }
      } catch (e) {
        skipped.slowest_queries = e.message;
      }
      return ok({ findings, healthy, skipped });
    },
  );
}

import { z } from 'zod';
import { pool } from '../db.js';
import { askPerson, canAsk } from '../safety/ask.js';
import { err, guarded, ident, ok, rows, tableColumns, USER_SCHEMAS } from './common.js';

const BIG_TABLE = 100_000;

const strip = (sql) => sql
  .replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, "''").replace(/'(?:[^']|'')*'/g, "''");

// An UPDATE or DELETE, also one inside WITH, without a WHERE of its own. A WHERE inside a subquery does not limit it.
function unboundedWrite(sql) {
  const s = sql.replace(/"(?:[^"]|"")*"/g, '"x"'); // a quoted name can contain brackets
  if (!/^(update|delete|with)\b/i.test(s)) return false;
  for (const m of s.matchAll(/(?:^|[()])\s*(?:update|delete)\b/gi)) {
    let depth = 0;
    let own = '';
    for (const ch of s.slice(m.index + m[0].length)) {
      if (ch === '(') depth++;
      else if (ch === ')' && --depth < 0) break;
      own += depth === 0 ? ch : ' ';
    }
    if (!/\bwhere\b/i.test(own)) return true;
  }
  return false;
}

// CASCADE in ON DELETE CASCADE or ON UPDATE CASCADE only describes a foreign key.
const CASCADE = String.raw`(?<!\bon\s+(?:delete|update)\s+)\bcascade\b`;

// level: danger = data loss or long outage, warning = blocks or can fail, info = worth knowing
const RULES = [
  [/^drop\s+table\b/i, 'danger', 'Deletes the table and its data.', 'Rename it first, wait, then drop it after a backup.'],
  [/^drop\s+schema\b/i, 'danger', 'Deletes the schema, and with CASCADE every table, view and function in it, with their data.', 'Take a backup first, and drop the objects inside one by one so you can see what goes.'],
  [/^drop\s+database\b/i, 'danger', 'Deletes the whole database and all its data.', 'Take a backup first, and check the database name.'],
  [/^truncate\b/i, 'danger', 'Deletes every row.', 'Take a backup first.'],
  [new RegExp(`^truncate\\b.*${CASCADE}`, 'is'), 'danger', 'CASCADE also empties every table that references this one, which the statement does not name.', 'Run it without CASCADE first: PostgreSQL then names the tables that depend on it.'],
  [new RegExp(`^(drop\\b|alter\\b.*\\bdrop\\b).*${CASCADE}`, 'is'), 'danger', 'CASCADE also removes objects that depend on this one, such as views and foreign keys, which the statement does not name.', 'Run it without CASCADE first: PostgreSQL then names the objects that depend on it.'],
  // DROP without COLUMN still drops a column, unless it drops a constraint or a column property.
  [/^alter\s+table\b.*\bdrop\s+(?!(?:constraint|default|not\s+null|identity|expression)\b)/is, 'danger', 'Deletes the column and its data. Running code that still uses it will fail.', 'Deploy code that no longer uses the column first.'],
  [{ test: unboundedWrite }, 'danger', 'Has no WHERE of its own, so it affects every row. A WHERE inside a subquery does not limit it.', 'Add a WHERE clause, or work in batches.'],
  [/^alter\s+table\b.*\bdisable\s+trigger\b/is, 'warning', 'The trigger stops running, so whatever it does, such as audit rows or checks, no longer happens.', 'Enable it again in the same migration, or drop the trigger on purpose.'],
  [/^alter\s+table\b.*\bdisable\s+row\s+level\s+security\b/is, 'warning', 'Its row-level security policies stop applying, so every role with access sees and changes every row.', 'Enable it again in the same migration, or fix the policy instead.'],
  [/^vacuum\s*(\(.*?\bfull\b.*?\)|full\b)|^cluster\b/is, 'danger', 'Rewrites the table and blocks all reads and writes meanwhile.', 'Use plain VACUUM, or a tool such as pg_repack.'],
  [/^alter\s+table\b.*\balter\s+(column\s+)?\S+\s+(set\s+data\s+)?type\b/is, 'danger', 'Often rewrites the whole table and blocks all reads and writes meanwhile.', 'Add a new column, copy the data in batches, then switch.'],
  [/^create\s+(unique\s+)?index\s+(?!concurrently\b)/i, 'warning', 'Blocks writes to the table until the index is built.', 'Use CREATE INDEX CONCURRENTLY, outside a transaction.'],
  [/^drop\s+index\s+(?!concurrently\b)/i, 'warning', 'Blocks reads and writes while it waits for its lock.', 'Use DROP INDEX CONCURRENTLY, outside a transaction.'],
  [/^reindex\b(?!.*\bconcurrently\b)/is, 'warning', 'Blocks writes, and reads that use the index.', 'Use REINDEX ... CONCURRENTLY.'],
  [/^alter\s+table\b.*\badd\s+(column\s+)?(?!constraint|primary|unique|check|foreign)\S+\s+(?!.*\bdefault\b).*\bnot\s+null\b/is, 'warning', 'Fails if the table already has rows, because there is no DEFAULT.', 'Add a DEFAULT, or add the column as nullable, fill it, then require it.'],
  [/^alter\s+table\b.*\badd\b.*\bdefault\s+(random|gen_random_uuid|uuid_generate_v\d|clock_timestamp|nextval)\b/is, 'warning', 'The default differs per row, so the whole table is rewritten under a full lock.', 'Add the column without a default, set the default for new rows, then fill old rows in batches.'],
  [/^alter\s+table\b.*\bset\s+not\s+null\b/is, 'warning', 'Scans the whole table while blocking reads and writes.', 'Add CHECK (col IS NOT NULL) NOT VALID, then VALIDATE it, then SET NOT NULL.'],
  [/^alter\s+table\b.*\badd\b.*\b(foreign\s+key|references)\b(?!.*\bnot\s+valid\b)/is, 'warning', 'Checks every row while blocking writes on both tables.', 'Add it as NOT VALID, then run VALIDATE CONSTRAINT separately.'],
  [/^alter\s+table\b.*\badd\s+(constraint\s+\S+\s+)?check\b(?!.*\bnot\s+valid\b)/is, 'warning', 'Checks every row while blocking reads and writes.', 'Add it as NOT VALID, then run VALIDATE CONSTRAINT separately.'],
  [/^alter\s+table\b.*\badd\s+(constraint\s+\S+\s+)?(unique|primary\s+key)\b(?!.*\busing\s+index\b)/is, 'warning', 'Builds an index while blocking reads and writes.', 'Build a unique index CONCURRENTLY, then add the constraint USING INDEX.'],
  [/^alter\s+table\b.*\brename\b/is, 'warning', 'Running code that uses the old name will fail.', 'Add the new name, move the code over, then remove the old one.'],
  [/^lock\s+table\b/i, 'warning', 'Holds an explicit lock.', 'Keep the transaction very short.'],
  [/\bconcurrently\b/i, 'info', 'CONCURRENTLY cannot run inside a transaction, so apply_migration cannot run it.', 'Run it on its own.'],
];

export function reviewMigration(sql) {
  const statements = strip(sql).split(';').map((s) => s.trim()).filter(Boolean);
  const findings = statements.flatMap((s, i) => RULES.filter(([match]) => match.test(s))
    .map(([, level, problem, safer]) => ({ statement: i + 1, sql: s.slice(0, 200), level, problem, safer })));
  if (statements.some((s) => /^alter\s+table\b/i.test(s)) && !/\block_timeout\b/i.test(sql)) {
    findings.push({ statement: 0, level: 'info', problem: 'No lock_timeout is set, so waiting for a lock can block everyone behind it.', safer: "Start with SET lock_timeout = '5s' and retry if it fails." });
  }
  return { statements, findings };
}

const tableOf = (s) => s.match(/^(?:alter\s+table|update|delete\s+from|truncate(?:\s+table)?|drop\s+table|vacuum\s+full|cluster)\s+(?:if\s+exists\s+)?(?:only\s+)?([\w".]+)/i)?.[1]
  ?? s.match(/^create\s+(?:unique\s+)?index\b.*?\bon\s+(?:only\s+)?([\w".]+)/is)?.[1];

async function snapshot(schema) {
  const list = await rows(`
    SELECT c.relname AS name, md5(concat_ws('|', c.relkind,
      (SELECT string_agg(concat_ws(':', a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid)), ',' ORDER BY a.attname)
         FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
      (SELECT string_agg(pg_get_constraintdef(k.oid), ',' ORDER BY pg_get_constraintdef(k.oid)) FROM pg_constraint k WHERE k.conrelid = c.oid),
      (SELECT string_agg(regexp_replace(pg_get_indexdef(i.indexrelid), 'INDEX \\S+ ON', 'INDEX ON'), ',' ORDER BY regexp_replace(pg_get_indexdef(i.indexrelid), 'INDEX \\S+ ON', 'INDEX ON')) FROM pg_index i WHERE i.indrelid = c.oid),
      CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid) END,
      concat_ws(':', c.relrowsecurity, c.relforcerowsecurity),
      (SELECT string_agg(concat_ws(':', p.polname, p.polcmd, p.polpermissive, p.polroles::regrole[]::text, pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)), ',' ORDER BY p.polname)
         FROM pg_policy p WHERE p.polrelid = c.oid),
      (SELECT string_agg(concat_ws(':', t.tgenabled, pg_get_triggerdef(t.oid)), ',' ORDER BY t.tgname) FROM pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal))) AS hash
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','f')
    UNION ALL
    SELECT t.typname, md5('enum|' || (SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid))
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = $1 AND t.typtype = 'e' ORDER BY 1`, [schema]);
  return Object.fromEntries(list.map((r) => [r.name, r.hash]));
}

export function register(mcp, { approvals }) {
  mcp.tool(
    'check_migration',
    'Review migration SQL before anyone runs it: data loss, statements that block the application, and a safer way to do each. Nothing is executed. '
    + 'Returns the highest risk (danger, warning, info or none found) and a list of findings, each with the statement, the problem, the safer way and, if known, how many rows the table has. '
    + 'It looks for known patterns, so no finding does not mean safe, and it does not check whether the SQL is valid. Use undo_script to prepare the way back, and check_sql for a single query.',
    { sql: z.string().describe('The whole migration in PostgreSQL SQL. Several statements are separated by semicolons.') },
    guarded('check_migration', async ({ sql }) => {
      const { statements, findings } = reviewMigration(sql);
      for (const f of findings.filter((x) => x.statement)) {
        const name = tableOf(statements[f.statement - 1]);
        if (!name) continue;
        const [t] = await rows('SELECT reltuples::bigint AS rows FROM pg_class WHERE oid = to_regclass($1)', [name]);
        if (t && Number(t.rows) >= 0) {
          f.table_rows = t.rows;
          f.large_table = Number(t.rows) >= BIG_TABLE;
        }
      }
      const worst = ['danger', 'warning', 'info'].find((l) => findings.some((f) => f.level === l)) ?? 'none found';
      return ok({ statements: statements.length, highest_risk: worst, findings });
    }),
  );

  mcp.tool(
    'schema_snapshot',
    'Find out whether a schema is the same in two databases, such as testing and production. Call it on the first database, then on the second with the first result as compare_with. '
    + 'Without compare_with it returns objects: one fingerprint per table and view, made from its columns, defaults, constraints, indexes, view text, row-level security, policies and triggers, and one per enum type, made from its values. With it, it returns only_here, only_there and different. '
    + 'It names what differs, not how: call describe_table on both for that. Rows and functions are not compared. Use migration_diff to compare the migrations that ran.',
    { schema: z.string().describe('Schema name, such as "public".'), compare_with: z.record(z.string(), z.string()).optional().describe('The "objects" value that schema_snapshot returned on the other database, unchanged: table, view and enum names with their fingerprints.') },
    guarded('schema_snapshot', async ({ schema, compare_with }) => {
      const objects = await snapshot(schema);
      if (!compare_with) return ok({ schema, objects });
      const here = Object.keys(objects);
      const there = Object.keys(compare_with);
      const only_here = here.filter((n) => !(n in compare_with));
      const only_there = there.filter((n) => !(n in objects));
      const different = here.filter((n) => n in compare_with && compare_with[n] !== objects[n]);
      return ok({ schema, same: !only_here.length && !only_there.length && !different.length, only_here, only_there, different });
    }),
  );

  mcp.tool(
    'live_activity',
    'Show what the database is doing at this moment: running queries with their duration, who blocks whom, connection use, transactions idle for more than 5 minutes, replication delay and the 10 largest tables. '
    + 'Use it first when the application is slow or hangs. For lasting problems, such as missing indexes, use database_doctor. It is one quick look, so call it again to see changes. '
    + 'A role without pg_monitor sees only its own sessions, so an empty list does not prove that nothing is running. At most 25 sessions per list.',
    {},
    guarded('live_activity', async () => {
      const [connections] = await rows(`SELECT count(*) AS used, current_setting('max_connections')::int AS maximum,
        count(*) FILTER (WHERE state = 'idle in transaction') AS idle_in_transaction FROM pg_stat_activity WHERE backend_type = 'client backend'`);
      return ok({
        connections,
        running: await rows(`SELECT pid, usename AS role, application_name, state, wait_event_type, round(extract(epoch FROM now() - query_start)) AS seconds, left(query, 300) AS query
          FROM pg_stat_activity WHERE state = 'active' AND pid <> pg_backend_pid() AND backend_type = 'client backend' ORDER BY query_start LIMIT 25`),
        blocked: await rows(`SELECT pid, pg_blocking_pids(pid) AS blocked_by, round(extract(epoch FROM now() - query_start)) AS seconds, left(query, 300) AS query
          FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0 LIMIT 25`),
        long_idle_transactions: await rows(`SELECT pid, usename AS role, application_name, round(extract(epoch FROM now() - xact_start)) AS seconds
          FROM pg_stat_activity WHERE state = 'idle in transaction' AND xact_start < now() - interval '5 minutes' LIMIT 25`),
        replicas: await rows('SELECT application_name, state, sync_state, replay_lag::text AS delay FROM pg_stat_replication'),
        database_size: (await rows('SELECT pg_size_pretty(pg_database_size(current_database())) AS size'))[0].size,
        largest_tables: await rows(`SELECT n.nspname AS schema, c.relname AS table, pg_size_pretty(pg_total_relation_size(c.oid)) AS size, c.reltuples::bigint AS rows
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND ${USER_SCHEMAS} ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 10`),
      });
    }),
  );

  mcp.tool(
    'agent_role_sql',
    'Write the SQL that creates a limited, read-only database role for an AI agent, with only the tables you list and without the columns you hide. Nothing is executed: a person reviews and runs it. PostgreSQL then enforces it, whatever the agent does.',
    {
      role: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/).describe('Name for the new role, in small letters, such as "ai_reader".'),
      tables: z.array(z.object({
        schema: z.string(), table: z.string(), hide_columns: z.array(z.string()).optional().default([]).describe('Columns the role must not read, such as email.'),
      })).min(1).max(200).describe('The only tables the role may read.'),
    },
    guarded('agent_role_sql', async ({ role, tables }) => {
      const [{ db }] = await rows('SELECT current_database() AS db');
      const r = ident(role);
      const lines = [
        `CREATE ROLE ${r} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 10;`,
        `ALTER ROLE ${r} SET default_transaction_read_only = on;`,
        `ALTER ROLE ${r} SET statement_timeout = '30s';`,
        `GRANT CONNECT ON DATABASE ${ident(db)} TO ${r};`,
        ...[...new Set(tables.map((t) => t.schema))].map((s) => `GRANT USAGE ON SCHEMA ${ident(s)} TO ${r};`),
      ];
      for (const t of tables) {
        const columns = (await tableColumns(t.schema, t.table)).map((c) => c.name);
        const unknown = t.hide_columns.filter((c) => !columns.includes(c));
        if (unknown.length) throw new Error(`${t.schema}.${t.table} has no column ${unknown.join(', ')}`);
        const visible = columns.filter((c) => !t.hide_columns.includes(c));
        if (!visible.length) throw new Error(`every column of ${t.schema}.${t.table} would be hidden, so leave the table out`);
        const list = t.hide_columns.length ? ` (${visible.map(ident).join(', ')})` : '';
        lines.push(`GRANT SELECT${list} ON ${ident(t.schema)}.${ident(t.table)} TO ${r};`);
      }
      return ok({
        sql: lines.join('\n'),
        next_steps: [
          `Set a password with \\password ${role} in psql, so it is not stored in logs.`,
          'Use the new role in DATABASE_URL, then run check_access to confirm. Access granted to PUBLIC still applies to this role.',
          'New tables and columns are not included until you grant them.',
        ],
      });
    }),
  );

  if (approvals) {
    mcp.tool(
      'cancel_query',
      'Cancel one running query, after a person approves. The connection stays open. Get the pid from live_activity.',
      { pid: z.number().int(), reason: z.string() },
      guarded('cancel_query', async ({ pid, reason }, extra) => {
        if (!canAsk(mcp)) return err('cancel_query: this MCP client cannot ask a person for approval, so nothing was cancelled.');
        const find = () => rows(`SELECT usename AS role, application_name, query, query_start::text AS started FROM pg_stat_activity
          WHERE pid = $1 AND state = 'active' AND backend_type = 'client backend'`, [pid]);
        const [q] = await find();
        if (!q) return err(`cancel_query: no running query has pid ${pid}.`);
        const yes = await askPerson(mcp, extra, `An AI agent wants to cancel a running query.\n\nReason given by the agent: ${reason}\n\nRole: ${q.role}, application: ${q.application_name || 'unknown'}, started: ${q.started}\n\n${q.query.slice(0, 1000)}`, 'Cancel this query');
        if (!yes) return err('cancel_query: the person did not approve, so nothing was cancelled.');
        const [now] = await find();
        if (now?.started !== q.started) return err('cancel_query: that query has already finished, so nothing was cancelled.');
        const r = await pool.query('SELECT pg_cancel_backend($1) AS sent', [pid]);
        return ok({ cancelled: r.rows[0].sent, pid });
      }),
    );
  }
}

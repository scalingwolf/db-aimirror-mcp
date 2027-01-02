import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { reviewMigration } from '../src/toolkit/operations.js';
import { review } from '../src/toolkit/backup.js';
import { actions, split } from '../src/toolkit/undo.js';
import { lint } from '../src/toolkit/sql.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const admin = new pg.Client({ connectionString: DATABASE_URL });
const open = [];

async function connect(env = {}, onApproval) {
  const client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: onApproval ? { elicitation: {} } : {} });
  if (onApproval) client.setRequestHandler(ElicitRequestSchema, onApproval);
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['src/server.js', '--stdio'], stderr: 'ignore',
    env: { ...process.env, ALLOW_WRITE: '', DATABASE_URL, ...env },
  }));
  open.push(client);
  return async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    let json;
    try { json = JSON.parse(r.content[0].text); } catch {}
    return { ...r, text: r.content[0].text, json };
  };
}

let call;
before(async () => {
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS mcp_kit CASCADE; DROP SCHEMA IF EXISTS mcp_kit2 CASCADE; CREATE SCHEMA mcp_kit; CREATE SCHEMA mcp_kit2;
    CREATE TABLE mcp_kit.customers (id serial PRIMARY KEY, email text, city text, score numeric, contact text, meta jsonb, spot point, created_at timestamptz DEFAULT '2026-01-02');
    INSERT INTO mcp_kit.customers (email, city, score, contact) SELECT 'user' || g || '@example.com', 'Chennai', 10 + g % 3, NULL FROM generate_series(1, 200) g;
    INSERT INTO mcp_kit.customers (email, city, score) VALUES ('broken', 'Chennai', 100000), ('broken', 'Chennai', 100000);
    CREATE TABLE mcp_kit.orders (id serial PRIMARY KEY, customer_id int, amount numeric, status text);
    INSERT INTO mcp_kit.orders (customer_id, amount, status) SELECT 1 + g % 200, g, CASE WHEN g % 1000 = 0 THEN 'refund' ELSE 'paid' END FROM generate_series(1, 20000) g;
    INSERT INTO mcp_kit.orders (customer_id, amount, status) VALUES (99999, 1, 'paid');
    CREATE TABLE mcp_kit.empty_one (id int PRIMARY KEY, note text);
    CREATE TABLE mcp_kit2.empty_one (id int PRIMARY KEY, note varchar(9)); CREATE TABLE mcp_kit2.customers (LIKE mcp_kit.customers);
    ANALYZE;`);
  call = await connect();
});
after(async () => {
  for (const c of open) await c.close();
  await admin.query('DROP SCHEMA IF EXISTS mcp_kit CASCADE; DROP SCHEMA IF EXISTS mcp_kit2 CASCADE');
  await admin.query('DROP OWNED BY kit_agent; DROP ROLE kit_agent').catch(() => {});
  await admin.end();
});

test('inspection lists pg-prefixed application schemas but keeps PostgreSQL internals hidden', async () => {
  const { rows: [{ exists }] } = await admin.query(
    'SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS exists',
    ['pgboss'],
  );
  const createdSchema = !exists;
  let createdFunction = false;

  try {
    if (createdSchema) await admin.query('CREATE SCHEMA pgboss');
    await admin.query(`
      CREATE FUNCTION pgboss.mcp_issue_234_probe()
      RETURNS integer
      LANGUAGE sql
      IMMUTABLE
      AS 'SELECT 234';
    `);
    createdFunction = true;

    for (const include_internal of [false, true]) {
      const { json, text } = await call('list_schemas', { include_internal });
      assert.ok(json, text);
      const schemas = json.schemas.map(({ schema }) => schema);
      assert.ok(schemas.includes('pgboss'), `include_internal=${include_internal}`);
      assert.ok(!schemas.includes('pg_catalog'));
      assert.ok(!schemas.includes('pg_toast'));
    }

    const { json, text } = await call('list_functions');
    assert.ok(json, text);
    assert.ok(json.functions.some(({ schema, name }) => schema === 'pgboss' && name === 'mcp_issue_234_probe'));
    assert.ok(!json.functions.some(({ schema }) => schema === 'pg_catalog' || schema === 'pg_toast'));
  } finally {
    if (createdFunction) await admin.query('DROP FUNCTION IF EXISTS pgboss.mcp_issue_234_probe()');
    if (createdSchema) await admin.query('DROP SCHEMA IF EXISTS pgboss');
  }
});

test('check_sql validates without running, and explains errors', async () => {
  assert.equal((await call('check_sql', { sql: 'SELECT id FROM mcp_kit.orders WHERE id = 1' })).json.valid, true);
  const bad = (await call('check_sql', { sql: 'SELECT * FROM mcp_kit.custmers' })).json;
  assert.equal(bad.valid, false);
  assert.match(bad.error, /mcp_kit\.customers/);
  const slow = Date.now();
  assert.ok((await call('check_sql', { sql: 'SELECT pg_sleep(5)' })).json.valid);
  assert.ok(Date.now() - slow < 2000);
});

test('lint finds common mistakes and ignores text inside strings', () => {
  assert.match(lint('SELECT a FROM t WHERE b = NULL').join(), /IS NULL/);
  assert.match(lint('SELECT a FROM t WHERE a NOT IN (SELECT b FROM u)').join(), /NOT EXISTS/);
  assert.match(lint('SELECT sum(o.x) FROM a JOIN b USING (i) JOIN o USING (j)').join(), /more than once/);
  assert.deepEqual(lint("SELECT a FROM t WHERE b = 'x = NULL limit select *'"), []);
  assert.deepEqual(lint("SELECT '2' * price FROM t"), []);
  assert.deepEqual(lint("SELECT $$2$$ * price FROM t"), []);
  assert.match(lint("SELECT a FROM t WHERE name LIKE 'anna'").join(), /exact value/);
  assert.match(lint("SELECT a FROM t WHERE name NOT ILIKE 'anna'").join(), /exact value/);
  assert.match(lint(String.raw`SELECT a FROM t WHERE name LIKE 'anna\%'`).join(), /exact value/);
  assert.deepEqual(lint("SELECT a FROM t WHERE name LIKE 'anna%'"), []);
  assert.deepEqual(lint("SELECT a FROM t WHERE name LIKE 'a_na'"), []);
  assert.deepEqual(lint("SELECT a FROM t WHERE name LIKE 'ann' || '%'"), []);
  assert.deepEqual(lint("SELECT a FROM t WHERE b = 'name LIKE anna'"), []);
  assert.deepEqual(lint("SELECT a FROM t -- name LIKE 'anna'\nWHERE b = 1"), []);
  assert.deepEqual(lint("SELECT a FROM t /* name LIKE 'anna' */ WHERE b = 1"), []);
  assert.deepEqual(lint(String.raw`SELECT a FROM t WHERE name LIKE 'anna\\%'`), []);
  assert.deepEqual(lint(String.raw`SELECT a FROM t WHERE name LIKE E'anna\%'`), []);
  assert.match(lint(String.raw`SELECT a FROM t WHERE name LIKE E'anna\\%'`).join(), /exact value/);
  assert.match(lint("SELECT a FROM t WHERE name LIKE 'a%' OR name LIKE 'anna'").join(), /exact value/);
  assert.deepEqual(lint("SELECT a FROM t WHERE name LIKE ('anna') || '%'"), []);
  assert.deepEqual(lint(String.raw`SELECT a FROM t WHERE name LIKE 'anna\%' ESCAPE '!'`), []);
  assert.deepEqual(lint(String.raw`SELECT a FROM t WHERE name LIKE E'anna\x25'`), []);
  assert.match(lint('SELECT count(*) / 3 FROM t').join(), /drops the fraction/);
  assert.match(lint('SELECT count(*) / count(*) FROM t').join(), /drops the fraction/);
  assert.match(lint('SELECT count(*) FILTER (WHERE x) / count(*) FROM t').join(), /drops the fraction/);
  assert.deepEqual(lint('SELECT count(*) / 3.0 FROM t'), []);
  assert.deepEqual(lint('SELECT count(*)::numeric / 3 FROM t'), []);
  assert.deepEqual(lint('SELECT count(*) / 3::numeric FROM t'), []);
  assert.deepEqual(lint('SELECT count(*) / 3::float8 FROM t'), []);
  assert.deepEqual(lint('SELECT 100.0 * count(*) / count(*) FROM t'), []);
  assert.deepEqual(lint('SELECT count(*) / total FROM t'), []);
  assert.deepEqual(lint('SELECT amount / 3 FROM t'), []);
  assert.deepEqual(lint("SELECT a FROM t WHERE b = 'count(*) / 3'"), []);
  assert.deepEqual(lint('SELECT "count(*) / 3" FROM t'), []);
  assert.deepEqual(lint('SELECT a FROM t -- count(*) / 3\nWHERE b = 1'), []);
  assert.deepEqual(lint('SELECT a FROM t /* count(*) / 3 */ WHERE b = 1'), []);
});

test('compare_queries', async () => {
  const a = 'SELECT id, amount FROM mcp_kit.orders WHERE id <= 5';
  assert.equal((await call('compare_queries', { sql_a: a, sql_b: 'SELECT id, amount FROM mcp_kit.orders WHERE id < 6; ' })).json.same, true);
  const diff = (await call('compare_queries', { sql_a: a, sql_b: 'SELECT id, amount FROM mcp_kit.orders WHERE id <= 4' })).json;
  assert.deepEqual([diff.same, diff.only_in_a, diff.only_in_b], [false, '1', '0']);
  assert.equal((await call('compare_queries', { sql_a: 'SELECT 1 UNION ALL SELECT 1', sql_b: 'SELECT 1' })).json.same, false, 'duplicates count');
});

test('suggest_indexes', async () => {
  const r = (await call('suggest_indexes', { sql: "SELECT * FROM mcp_kit.orders WHERE status = 'refund' AND amount > 10" })).json;
  assert.match(r.suggestions[0].statement, /ON "mcp_kit"\."orders" \("status", "amount"\)/);
  const { rows: [hypo] } = await admin.query("SELECT count(*)::int AS n FROM pg_extension WHERE extname = 'hypopg'");
  if (hypo.n) assert.ok(r.suggestions[0].tested.cost_with_index < r.suggestions[0].tested.cost_before);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname = 'mcp_kit' AND tablename = 'orders'")).rows[0].n, 1);
});

test('suggest_indexes: OR gives one index per column', async () => {
  const r = (await call('suggest_indexes', { sql: "SELECT id FROM mcp_kit.orders WHERE status = 'refund' OR amount = 10" })).json;
  const statements = r.suggestions.map((s) => s.statement);
  assert.equal(statements.length, 2, statements.join('\n'));
  assert.match(statements[0], /ON "mcp_kit"\."orders" \("status"\)$/);
  assert.match(statements[1], /ON "mcp_kit"\."orders" \("amount"\)$/);
});

test('suggest_indexes skips a small table and keeps one without statistics', async () => {
  await admin.query(`CREATE TABLE mcp_kit.tiny (id int, status text); INSERT INTO mcp_kit.tiny VALUES (1, 'a'), (2, 'b'); ANALYZE mcp_kit.tiny;
    CREATE TABLE mcp_kit.fresh (id int, status text);`);
  try {
    const small = (await call('suggest_indexes', { sql: "SELECT * FROM mcp_kit.tiny WHERE status = 'a'" })).json;
    assert.deepEqual(small.suggestions, []);
    assert.match(small.note, /mcp_kit\.tiny[\s\S]*fewer than 5,000 rows/);
    const fresh = (await call('suggest_indexes', { sql: "SELECT * FROM mcp_kit.fresh WHERE status = 'a'" })).json;
    assert.match(fresh.suggestions[0].statement, /ON "mcp_kit"\."fresh" \("status"\)/);
  } finally {
    await admin.query('DROP TABLE mcp_kit.tiny, mcp_kit.fresh');
  }
});

test('profile_table counts oid values without averaging them', async () => {
  await admin.query(`CREATE TABLE mcp_kit.objects (object_id oid, size int);
    INSERT INTO mcp_kit.objects VALUES (10, 1), (10, 2), (20, 3), (NULL, 4)`);
  try {
    const { json, text } = await call('profile_table', { schema: 'mcp_kit', table: 'objects' });
    assert.ok(json, text);
    const [id, size] = json.columns;
    assert.equal(id.empty_percent, 25);
    assert.equal(id.distinct, 2);
    assert.deepEqual([id.min, id.max], ['10', '20']);
    assert.ok(!('average' in id));
    assert.equal(size.average, 2.5);
  } finally {
    await admin.query('DROP TABLE mcp_kit.objects');
  }
});

test('profile_table finds the planted problems', async () => {
  const { json, text } = await call('profile_table', { schema: 'mcp_kit', table: 'customers' });
  assert.ok(json, text);
  const issues = json.issues.join('\n');
  assert.match(issues, /contact is always empty/);
  assert.match(issues, /city has the same value in every row/);
  assert.match(issues, /score has 2 values more than 5 standard deviations/);
  assert.match(issues, /email looks like email, but 2 values do not match/);
  assert.match(issues, /1 rows repeat another row/);
  assert.deepEqual(json.columns.find((c) => c.name === 'email').personal_data, ['email']);
  assert.ok(!(await call('profile_table', { schema: 'mcp_kit', table: 'empty_one' })).isError);
  assert.ok((await call('profile_table', { schema: 'mcp_kit', table: 'nope' })).isError);
});

test('find_personal_data names columns without returning values', async () => {
  const r = await call('find_personal_data', { schema: 'mcp_kit' });
  assert.ok(r.json.columns.some((c) => c.table === 'customers' && c.column === 'email'));
  assert.doesNotMatch(r.text, /example\.com/);
});

test('find_personal_data recognises Social Security and Social Insurance numbers by their form', async () => {
  await admin.query("CREATE TABLE mcp_kit.staff (code text, number text, ref text); INSERT INTO mcp_kit.staff SELECT '234-56-' || (1000 + g), '123-456-782', 'AB123456C' FROM generate_series(1, 20) g; ANALYZE mcp_kit.staff");
  try {
    const { json } = await call('find_personal_data', { schema: 'mcp_kit' });
    assert.deepEqual(json.columns.filter((c) => c.table === 'staff').map((c) => [c.column, c.reason]), [
      ['code', ['SSN in 20 of 20 sampled values']],
      ['number', ['SIN in 20 of 20 sampled values']],
      ['ref', ['NI number in 20 of 20 sampled values']],
    ]);
  } finally {
    await admin.query('DROP TABLE mcp_kit.staff');
  }
});

test('relationships finds undeclared links and broken references', async () => {
  const r = (await call('relationships', { schema: 'mcp_kit', diagram: true, check_missing: true })).json;
  const link = r.likely_but_not_declared.find((l) => l.table === 'orders');
  assert.deepEqual([link.column, link.ref_table, link.missing_references], ['customer_id', 'customers', '1']);
  assert.match(r.mermaid, /customers \|\|\.\.o\{ orders/);
});

for (const name of ['list_tables', 'check_access', 'relationships', 'schema_snapshot']) {
  test(`${name} reports an unknown schema by name`, async () => {
    for (const schema of ['MCP_KIT', '']) {
      const r = await call(name, { schema });
      assert.equal(r.isError, true, r.text);
      assert.ok(r.text.includes(`Schema "${schema}" does not exist.`), r.text);
    }
  });
}

test('schema inspection tools accept an existing empty schema', async () => {
  const schema = 'Kit_Empty';
  await admin.query('CREATE SCHEMA "Kit_Empty"');
  try {
    assert.deepEqual((await call('list_tables', { schema })).json, { tables: [] });
    assert.deepEqual((await call('check_access', { schema })).json.tables, []);
    assert.deepEqual((await call('relationships', { schema })).json, { declared: [], likely_but_not_declared: [] });
    assert.deepEqual((await call('schema_snapshot', { schema })).json, { schema, objects: {} });
  } finally {
    await admin.query('DROP SCHEMA "Kit_Empty"');
  }
});

test('optional schema filters still list accessible user tables and respect system-schema filtering', async () => {
  const tables = (await call('list_tables')).json.tables;
  assert.ok(tables.some((t) => t.table_schema === 'mcp_kit' && t.table_name === 'orders'));
  assert.ok(!tables.some((t) => t.table_schema === 'pg_catalog'));
  assert.ok((await call('list_tables', { schema: 'pg_catalog' })).json.tables.some((t) => t.table_name === 'pg_class'));

  const access = (await call('check_access')).json.tables;
  assert.ok(access.some((t) => t.schema === 'mcp_kit' && t.table === 'orders'));
  assert.deepEqual((await call('check_access', { schema: 'pg_catalog' })).json.tables, []);
});

test('check_migration flags risky statements only', async () => {
  const levels = (sql) => reviewMigration(sql).findings.filter((f) => f.statement).map((f) => f.level);
  const risky = {
    'DROP TABLE a': 'danger', 'DELETE FROM a': 'danger', 'ALTER TABLE a DROP COLUMN b': 'danger', 'ALTER TABLE a ALTER COLUMN b TYPE bigint': 'danger',
    'VACUUM FULL a': 'danger', 'CREATE INDEX i ON a (b)': 'warning', 'ALTER TABLE a ADD COLUMN b int NOT NULL': 'warning', 'ALTER TABLE a ALTER COLUMN b SET NOT NULL': 'warning',
    'ALTER TABLE a ADD CONSTRAINT c FOREIGN KEY (x) REFERENCES b (id)': 'warning', 'ALTER TABLE a ADD PRIMARY KEY (id)': 'warning', 'ALTER TABLE a RENAME COLUMN b TO c': 'warning',
    'ALTER TABLE a ADD COLUMN b uuid DEFAULT gen_random_uuid()': 'warning',
  };
  for (const [sql, level] of Object.entries(risky)) assert.deepEqual(levels(sql), [level], sql);
  for (const sql of ['CREATE TABLE a (id int PRIMARY KEY, b text NOT NULL)', 'ALTER TABLE a ADD COLUMN b int NOT NULL DEFAULT 0', 'ALTER TABLE a ADD COLUMN b text',
    'DELETE FROM a WHERE id = 1', "INSERT INTO a VALUES ('DROP TABLE a; DELETE FROM b')", 'ALTER TABLE a ADD CONSTRAINT c CHECK (x > 0) NOT VALID', '-- DROP TABLE a\nSELECT 1']) assert.deepEqual(levels(sql), [], sql);
  const r = (await call('check_migration', { sql: 'CREATE INDEX i ON mcp_kit.orders (status)' })).json;
  assert.equal(r.findings[0].table_rows, '20001');
});

test('check_migration requires a top-level WHERE on UPDATE and DELETE', () => {
  const levels = (sql) => reviewMigration(sql).findings.filter((f) => f.statement).map((f) => f.level);
  for (const sql of [
    'UPDATE t SET a = (SELECT 1 FROM x WHERE id = 1)',
    'UPDATE t SET a = (SELECT 1 FROM (SELECT id FROM x WHERE id = 1) sub)',
    'UPDATE t SET a = 1 FROM (SELECT id FROM x WHERE active = true) s',
    'DELETE FROM t USING (SELECT id FROM x WHERE id = 1) s',
    'DELETE FROM t USING (SELECT id FROM (SELECT id FROM x WHERE active = true) sub) s',
    'UPDATE "t(1)" SET a = (SELECT 1 FROM x WHERE id = 1)',
  ]) assert.deepEqual(levels(sql), ['danger'], sql);
  for (const sql of [
    'UPDATE t SET a = 1 WHERE id IN (SELECT id FROM x WHERE active = true)',
    'UPDATE t SET a = (SELECT 1 FROM x WHERE id = 1) WHERE t.id = 2',
    'UPDATE t SET a = 1 WHERE (id = 1)',
    'DELETE FROM t WHERE id IN (SELECT id FROM x WHERE active = true)',
    'DELETE FROM t WHERE EXISTS (SELECT 1 FROM x WHERE x.id = t.id)',
    'DELETE FROM t USING (SELECT id FROM x WHERE active = true) s WHERE t.id = s.id',
    'UPDATE "t(1)" SET a = 1 WHERE id = 1',
  ]) assert.deepEqual(levels(sql), [], sql);
});

test('check_migration: dropped schemas, hidden data loss, CASCADE and switched-off protection', async () => {
  const levels = (sql) => reviewMigration(sql).findings.filter((f) => f.statement).map((f) => f.level);
  const risky = {
    'DROP SCHEMA s': ['danger'], 'DROP DATABASE d': ['danger'],
    'ALTER TABLE a DROP b': ['danger'], 'ALTER TABLE a ADD COLUMN c int, DROP IF EXISTS b': ['danger'],
    'UPDATE a SET x = (SELECT y FROM b WHERE b.id = a.id)': ['danger'],
    'WITH gone AS (DELETE FROM a RETURNING *) SELECT count(*) FROM gone WHERE true': ['danger'],
    'WITH ids AS (SELECT id FROM b WHERE b.old) DELETE FROM a': ['danger'],
    'DROP TABLE a CASCADE': ['danger', 'danger'], 'TRUNCATE a CASCADE': ['danger', 'danger'], 'ALTER TABLE a DROP COLUMN b CASCADE': ['danger', 'danger'],
    'ALTER TABLE a DISABLE TRIGGER ALL': ['warning'], 'ALTER TABLE a DISABLE ROW LEVEL SECURITY': ['warning'],
  };
  for (const [sql, expected] of Object.entries(risky)) assert.deepEqual(levels(sql), expected, sql);
  for (const sql of ['CREATE SCHEMA s', "ALTER DATABASE d SET timezone = 'UTC'", 'ALTER TABLE a DROP CONSTRAINT c', 'ALTER TABLE a ALTER COLUMN b DROP DEFAULT', 'ALTER TABLE a ALTER b DROP NOT NULL',
    'UPDATE a SET x = (SELECT y FROM b WHERE b.id = a.id) WHERE a.id > 3', 'WITH ids AS (SELECT id FROM b) DELETE FROM a WHERE id IN (SELECT id FROM ids)', 'SELECT * FROM a FOR UPDATE',
    'CREATE TABLE b (id int REFERENCES a ON DELETE CASCADE)', 'ALTER TABLE b DROP CONSTRAINT f, ADD CONSTRAINT f FOREIGN KEY (x) REFERENCES a (id) ON DELETE CASCADE NOT VALID',
    'ALTER TABLE a ENABLE TRIGGER ALL', 'ALTER TABLE a ENABLE ROW LEVEL SECURITY']) assert.deepEqual(levels(sql), [], sql);
  const r = (await call('check_migration', { sql: 'drop schema public cascade' })).json;
  assert.equal(r.highest_risk, 'danger');
});

test('schema_snapshot compares two schemas', async () => {
  const other = (await call('schema_snapshot', { schema: 'mcp_kit2' })).json.objects;
  const r = (await call('schema_snapshot', { schema: 'mcp_kit', compare_with: other })).json;
  assert.deepEqual([r.same, r.only_here, r.only_there, r.different], [false, ['orders'], [], ['customers', 'empty_one']]);
  const self = (await call('schema_snapshot', { schema: 'mcp_kit' })).json.objects;
  assert.equal((await call('schema_snapshot', { schema: 'mcp_kit', compare_with: self })).json.same, true);
});

test('schema_snapshot sees policies, row security, triggers and enum values', async () => {
  await admin.query(`CREATE SCHEMA kit_snap; CREATE TABLE kit_snap.t (id int); CREATE TYPE kit_snap.mood AS ENUM ('ok');
    CREATE FUNCTION kit_snap.f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'; CREATE TRIGGER tr BEFORE INSERT ON kit_snap.t FOR EACH ROW EXECUTE FUNCTION kit_snap.f();`);
  const changes = ['CREATE POLICY p ON kit_snap.t USING (id > 0)', 'ALTER TABLE kit_snap.t ENABLE ROW LEVEL SECURITY', 'DROP TRIGGER tr ON kit_snap.t', "ALTER TYPE kit_snap.mood ADD VALUE 'sad'"];
  try {
    for (const change of changes) {
      const before = (await call('schema_snapshot', { schema: 'kit_snap' })).json.objects;
      await admin.query(change);
      const r = (await call('schema_snapshot', { schema: 'kit_snap', compare_with: before })).json;
      assert.equal(r.same, false, change);
      assert.deepEqual(r.different, [change.includes('TYPE') ? 'mood' : 't'], change);
    }
  } finally {
    await admin.query('DROP SCHEMA kit_snap CASCADE');
  }
});

test('agent_role_sql creates a role that PostgreSQL really limits', async () => {
  const { json } = await call('agent_role_sql', { role: 'kit_agent', tables: [{ schema: 'mcp_kit', table: 'customers', hide_columns: ['email'] }] });
  await admin.query(json.sql);
  await admin.query("ALTER ROLE kit_agent PASSWORD 'kit'");
  const url = new URL(DATABASE_URL);
  url.username = 'kit_agent'; url.password = 'kit';
  const agent = await connect({ DATABASE_URL: url.href });
  assert.ok(!(await agent('query', { sql: 'SELECT id, city FROM mcp_kit.customers LIMIT 1' })).isError);
  for (const sql of ['SELECT email FROM mcp_kit.customers', 'SELECT * FROM mcp_kit.customers', 'SELECT * FROM mcp_kit.orders', "SELECT query_to_xml('SELECT email FROM mcp_kit.customers', true, true, '')", 'SELECT c FROM mcp_kit.customers c']) {
    assert.match((await agent('query', { sql })).text, /permission denied/, sql);
  }
  assert.ok((await call('agent_role_sql', { role: 'x', tables: [{ schema: 'mcp_kit', table: 'customers', hide_columns: ['typo'] }] })).isError);
});

test('live_activity, and cancel_query only after approval', async () => {
  assert.ok((await call('live_activity')).json.connections.used >= 1);
  const victim = new pg.Client({ connectionString: DATABASE_URL });
  await victim.connect();
  const { rows: [{ pid }] } = await victim.query('SELECT pg_backend_pid() AS pid');
  let ended = false;
  const running = victim.query('SELECT pg_sleep(30)').catch((e) => { ended = true; return e; });
  const no = await connect({ ALLOW_WRITE: 'approve' }, () => ({ action: 'decline' }));
  assert.ok((await no('cancel_query', { pid, reason: 'test' })).isError);
  assert.equal(ended, false);
  const yes = await connect({ ALLOW_WRITE: 'approve' }, () => ({ action: 'accept', content: { approve: true } }));
  assert.equal((await yes('cancel_query', { pid, reason: 'test' })).json.cancelled, true);
  assert.match((await running).message, /cancel/);
  await victim.end();
});

test('knowledge file: glossary, saved queries and quality rules', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'k-')), 'k.json');
  await writeFile(file, JSON.stringify({
    glossary: [{ term: 'GMV', meaning: 'Total of paid orders' }],
    metrics: [{ name: 'gmv', sql: "SELECT sum(amount) AS gmv FROM mcp_kit.orders WHERE status = $1" }],
    rules: [{ name: 'orders have customers', sql: 'SELECT 1 FROM mcp_kit.orders o WHERE NOT EXISTS (SELECT 1 FROM mcp_kit.customers c WHERE c.id = o.customer_id);' }, { name: 'positive', sql: 'SELECT 1 FROM mcp_kit.orders WHERE amount <= 0' }],
  }));
  const k = await connect({ KNOWLEDGE_FILE: file });
  assert.equal((await k('business_knowledge', { search: 'gmv' })).json.metrics.length, 1);
  assert.ok(Number((await k('run_saved_query', { name: 'gmv', params: ['paid'] })).json.rows[0].gmv) > 0);
  assert.deepEqual((await k('run_quality_rules')).json.results.map((r) => [r.passed, r.bad_rows]), [[false, '1'], [true, '0']]);
});

test('quality rules respect MAX_QUERY_COST, and the other rules still run', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'k-')), 'k.json');
  await writeFile(file, JSON.stringify({
    rules: [
      { name: 'heavy', sql: 'SELECT 1 FROM generate_series(1, 1000000) a, generate_series(1, 1000000) b' },
      { name: 'positive', sql: 'SELECT 1 FROM mcp_kit.orders WHERE amount <= 0' },
    ],
  }));
  const k = await connect({ KNOWLEDGE_FILE: file, MAX_QUERY_COST: '5000' });
  const started = Date.now();
  const r = (await k('run_quality_rules')).json;
  assert.ok(Date.now() - started < 3000, 'the heavy rule must be refused without running');
  assert.deepEqual([r.passed, r.total], [1, 2]);
  assert.equal(r.results[0].passed, false);
  assert.match(r.results[0].error, /above the limit/);
  assert.deepEqual([r.results[1].passed, r.results[1].bad_rows], [true, '0']);
});

test('binary data is shown as its size', async () => {
  await admin.query("CREATE TABLE mcp_kit.files (id int, photo bytea, parts bytea[]); INSERT INTO mcp_kit.files VALUES (1, '\\x010203', ARRAY['\\x00'::bytea, NULL]), (2, NULL, NULL), (3, '\\x', '{}')");
  const expected = [{ id: 1, photo: '(3 bytes)', parts: ['(1 bytes)', null] }, { id: 2, photo: null, parts: null }, { id: 3, photo: '(0 bytes)', parts: [] }];
  const sql = 'SELECT * FROM mcp_kit.files ORDER BY id';
  assert.deepEqual((await call('query', { sql })).json.rows, expected);
  assert.deepEqual((await call('sample_rows', { schema: 'mcp_kit', table: 'files', order_by: 'id' })).json.rows, expected);
  assert.equal((await call('query', { sql, format: 'csv' })).text, 'id,photo,parts\n1,(3 bytes),"[""(1 bytes)"",null]"\n2,,\n3,(0 bytes),[]');
});

test('MAX_ROWS and csv', async () => {
  const c = await connect({ MAX_ROWS: '3' });
  const r = (await c('query', { sql: 'SELECT id FROM mcp_kit.orders WHERE id > $1 ORDER BY id', params: [10] })).json;
  assert.deepEqual([r.rows.map((x) => x.id), Boolean(r.truncated)], [[11, 12, 13], true]);
  assert.equal((await c('query', { sql: 'SHOW server_version' })).json.rows.length, 1);
  assert.ok((await c('query', { sql: 'SELECT 1; DROP TABLE mcp_kit.orders' })).isError);
  assert.equal((await call('query', { sql: `SELECT 1 AS a, 'x,"y"' AS b, '=1+1' AS c, -5 AS d, NULL AS e, -5.25::numeric AS f, -5::bigint AS g, -1.5::real AS h, -2.5::double precision AS i, -3::smallint AS j, '-cmd' AS k, -5.25::numeric AS dup, '-cmd' AS dup`, format: 'csv' })).text, `a,b,c,d,e,f,g,h,i,j,k,dup,dup\n1,"x,""y""",'=1+1,-5,,-5.25,-5,-1.5,-2.5,-3,'-cmd,'-cmd,'-cmd`);
  assert.match((await call('query', { sql: "SELECT '-5.25'::money AS amount, '-cmd' AS note", format: 'csv' })).text, /^amount,note\n"?-.*5[.,]25"?,'-cmd$/);
});

test('MAX_ROWS limits sample_rows, find_text and run_saved_query', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'k-max-')), 'k.json');
  await writeFile(file, JSON.stringify({
    queries: [
      { name: 'many_orders', sql: 'SELECT id FROM mcp_kit.orders WHERE id > $1 ORDER BY id;' },
      { name: 'exact_three', sql: 'SELECT id FROM mcp_kit.orders WHERE id <= 3 ORDER BY id' },
      { name: 'five_orders', sql: 'SELECT id FROM mcp_kit.orders WHERE id <= 5 ORDER BY id' },
    ],
  }));
  const note = 'Only the first 3 rows are shown.';
  const c = await connect({ MAX_ROWS: '3', KNOWLEDGE_FILE: file });

  // sample_rows: capped when more rows exist, no note when nothing is dropped
  const srCapped = (await c('sample_rows', { schema: 'mcp_kit', table: 'orders', limit: 50, order_by: 'id' })).json;
  assert.deepEqual([srCapped.rows.length, srCapped.rowCount, srCapped.truncated], [3, 3, note]);
  const srAsked = (await c('sample_rows', { schema: 'mcp_kit', table: 'orders', limit: 3, order_by: 'id' })).json;
  assert.deepEqual([srAsked.rows.length, srAsked.rowCount, srAsked.truncated], [3, 3, undefined]);
  const srExact = (await c('sample_rows', { schema: 'mcp_kit', table: 'orders', limit: 50, where: 'id <= 3', order_by: 'id' })).json;
  assert.deepEqual([srExact.rows.length, srExact.rowCount, srExact.truncated], [3, 3, undefined]);
  const srFew = (await c('sample_rows', { schema: 'mcp_kit', table: 'orders', limit: 50, where: 'id <= 2', order_by: 'id' })).json;
  assert.deepEqual([srFew.rows.length, srFew.rowCount, srFew.truncated], [2, 2, undefined]);

  // find_text: capped when more matches exist, no note for a single match
  const ftCapped = (await c('find_text', { schema: 'mcp_kit', table: 'customers', column: 'email', pattern: '%@example.com', limit: 50 })).json;
  assert.deepEqual([ftCapped.rows.length, ftCapped.rowCount, ftCapped.truncated], [3, 3, note]);
  const ftOne = (await c('find_text', { schema: 'mcp_kit', table: 'customers', column: 'email', pattern: 'user1@example.com', limit: 50 })).json;
  assert.deepEqual([ftOne.rows.length, ftOne.rowCount, ftOne.truncated], [1, 1, undefined]);

  // run_saved_query: capped even with a trailing semicolon, no note for exact MAX_ROWS
  const sqCapped = (await c('run_saved_query', { name: 'many_orders', params: [10] })).json;
  assert.deepEqual([sqCapped.rows.map((x) => x.id), sqCapped.rowCount, sqCapped.truncated], [[11, 12, 13], 3, note]);
  const sqExact = (await c('run_saved_query', { name: 'exact_three' })).json;
  assert.deepEqual([sqExact.rows.map((x) => x.id), sqExact.rowCount, sqExact.truncated], [[1, 2, 3], 3, undefined]);

  // Unset MAX_ROWS: unchanged behavior
  const openClient = await connect({ KNOWLEDGE_FILE: file });
  const srOpen = (await openClient('sample_rows', { schema: 'mcp_kit', table: 'orders', limit: 5, order_by: 'id' })).json;
  assert.deepEqual([srOpen.rows.length, srOpen.rowCount, srOpen.truncated], [5, 5, undefined]);
  const ftOpen = (await openClient('find_text', { schema: 'mcp_kit', table: 'customers', column: 'email', pattern: '%@example.com', limit: 5 })).json;
  assert.deepEqual([ftOpen.rows.length, ftOpen.rowCount, ftOpen.truncated], [5, 5, undefined]);
  const sqOpen = (await openClient('run_saved_query', { name: 'five_orders' })).json;
  assert.deepEqual([sqOpen.rows.length, sqOpen.rowCount, sqOpen.truncated], [5, 5, undefined]);
});

test('rate limit, expiry and stop file', async () => {
  const q = ['query', { sql: 'SELECT 1' }];
  const limited = await connect({ RATE_LIMIT_PER_MINUTE: '2' });
  assert.deepEqual([(await limited(...q)).isError, (await limited(...q)).isError, (await limited(...q)).isError], [undefined, undefined, true]);
  assert.match((await (await connect({ ACCESS_EXPIRES_AT: '2020-01-01T00:00:00Z' }))(...q)).text, /expired/);
  const file = join(await mkdtemp(join(tmpdir(), 's-')), 'stop');
  const c = await connect({ STOP_FILE: file });
  assert.ok(!(await c(...q)).isError);
  await writeFile(file, '');
  assert.match((await c(...q)).text, /stopped/);
  await rm(file);
  assert.ok(!(await c(...q)).isError);
});

test('SQL is split at the right places', () => {
  assert.deepEqual(split("SELECT ';'; -- a; b\nDO $x$ BEGIN; END $x$; /* ; */ SELECT \";\";"), ["SELECT ';'", 'DO $x$ BEGIN; END $x$', 'SELECT ";"']);
  assert.deepEqual(actions("ADD a numeric(9,2) DEFAULT 1, DROP b, ALTER c SET DEFAULT 'x,y'"), ['ADD a numeric(9,2) DEFAULT 1', 'DROP b', "ALTER c SET DEFAULT 'x,y'"]);
});

test('undo_script: running a migration and its undo leaves the schema as it was', async () => {
  await admin.query(`CREATE SCHEMA IF NOT EXISTS kit_undo; CREATE TABLE kit_undo.t (id int PRIMARY KEY, name varchar(20) DEFAULT 'none', age int NOT NULL, CONSTRAINT grown CHECK (age > 17));
    CREATE INDEX t_name ON kit_undo.t (name) WHERE age > 20; CREATE VIEW kit_undo.v AS SELECT id FROM kit_undo.t; INSERT INTO kit_undo.t VALUES (1, 'a', 30);`);
  const print = async () => (await call('schema_snapshot', { schema: 'kit_undo' })).json.objects;
  const before = await print();
  const migration = `BEGIN; ALTER TABLE kit_undo.t ADD COLUMN email text, ALTER name SET DEFAULT 'x', ALTER COLUMN age DROP NOT NULL, DROP CONSTRAINT grown, ALTER age TYPE bigint;
    DROP INDEX kit_undo.t_name; CREATE TABLE kit_undo.extra (id int); CREATE INDEX extra_id ON kit_undo.extra (id); ALTER TABLE kit_undo.t RENAME COLUMN name TO title; CREATE OR REPLACE VIEW kit_undo.v AS SELECT id + 1 AS id FROM kit_undo.t; ALTER TABLE kit_undo.t RENAME TO people; COMMIT;`;
  const answer = await call('undo_script', { sql: migration });
  assert.ok(!answer.isError, answer.text);
  const r = answer.json;
  assert.equal(r.complete, true, JSON.stringify(r));
  await admin.query(migration.replace('BEGIN;', '').replace('COMMIT;', ''));
  assert.notDeepEqual(await print(), before);
  for (const s of split(r.undo_sql)) await admin.query(s);
  assert.deepEqual(await print(), before);
  await admin.query('DROP SCHEMA kit_undo CASCADE');
});

test('undo_script says what cannot come back', async () => {
  const r = (await call('undo_script', { sql: 'ALTER TABLE mcp_kit.orders DROP COLUMN status; DELETE FROM mcp_kit.orders; ALTER TABLE mcp_kit.orders ADD CHECK (amount > 0); VACUUM mcp_kit.orders' })).json;
  assert.equal(r.complete, false);
  assert.equal(r.cannot_be_undone.length, 4);
  assert.match(r.cannot_be_undone[0].why, /backup/);
});

test('undo_script never removes something that was there before', async () => {
  const r = (await call('undo_script', { sql: 'CREATE TABLE IF NOT EXISTS mcp_kit.orders (id int); CREATE SCHEMA IF NOT EXISTS mcp_kit; ALTER TABLE mcp_kit.orders ADD COLUMN IF NOT EXISTS status text; CREATE EXTENSION IF NOT EXISTS plpgsql; CREATE TABLE mcp_kit.brand_new (a int); ALTER TABLE mcp_kit.brand_new ALTER a TYPE bigint' })).json;
  assert.equal(r.undo_sql, 'DROP TABLE mcp_kit.brand_new;');
  assert.equal(r.complete, true);
});

test('test_data_sql writes rows that the table accepts', async () => {
  await admin.query(`DROP SCHEMA IF EXISTS kit_seed CASCADE; CREATE SCHEMA kit_seed; CREATE TYPE kit_seed.mood AS ENUM ('good', 'it''s fine');
    CREATE TABLE kit_seed.people (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email varchar(40) NOT NULL UNIQUE, full_name text NOT NULL, code char(8) UNIQUE NOT NULL, born date, mood kit_seed.mood NOT NULL, tags text[] NOT NULL, extra jsonb NOT NULL, boss bigint REFERENCES kit_seed.people);
    CREATE TABLE kit_seed."Bills" (id int PRIMARY KEY, person bigint NOT NULL REFERENCES kit_seed.people, amount numeric(4,2) NOT NULL, paid boolean NOT NULL, "at" timestamptz NOT NULL, CONSTRAINT not_negative CHECK (amount >= 0));
    CREATE TABLE kit_seed.cards (person bigint PRIMARY KEY REFERENCES kit_seed.people, spot point NOT NULL);`);
  const make = async (table, rows) => (await call('test_data_sql', { schema: 'kit_seed', table, rows })).json;
  const count = async (sql) => Number((await admin.query(sql)).rows[0].n);
  for (const n of [500, 500]) await admin.query((await make('people', n)).sql);
  const bills = await make('Bills', 300);
  assert.deepEqual(bills.fill_these_first, ['kit_seed.people']);
  assert.match(bills.rules_to_check[0].rule, /amount/);
  await admin.query(bills.sql); await admin.query(bills.sql);
  assert.equal(await count('SELECT count(*) AS n FROM kit_seed.people'), 1000);
  assert.equal(await count('SELECT count(*) AS n FROM kit_seed."Bills"'), 600);
  assert.ok(await count('SELECT count(DISTINCT person) AS n FROM kit_seed."Bills"') > 100, 'parents vary');
  assert.equal(await count("SELECT count(*) AS n FROM kit_seed.people WHERE email NOT LIKE '%@example.com'"), 0);
  assert.deepEqual((await make('cards', 5)).you_have_to_fill.map((c) => c.column), ['spot']);
  await admin.query('DROP SCHEMA kit_seed CASCADE');
});

test('wasted_space finds the emptied table and leaves the full one alone', async () => {
  await admin.query(`DROP SCHEMA IF EXISTS kit_space CASCADE; CREATE SCHEMA kit_space;
    CREATE TABLE kit_space.full_one (id int PRIMARY KEY, note text, amount numeric, at timestamptz); INSERT INTO kit_space.full_one SELECT i, md5(i::text), i, now() FROM generate_series(1, 40000) i;
    CREATE TABLE kit_space.emptied (LIKE kit_space.full_one INCLUDING ALL); INSERT INTO kit_space.emptied SELECT * FROM kit_space.full_one; DELETE FROM kit_space.emptied WHERE id % 5 > 0;`);
  await admin.query('VACUUM ANALYZE kit_space.full_one'); await admin.query('VACUUM ANALYZE kit_space.emptied');
  const r = (await call('wasted_space', { min_size_mb: 0.2 })).json;
  const mine = (list) => list.filter((x) => x.schema === 'kit_space');
  assert.deepEqual(mine(r.tables).map((x) => x.table), ['emptied']);
  assert.deepEqual(mine(r.indexes).map((x) => x.index), ['emptied_pkey']);
  assert.ok(Math.abs(mine(r.tables)[0].percent - 80) < 8, JSON.stringify(r.tables));
  assert.match(mine(r.indexes)[0].rebuild, /CONCURRENTLY "kit_space"/);
  await admin.query('DROP SCHEMA kit_space CASCADE');
});

test('backup_check tells a healthy archive from a failing or missing one', async () => {
  const now = Date.parse('2027-01-10T12:00:00Z');
  const fine = { archive_mode: 'on', archive_command: true, archive_timeout: '300', fsync: 'on', full_page_writes: 'on', last_archived_time: '2027-01-10T11:50:00Z', failed_count: '0', slots: [], replicas: '1' };
  const problems = (change) => review({ ...fine, ...change }, now).problems;
  assert.deepEqual(problems({}), []);
  assert.deepEqual(problems({ last_failed_time: '2027-01-02T00:00:00Z', failed_count: '3' }), [], 'an old failure that was followed by a success');
  assert.match(problems({ last_failed_time: '2027-01-10T11:55:00Z', failed_count: '3' })[0], /fails: 3 times/);
  assert.match(problems({ archive_mode: 'off' })[0], /not archived/);
  assert.match(problems({ archive_command: false })[0], /piles up/);
  assert.match(problems({ last_archived_time: '2027-01-08T12:00:00Z' })[0], /48 hours/);
  assert.match(problems({ slots: [{ name: 'old', active: false, held: '9 GB' }] })[0], /old is not in use and holds back 9 GB/);
  const real = await call('backup_check');
  assert.ok(!real.isError, real.text);
  assert.match(real.json.not_visible_from_here, /pg_dump/);
});

test('undo_script takes back a renamed enum value, and explains why a new one stays', async () => {
  await admin.query(`DROP SCHEMA IF EXISTS kit_enum CASCADE; CREATE SCHEMA kit_enum; CREATE TYPE kit_enum.mood AS ENUM ('good', 'it''s fine')`);
  const labels = async () => (await admin.query('SELECT enum_range(NULL::kit_enum.mood)::text AS v')).rows[0].v;
  try {
    const before = await labels();
    const migration = "ALTER TYPE kit_enum.mood RENAME VALUE 'it''s fine' TO 'ok'";
    const r = (await call('undo_script', { sql: migration })).json;
    assert.equal(r.complete, true, JSON.stringify(r));
    await admin.query(migration);
    await admin.query(r.undo_sql);
    assert.equal(await labels(), before);
    const added = (await call('undo_script', { sql: "ALTER TYPE kit_enum.mood ADD VALUE IF NOT EXISTS 'bad' BEFORE 'good'" })).json;
    assert.equal(added.complete, false);
    assert.match(added.cannot_be_undone[0].why, /cannot remove.*new type.*column/i);
    // Dropping a type that the script created takes its new values along.
    const own = (await call('undo_script', { sql: "CREATE TYPE kit_enum.size AS ENUM ('s'); ALTER TYPE kit_enum.size ADD VALUE 'm'" })).json;
    assert.equal(own.complete, true, JSON.stringify(own));
    assert.equal(own.undo_sql, 'DROP TYPE kit_enum.size;');
  } finally {
    await admin.query('DROP SCHEMA kit_enum CASCADE');
  }
});

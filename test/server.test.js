import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
if (!DATABASE_URL) throw new Error('Set TEST_DATABASE_URL to a disposable PostgreSQL database.');

const KEY = 'test-key-not-secret';
const admin = new pg.Client({ connectionString: DATABASE_URL });
const servers = [];

async function startServer(port, env = {}) {
  const child = spawn(process.execPath, ['src/server.js'], {
    env: { ...process.env, ALLOW_WRITE: '', DATABASE_URL, MCP_API_KEY: KEY, PORT: String(port), ...env },
  });
  const s = { child, port, log: '' };
  child.stdout.on('data', (d) => { s.log += d; });
  child.stderr.on('data', (d) => { s.log += d; });
  servers.push(s);
  for (let i = 0; i < 300; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  s.client = new Client({ name: 'test', version: '1.0.0' });
  await s.client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { 'x-api-key': KEY } },
  }));
  s.call = (name, args = {}) => s.client.callTool({ name, arguments: args });
  return s;
}
const count = async () => (await admin.query('SELECT count(*)::int AS n FROM mcp_test.items')).rows[0].n;

let ro, rw;
before(async () => {
  await admin.connect();
  await admin.query(`DROP SCHEMA IF EXISTS mcp_test CASCADE; CREATE SCHEMA mcp_test;
    CREATE TABLE mcp_test.items (id serial PRIMARY KEY, name text);
    INSERT INTO mcp_test.items (name) VALUES ('a'), ('b');`);
  // Below 32768: Linux hands out higher ports to outgoing connections, so one of those can be taken.
  ro = await startServer(24101);
  rw = await startServer(24102, { ALLOW_WRITE: 'true' });
});
after(async () => {
  for (const s of servers) { await s.client?.close(); s.child.kill(); }
  await admin.query('DROP SCHEMA IF EXISTS mcp_test CASCADE');
  await admin.end();
});

test('requests without a valid key are rejected', async () => {
  for (const headers of [{}, { 'x-api-key': 'wrong' }]) {
    const r = await fetch('http://127.0.0.1:24101/mcp', { method: 'POST', headers });
    assert.equal(r.status, 401);
  }
});

test('API key in the query string is never logged', async () => {
  await fetch('http://127.0.0.1:24101/mcp?key=super-secret-value', { method: 'POST' });
  await new Promise((r) => setTimeout(r, 200));
  assert.match(ro.log, /POST \/mcp/);
  assert.doesNotMatch(ro.log, /super-secret-value/);
});

test('an error about a session never repeats what the visitor sent', async () => {
  const res = await fetch('http://127.0.0.1:24101/message?sessionId=%3Cscript%3Ealert(1)%3C/script%3E', { method: 'POST' });
  assert.equal(res.status, 400);
  assert.match(res.headers.get('content-type'), /^text\/plain/);
  assert.doesNotMatch(await res.text(), /script/);
});

test('write tools are only registered when ALLOW_WRITE=true', async () => {
  const names = async (s) => (await s.client.listTools()).tools.map((t) => t.name);
  const a = await names(ro), b = await names(rw);
  for (const t of ['execute', 'execute_tx', 'insert_row', 'update_rows', 'delete_rows', 'upsert_row', 'truncate', 'apply_migration']) {
    assert.ok(!a.includes(t), `${t} must be absent in read-only mode`);
    assert.ok(b.includes(t), `${t} must be present in read-write mode`);
  }
});

test('every tool says whether it only reads', async () => {
  const labels = async (s) => Object.fromEntries((await s.client.listTools()).tools.map((t) => [t.name, t.annotations?.readOnlyHint]));
  const a = await labels(ro), b = await labels(rw);
  assert.deepEqual(Object.keys(a).filter((t) => a[t] !== true), [], 'in read-only mode every tool is labelled as reading');
  for (const t of ['query', 'explain', 'sample_rows', 'row_count', 'execute', 'delete_rows', 'truncate', 'apply_migration']) {
    assert.notEqual(b[t], true, `${t} can change data when ALLOW_WRITE=true`);
  }
  assert.equal(b.list_tables, true);
});

test('read-only mode can read', async () => {
  const r = await ro.call('query', { sql: 'SELECT name FROM mcp_test.items ORDER BY id' });
  assert.ok(!r.isError, r.content[0].text);
  assert.match(r.content[0].text, /"a"/);
  assert.ok(!(await ro.call('describe_table', { schema: 'mcp_test', table: 'items' })).isError);
});

test('read-only mode blocks writes, including escape attempts', async () => {
  for (const sql of [
    "INSERT INTO mcp_test.items (name) VALUES ('x')",
    'DROP TABLE mcp_test.items',
    'COMMIT; DELETE FROM mcp_test.items',
    'WITH d AS (DELETE FROM mcp_test.items RETURNING *) SELECT * FROM d',
    "SELECT set_config('transaction_read_only', 'off', false)",
    "SELECT nextval('mcp_test.items_id_seq')",
  ]) {
    const r = await ro.call('query', { sql });
    assert.ok(r.isError, `should be blocked: ${sql}`);
    assert.equal(await count(), 2);
  }
  // Statements that end the transaction or change session defaults must not affect later calls.
  for (const sql of ['COMMIT', 'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE', 'SET TRANSACTION READ WRITE']) {
    await ro.call('query', { sql });
    assert.ok((await ro.call('query', { sql: 'DELETE FROM mcp_test.items' })).isError);
  }
  await ro.call('explain', { sql: 'DELETE FROM mcp_test.items', analyze: true });
  await ro.call('sample_rows', { schema: 'mcp_test', table: 'items', limit: 1, where: '1=1; DELETE FROM mcp_test.items' });
  assert.equal(await count(), 2);
});

test('read-write mode can write', async () => {
  const r = await rw.call('insert_row', { schema: 'mcp_test', table: 'items', values: { name: 'c' } });
  assert.ok(!r.isError, r.content[0].text);
  assert.equal(await count(), 3);
});

// PostgreSQL itself lets EXPLAIN ANALYZE create a table in a read-only transaction, so the rollback has to undo it.
test('explain with analyze leaves nothing behind in read-only mode', async () => {
  await ro.call('explain', { sql: 'CREATE TABLE mcp_test.left_behind AS SELECT 1 AS one', analyze: true });
  const r = await ro.call('query', { sql: "SELECT to_regclass('mcp_test.left_behind') IS NULL AS gone" });
  assert.match(r.content[0].text, /"gone":true/);
});

test('stdio mode serves the same read-only tools', async () => {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['src/server.js', '--stdio'],
    env: { ...process.env, DATABASE_URL, ALLOW_WRITE: '' },
    stderr: 'ignore',
  }));
  try {
    const stdioTools = (await client.listTools()).tools.map((t) => t.name).sort();
    const httpTools = (await ro.client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(stdioTools, httpTools);
    const read = await client.callTool({ name: 'query', arguments: { sql: 'SELECT 1 AS one' } });
    assert.ok(!read.isError, read.content[0].text);
    const write = await client.callTool({ name: 'query', arguments: { sql: 'DROP TABLE mcp_test.items' } });
    assert.ok(write.isError);
  } finally {
    await client.close();
  }
});

test('stdio mode writes only protocol messages to stdout and exits when stdin closes', async () => {
  const child = spawn(process.execPath, ['src/server.js', '--stdio'], {
    env: { ...process.env, DATABASE_URL, ALLOW_WRITE: '' },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  }) + '\n');
  for (let i = 0; i < 50 && !out.includes('\n'); i++) await new Promise((r) => setTimeout(r, 100));
  child.stdin.end();
  assert.equal(await exited, 0);
  const lines = out.trim().split('\n');
  for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
});

test('apply_migration refuses a version that is already recorded, before its SQL runs', async () => {
  await admin.query('CREATE TABLE mcp_test.versions (version text PRIMARY KEY, name text, statements text[])');
  const apply = () => rw.call('apply_migration', {
    version: '1', sql: "INSERT INTO mcp_test.items (name) VALUES ('once')",
    tracking_schema: 'mcp_test', tracking_table: 'versions',
  });
  const before = await count();
  assert.ok(!(await apply()).isError);
  const again = await apply();
  assert.ok(again.isError);
  assert.match(again.content[0].text, /already recorded/);
  assert.equal(await count(), before + 1);
  // Two at the same moment: only one may run.
  const both = await Promise.all([0, 1].map(() => rw.call('apply_migration', {
    version: '2', sql: "SELECT pg_sleep(0.3); INSERT INTO mcp_test.items (name) VALUES ('twice?')",
    tracking_schema: 'mcp_test', tracking_table: 'versions',
  })));
  assert.equal(both.filter((r) => r.isError).length, 1);
  assert.equal(await count(), before + 2);
});

test('apply_migration refuses transaction commands, and a failed migration leaves nothing', async () => {
  const before = await count();
  const apply = (sql) => rw.call('apply_migration', { version: 'tx', sql, record: false });
  const insert = "INSERT INTO mcp_test.items (name) VALUES ('leak')";
  for (const sql of [
    `${insert}; COMMIT; SELECT 1/0`, `${insert}; END; SELECT 1/0`, `${insert};/* a /* b */ */commit`,
    `SELECT E'\\'';${insert}; COMMIT; --'`, `BEGIN; ${insert}; COMMIT;`, `${insert}; ROLLBACK`,
    `${insert}; SAVEPOINT s`, `${insert}; PREPARE TRANSACTION 'x'`, `${insert}; DO $$ BEGIN COMMIT; END $$; SELECT 1/0`,
  ]) {
    const r = await apply(sql);
    assert.ok(r.isError, `should be refused: ${sql}`);
    assert.match(r.content[0].text, /transaction/i, sql);
    assert.equal(await count(), before, sql);
  }
  // The words themselves are fine where they are not commands, and so are many statements.
  const ok = await apply(`CREATE TABLE mcp_test.made (note text); INSERT INTO mcp_test.made VALUES ('commit; rollback');
    CREATE FUNCTION mcp_test.one() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$;
    CREATE FUNCTION mcp_test.two() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 2; END`);
  assert.ok(!ok.isError, ok.content[0].text);
});

test('describe_table returns accurate composite FKs, handles duplicate constraint names, and shows keys to SELECT-only roles', async () => {
  await admin.query(`
    DROP TABLE IF EXISTS mcp_test.fk_child_b, mcp_test.fk_child_a, mcp_test.fk_target_b, mcp_test.fk_target_a, mcp_test.fk_comp_child, mcp_test.fk_comp_parent CASCADE;
    DROP ROLE IF EXISTS mcp_test_reader;

    CREATE TABLE mcp_test.fk_comp_parent (
      tenant_id int NOT NULL,
      id int NOT NULL,
      PRIMARY KEY (tenant_id, id)
    );
    CREATE TABLE mcp_test.fk_comp_child (
      id serial PRIMARY KEY,
      tenant_id int NOT NULL,
      parent_id int NOT NULL,
      CONSTRAINT comp_fk FOREIGN KEY (tenant_id, parent_id)
        REFERENCES mcp_test.fk_comp_parent (tenant_id, id)
        ON UPDATE CASCADE ON DELETE RESTRICT
    );

    CREATE TABLE mcp_test.fk_target_a (a_id int PRIMARY KEY);
    CREATE TABLE mcp_test.fk_target_b (b_id int PRIMARY KEY);
    CREATE TABLE mcp_test.fk_child_a (
      id int PRIMARY KEY,
      ref_a int,
      CONSTRAINT same_fk FOREIGN KEY (ref_a) REFERENCES mcp_test.fk_target_a (a_id)
    );
    CREATE TABLE mcp_test.fk_child_b (
      id int PRIMARY KEY,
      ref_b int,
      CONSTRAINT same_fk FOREIGN KEY (ref_b) REFERENCES mcp_test.fk_target_b (b_id)
    );

    CREATE ROLE mcp_test_reader LOGIN PASSWORD 'reader-pass';
    GRANT USAGE ON SCHEMA mcp_test TO mcp_test_reader;
    GRANT SELECT ON mcp_test.fk_comp_parent, mcp_test.fk_comp_child,
      mcp_test.fk_target_a, mcp_test.fk_target_b,
      mcp_test.fk_child_a, mcp_test.fk_child_b TO mcp_test_reader;
  `);

  const readerUrl = new URL(DATABASE_URL);
  readerUrl.username = 'mcp_test_reader';
  readerUrl.password = 'reader-pass';
  const readerServer = await startServer(24103, { DATABASE_URL: readerUrl.toString() });

  const parse = (r) => {
    assert.ok(!r.isError, r.content[0].text);
    return JSON.parse(r.content[0].text);
  };

  try {
    // 1. Composite FK must pair columns position-by-position (2 rows, not 4).
    const compOwner = parse(await ro.call('describe_table', { schema: 'mcp_test', table: 'fk_comp_child' }));
    assert.deepEqual(compOwner.primary_key, ['id']);
    assert.deepEqual(compOwner.foreign_keys, [
      {
        constraint_name: 'comp_fk',
        column_name: 'tenant_id',
        foreign_schema: 'mcp_test',
        foreign_table: 'fk_comp_parent',
        foreign_column: 'tenant_id',
        update_rule: 'CASCADE',
        delete_rule: 'RESTRICT',
      },
      {
        constraint_name: 'comp_fk',
        column_name: 'parent_id',
        foreign_schema: 'mcp_test',
        foreign_table: 'fk_comp_parent',
        foreign_column: 'id',
        update_rule: 'CASCADE',
        delete_rule: 'RESTRICT',
      },
    ]);

    // 2. Duplicate constraint names on different tables must not mix keys.
    const childAOwner = parse(await ro.call('describe_table', { schema: 'mcp_test', table: 'fk_child_a' }));
    const childBOwner = parse(await ro.call('describe_table', { schema: 'mcp_test', table: 'fk_child_b' }));
    assert.deepEqual(childAOwner.foreign_keys, [{
      constraint_name: 'same_fk',
      column_name: 'ref_a',
      foreign_schema: 'mcp_test',
      foreign_table: 'fk_target_a',
      foreign_column: 'a_id',
      update_rule: 'NO ACTION',
      delete_rule: 'NO ACTION',
    }]);
    assert.deepEqual(childBOwner.foreign_keys, [{
      constraint_name: 'same_fk',
      column_name: 'ref_b',
      foreign_schema: 'mcp_test',
      foreign_table: 'fk_target_b',
      foreign_column: 'b_id',
      update_rule: 'NO ACTION',
      delete_rule: 'NO ACTION',
    }]);

    // 3. SELECT-only role sees the same primary key and foreign keys as the owner.
    const compReader = parse(await readerServer.call('describe_table', { schema: 'mcp_test', table: 'fk_comp_child' }));
    assert.deepEqual(compReader.primary_key, compOwner.primary_key);
    assert.deepEqual(compReader.foreign_keys, compOwner.foreign_keys);

    const parentReader = parse(await readerServer.call('describe_table', { schema: 'mcp_test', table: 'fk_comp_parent' }));
    assert.deepEqual(parentReader.primary_key, ['tenant_id', 'id']);
  } finally {
    await readerServer.client?.close();
    readerServer.child.kill();
    await admin.query(`
      REVOKE ALL ON ALL TABLES IN SCHEMA mcp_test FROM mcp_test_reader;
      REVOKE USAGE ON SCHEMA mcp_test FROM mcp_test_reader;
      DROP ROLE IF EXISTS mcp_test_reader;
      DROP TABLE IF EXISTS mcp_test.fk_child_b, mcp_test.fk_child_a, mcp_test.fk_target_b, mcp_test.fk_target_a, mcp_test.fk_comp_child, mcp_test.fk_comp_parent CASCADE;
    `);
  }
});

test('list_sequences returns last_value, or null when unused or unreadable', async () => {
  await admin.query(`
    DROP SEQUENCE IF EXISTS mcp_test.unused_seq;
    DROP ROLE IF EXISTS mcp_test_seq_reader;
    CREATE SEQUENCE mcp_test.unused_seq START 10 INCREMENT 2;
    CREATE ROLE mcp_test_seq_reader LOGIN PASSWORD 'seq-pass';
    GRANT USAGE ON SCHEMA mcp_test TO mcp_test_seq_reader;
  `);

  const readerUrl = new URL(DATABASE_URL);
  readerUrl.username = 'mcp_test_seq_reader';
  readerUrl.password = 'seq-pass';
  const readerServer = await startServer(24104, { DATABASE_URL: readerUrl.toString() });

  const parse = (r) => {
    assert.ok(!r.isError, r.content[0].text);
    return JSON.parse(r.content[0].text).sequences;
  };

  try {
    const seqs = parse(await ro.call('list_sequences', { schema: 'mcp_test' }));
    const used = seqs.find((s) => s.name === 'items_id_seq');
    const unused = seqs.find((s) => s.name === 'unused_seq');
    assert.ok(used, 'expected items_id_seq');
    assert.ok(unused, 'expected unused_seq');
    for (const key of ['schema', 'name', 'data_type', 'start_value', 'minimum_value', 'maximum_value', 'increment', 'last_value']) {
      assert.ok(Object.hasOwn(used, key), `missing field ${key}`);
    }
    assert.equal(Number(used.last_value) >= 2, true, `expected used last_value >= 2, got ${used.last_value}`);
    assert.equal(unused.start_value, '10');
    assert.equal(unused.increment, '2');
    assert.equal(unused.last_value, null);

    // Role without USAGE/SELECT on the sequence gets last_value: null.
    const readerSeqs = parse(await readerServer.call('list_sequences', { schema: 'mcp_test' }));
    const readerUsed = readerSeqs.find((s) => s.name === 'items_id_seq');
    assert.ok(readerUsed, 'expected items_id_seq visible in schema');
    assert.equal(readerUsed.last_value, null);
  } finally {
    await readerServer.client?.close();
    readerServer.child.kill();
    await admin.query(`
      REVOKE USAGE ON SCHEMA mcp_test FROM mcp_test_seq_reader;
      DROP ROLE IF EXISTS mcp_test_seq_reader;
      DROP SEQUENCE IF EXISTS mcp_test.unused_seq;
    `);
  }
});

test('list_extensions includes available_version alongside existing fields', async () => {
  const r = await ro.call('list_extensions', {});
  assert.ok(!r.isError, r.content[0].text);
  const { extensions } = JSON.parse(r.content[0].text);
  assert.ok(extensions.length > 0, 'expected at least plpgsql');

  const expected = (await admin.query(`
    SELECT e.extname AS name,
           e.extversion AS version,
           n.nspname AS schema,
           ae.default_version AS available_version
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    LEFT JOIN pg_available_extensions ae ON ae.name = e.extname
    ORDER BY e.extname;
  `)).rows;

  assert.deepEqual(extensions, expected);
  const plpgsql = extensions.find((e) => e.name === 'plpgsql');
  assert.ok(plpgsql, 'expected plpgsql');
  assert.deepEqual(Object.keys(plpgsql).sort(), ['available_version', 'name', 'schema', 'version']);
  assert.ok(typeof plpgsql.available_version === 'string' && plpgsql.available_version.length > 0);
});

test('list_triggers works with no filter, by schema, and by table', async () => {
  await admin.query(`
    DROP SCHEMA IF EXISTS mcp_test_other CASCADE;
    CREATE SCHEMA mcp_test_other;
    CREATE TABLE mcp_test.other_items (id serial PRIMARY KEY);
    CREATE TABLE mcp_test_other.ext_items (id serial PRIMARY KEY);
    CREATE FUNCTION mcp_test.noop_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
    CREATE TRIGGER trig_items BEFORE INSERT ON mcp_test.items FOR EACH ROW EXECUTE FUNCTION mcp_test.noop_trigger();
    CREATE TRIGGER trig_other BEFORE INSERT ON mcp_test.other_items FOR EACH ROW EXECUTE FUNCTION mcp_test.noop_trigger();
    CREATE TRIGGER trig_ext BEFORE INSERT ON mcp_test_other.ext_items FOR EACH ROW EXECUTE FUNCTION mcp_test.noop_trigger();
  `);
  try {
    const parse = (r) => {
      assert.ok(!r.isError, r.content[0].text);
      return JSON.parse(r.content[0].text).triggers;
    };

    const all = parse(await ro.call('list_triggers', {}));
    for (const name of ['trig_items', 'trig_other', 'trig_ext']) {
      assert.ok(all.some((t) => t.name === name), `expected ${name} with no filter`);
    }

    const bySchema = parse(await ro.call('list_triggers', { schema: 'mcp_test' }));
    assert.deepEqual(
      bySchema.map((t) => `${t.schema}.${t.table}.${t.name}`),
      ['mcp_test.items.trig_items', 'mcp_test.other_items.trig_other'],
    );

    const byTable = parse(await ro.call('list_triggers', { schema: 'mcp_test', table: 'items' }));
    assert.deepEqual(
      byTable.map((t) => `${t.schema}.${t.table}.${t.name}`),
      ['mcp_test.items.trig_items'],
    );
  } finally {
    await admin.query('DROP SCHEMA IF EXISTS mcp_test_other CASCADE');
  }
});

test('the migration tools quote every name they are given', async () => {
  const args = { tracking_schema: 'mcp_test', tracking_table: 'odd"name' };
  await admin.query('CREATE TABLE mcp_test."odd""name" (version text PRIMARY KEY, name text)');
  const ok = async (tool, a) => {
    const r = await rw.call(tool, a);
    assert.ok(!r.isError, r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  await ok('apply_migration', { ...args, version: '7', name: 'quoted', sql: 'SELECT 1' });
  const listed = await ok('list_migrations', { schema: 'mcp_test', table: 'odd"name', name_column: 'name' });
  assert.equal(listed.probed[0].count, 1);
  assert.equal((await ok('pending_migrations', { ...args, expected: [{ version: '7' }] })).pending_count, 0);
  assert.equal((await ok('migration_diff', args)).count, 1);
  // A column name that tries to read another table stays one (unknown) column name.
  const sneaky = 'version" AS version FROM pg_catalog.pg_roles --';
  for (const [tool, a] of [
    ['list_migrations', { schema: 'mcp_test', table: 'odd"name', version_column: sneaky }],
    ['list_migrations', { schema: 'mcp_test', table: 'odd"name', name_column: sneaky }],
    ['pending_migrations', { ...args, expected: [], version_column: sneaky }],
    ['migration_diff', { ...args, version_column: sneaky }],
  ]) {
    const r = await rw.call(tool, a);
    assert.ok(r.isError, tool);
    assert.match(r.content[0].text, /does not exist/, tool);
  }
});

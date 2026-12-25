import { z } from 'zod';
import { guarded, ok, rows } from './common.js';

// Splits SQL into statements. Semicolons inside texts, names, comments and
// function bodies do not count.
export function split(sql) {
  const out = [];
  let from = 0;
  const token = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\$(\w*)\$[\s\S]*?\$\1\$|;/g;
  for (const m of sql.matchAll(token)) if (m[0] === ';') { out.push(sql.slice(from, m.index)); from = m.index + 1; }
  out.push(sql.slice(from));
  return out.map((s) => s.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '').trim()).filter(Boolean);
}
// Splits "ADD a numeric(9,2), DROP b" at the commas outside brackets.
export function actions(text) {
  const out = ['']; let depth = 0;
  for (const m of text.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|[\s\S]/g)) {
    if (m[0] === '(') depth++; if (m[0] === ')') depth--;
    if (m[0] === ',' && !depth) out.push(''); else out[out.length - 1] += m[0];
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

const N = '((?:"(?:[^"]|"")+"|[\\w$]+)(?:\\.(?:"(?:[^"]|"")+"|[\\w$]+))?)'; // a name, with or without its schema
const re = (text) => new RegExp(`^${text.replace(/\bNAME\b/g, () => N).replaceAll(' ', '\\s+')}`, 'i');
const one = async (sql, params) => (await rows(sql, params))[0];
// "IF NOT EXISTS" does nothing for something that is there already, and the undo must not remove it.
const ALREADY = (name) => ({ undo: '', note: `${name} already exists, so there is nothing to undo.` });
const exists = async (sql, name) => (await one(sql, [name])).yes;
const EXISTS = {
  SCHEMA: 'SELECT to_regnamespace($1) IS NOT NULL AS yes', TYPE: 'SELECT to_regtype($1) IS NOT NULL AS yes', SEQUENCE: 'SELECT to_regclass($1) IS NOT NULL AS yes',
  EXTENSION: 'SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = (parse_ident($1))[1]) AS yes',
};
const LOST = (what) => ({ cannot: `${what} The data is gone once this has run: only a backup brings it back.` });

const column = (table, name) => one(`SELECT format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required, pg_get_expr(d.adbin, d.adrelid) AS default
  FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = to_regclass($1) AND a.attname = (parse_ident($2))[1] AND NOT a.attisdropped`, [table, name]);
const sibling = (full, name) => (full.includes('.') && !name.includes('.') ? `${full.match(/^("(?:[^"]|"")+"|[^.]+)\./)[1]}.${name}` : name);
const last = (full) => full.match(/("(?:[^"]|"")+"|[\w$]+)$/)[1];

async function undoAction(table, action) {
  let m;
  if ((m = action.match(re('ADD CONSTRAINT NAME')))) return { undo: `ALTER TABLE ${table} DROP CONSTRAINT ${m[1]};` };
  if (/^ADD\s+(PRIMARY|UNIQUE|FOREIGN|CHECK|EXCLUDE)\b/i.test(action)) return { cannot: 'PostgreSQL picks the name of this constraint. Give it a name with ADD CONSTRAINT, and it can be undone.' };
  if ((m = action.match(re('ADD (?:COLUMN )?(?:IF NOT EXISTS )?NAME')))) {
    if (await column(table, m[1])) return ALREADY(m[1]);
    return { undo: `ALTER TABLE ${table} DROP COLUMN ${m[1]};`, note: 'Values written to this column in the meantime are lost.' };
  }
  if ((m = action.match(re('DROP CONSTRAINT (?:IF EXISTS )?NAME')))) {
    const old = await one('SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = to_regclass($1) AND conname = (parse_ident($2))[1]', [table, m[1]]);
    return old ? { undo: `ALTER TABLE ${table} ADD CONSTRAINT ${m[1]} ${old.def};` } : { cannot: `The constraint ${m[1]} was not found in this database.` };
  }
  if ((m = action.match(re('DROP (?:COLUMN )?(?:IF EXISTS )?NAME')))) return LOST(`Drops the column ${m[1]}.`);
  if ((m = action.match(re('RENAME TO NAME')))) return { undo: `ALTER TABLE ${sibling(table, m[1])} RENAME TO ${last(table)};` };
  if ((m = action.match(re('RENAME CONSTRAINT NAME TO NAME')))) return { undo: `ALTER TABLE ${table} RENAME CONSTRAINT ${m[2]} TO ${m[1]};` };
  if ((m = action.match(re('RENAME (?:COLUMN )?NAME TO NAME')))) return { undo: `ALTER TABLE ${table} RENAME COLUMN ${m[2]} TO ${m[1]};` };
  if ((m = action.match(re('ALTER (?:COLUMN )?NAME (SET NOT NULL|DROP NOT NULL|SET DEFAULT|DROP DEFAULT|(?:SET DATA )?TYPE)\\b')))) {
    const old = await column(table, m[1]);
    if (!old) return { cannot: `The column ${m[1]} was not found in this database, so its old settings are unknown.` };
    const alter = `ALTER TABLE ${table} ALTER COLUMN ${m[1]}`;
    if (/NULL$/i.test(m[2])) return { undo: `${alter} ${old.required ? 'SET' : 'DROP'} NOT NULL;` };
    if (/DEFAULT$/i.test(m[2])) return { undo: old.default ? `${alter} SET DEFAULT ${old.default};` : `${alter} DROP DEFAULT;` };
    return { undo: `${alter} TYPE ${old.type} USING ${m[1]}::${old.type};`, note: 'Changing a type back rewrites the table, and fails if a new value does not fit the old type.' };
  }
  return { cannot: 'This kind of change is not known here. Write the way back by hand.' };
}

async function undoStatement(s, created) {
  let m;
  if (/^(BEGIN|COMMIT|START\s+TRANSACTION|SET|RESET|SHOW|SELECT|COMMENT|ANALYZE|EXPLAIN)\b/i.test(s)) return { undo: '' };
  if ((m = s.match(re('ALTER TABLE (?:IF EXISTS )?(?:ONLY )?NAME ([\\s\\S]+)')))) {
    // Dropping a table that this script created takes its changes along.
    if (created.has(m[1])) return { undo: '' };
    const parts = [];
    for (const a of actions(m[2])) parts.push({ change: a, ...await undoAction(m[1], a) });
    return { parts };
  }
  if ((m = s.match(re('CREATE (?:UNLOGGED )?TABLE (?:IF NOT EXISTS )?NAME')))) {
    if (await one('SELECT 1 FROM pg_class WHERE oid = to_regclass($1)', [m[1]])) return ALREADY(m[1]);
    created.add(m[1]);
    return { undo: `DROP TABLE ${m[1]};`, note: 'Rows added to it in the meantime are lost.' };
  }
  if ((m = s.match(re('CREATE (?:UNIQUE )?INDEX (CONCURRENTLY )?(?:IF NOT EXISTS )?NAME ON (?:ONLY )?NAME')))) return await exists('SELECT to_regclass($1) IS NOT NULL AS yes', sibling(m[3], m[2])) ? ALREADY(m[2]) : { undo: `DROP INDEX ${m[1] ? 'CONCURRENTLY ' : ''}${sibling(m[3], m[2])};` };
  if ((m = s.match(re('CREATE (OR REPLACE )?VIEW NAME')))) {
    const old = await one("SELECT pg_get_viewdef(c.oid) AS def FROM pg_class c WHERE c.oid = to_regclass($1) AND c.relkind = 'v'", [m[2]]);
    return { undo: old ? `CREATE OR REPLACE VIEW ${m[2]} AS\n${old.def}` : `DROP VIEW ${m[2]};`, note: old ? 'If the new view has more columns, drop it before you put the old one back.' : undefined };
  }
  if ((m = s.match(re('DROP VIEW (?:IF EXISTS )?NAME\\s*(?:RESTRICT)?$')))) {
    const old = await one("SELECT pg_get_viewdef(c.oid) AS def FROM pg_class c WHERE c.oid = to_regclass($1) AND c.relkind = 'v'", [m[1]]);
    return old ? { undo: `CREATE VIEW ${m[1]} AS\n${old.def}`, note: 'Permissions on the view have to be granted again.' } : { cannot: `The view ${m[1]} was not found in this database.` };
  }
  if ((m = s.match(re('DROP INDEX (?:CONCURRENTLY )?(?:IF EXISTS )?NAME\\s*(?:RESTRICT)?$')))) {
    const old = await one('SELECT pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indexrelid = to_regclass($1)', [m[1]]);
    return old ? { undo: `${old.def.replace(/\bINDEX\b/, 'INDEX CONCURRENTLY')};`, note: 'Building it again can take long. CONCURRENTLY cannot run inside a transaction.' } : { cannot: `The index ${m[1]} was not found in this database.` };
  }
  if ((m = s.match(re('CREATE (SCHEMA|SEQUENCE|TYPE|EXTENSION) (?:IF NOT EXISTS )?NAME')))) {
    if (await exists(EXISTS[m[1].toUpperCase()], m[2])) return ALREADY(m[2]);
    if (m[1].toUpperCase() === 'TYPE') created.add(m[2]);
    return { undo: `DROP ${m[1].toUpperCase()} ${m[2]};` };
  }
  if ((m = s.match(re('ALTER TYPE NAME ADD VALUE\\b')))) {
    if (created.has(m[1])) return { undo: '' };
    return { cannot: `PostgreSQL cannot remove a value from an enum. Instead, make a new type without it, change the column to that type with ALTER TABLE ... ALTER COLUMN ... TYPE, and drop ${m[1]}. Rows that hold the new value have to be changed first.` };
  }
  if ((m = s.match(re("ALTER TYPE NAME RENAME VALUE ('(?:[^']|'')*') TO ('(?:[^']|'')*')")))) return { undo: `ALTER TYPE ${m[1]} RENAME VALUE ${m[3]} TO ${m[2]};` };
  if ((m = s.match(re('ALTER INDEX (?:IF EXISTS )?NAME RENAME TO NAME')))) return { undo: `ALTER INDEX ${sibling(m[1], m[2])} RENAME TO ${last(m[1])};` };
  if ((m = s.match(/^GRANT\s+([\s\S]+?)\s+TO\s+([\s\S]+?)(?:\s+WITH\s+GRANT\s+OPTION)?$/i))) return { undo: `REVOKE ${m[1]} FROM ${m[2]};`, note: 'Only right if the permission was not there before.' };
  if (/^(DROP\s+TABLE|TRUNCATE|DELETE|UPDATE|DROP\s+SCHEMA)\b/i.test(s)) return LOST('Removes or overwrites rows.');
  return { cannot: 'This kind of statement is not known here. Write the way back by hand.' };
}

export function register(mcp) {
  mcp.tool(
    'undo_script',
    'Write the SQL that takes a migration back, from the definitions in this database. Call it BEFORE the migration runs: afterwards the old definitions are gone. Nothing is executed. '
    + 'Returns undo_sql with the steps in reverse order, complete=false with the reasons if a step cannot be undone, and notes. It brings back structure, not deleted rows: those need a backup. '
    + 'It reads the SQL with patterns, so try both scripts on a copy first. Use check_migration to see the risks of the migration itself.',
    { sql: z.string().max(200_000).describe('The migration that is about to run.') },
    guarded('undo_script', async ({ sql }) => {
      const steps = [];
      const created = new Set();
      for (const s of split(sql)) {
        const { parts, ...single } = await undoStatement(s, created);
        for (const part of parts ?? [{ change: s, ...single }]) steps.push({ ...part, change: part.change.slice(0, 200) });
      }
      const cannot = steps.filter((s) => s.cannot).map(({ change, cannot: why }) => ({ change, why }));
      const undo = steps.filter((s) => s.undo).reverse();
      return ok({
        complete: !cannot.length,
        undo_sql: undo.map((s) => s.undo).join('\n'),
        cannot_be_undone: cannot.length ? cannot : undefined,
        notes: [...new Set(steps.map((s) => s.note).filter(Boolean))],
        advice: 'Try both scripts on a copy first. This reads the SQL with patterns, so check the result.',
      });
    }),
  );
}

import { z } from 'zod';
import { pool, readOnlyQuery } from '../db.js';
import { checkCost } from '../safety/cost.js';
import { describeError, err, guarded, ident, ok, rows, trimSql } from './common.js';

// Strings and comments become blanks of the same length, so a position
// found in the blanked SQL is the same position in the original. Strings and
// quoted names keep their quotes: SELECT '2' * price must not turn into
// SELECT * price.
const emptied = (m) => `'${' '.repeat(m.length - 2)}'`;
const blank = (sql) => sql
  .replace(/--[^\n]*/g, (m) => ' '.repeat(m.length))
  .replace(/\/\*[\s\S]*?\*\//g, (m) => ' '.repeat(m.length))
  .replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, emptied)
  .replace(/'(?:[^']|'')*'/g, emptied)
  .replace(/"(?:[^"]|"")*"/g, (m) => `"${' '.repeat(m.length - 2)}"`);

// Index of the closing quote of the string starting at start, or -1.
// In an E'...' string a backslash escapes the next character.
function closingQuoteIndex(sql, start, backslashEscapes) {
  for (let i = start + 1; i < sql.length; i++) {
    if (backslashEscapes && sql[i] === '\\') i++;
    else if (sql[i] === "'") {
      if (sql[i + 1] !== "'") return i;
      i++;
    }
  }
  return -1;
}

// LIKE with no % or _ only matches the exact text. The pattern sits inside
// quotes, so find LIKE in the blanked SQL (where quoted or commented-out
// ones are gone) and read the pattern back from the original.
function hasLikeWithoutWildcard(sql, blanked) {
  for (const { index } of blanked.matchAll(/\b(?:not\s+)?i?like\b/gi)) {
    const opening = sql.slice(index).match(/^(?:not\s+)?i?like\s*\(?\s*(e)?'/i);
    if (!opening) continue; // the pattern is a column, parameter or expression
    const start = index + opening[0].length - 1;
    const end = closingQuoteIndex(sql, start, Boolean(opening[1]));
    // Do not guess when the pattern is built up (|| or a following string,
    // possibly after a cast, closing bracket or comment) or uses ESCAPE.
    const tail = sql.slice(end + 1).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
    if (end < 0 || /^(?:\s*(?:\)|::[\w]+(?:\s+\w+)?))*\s*(?:\|\||'|escape\b)/i.test(tail)) continue;
    // E'...' hex, octal and unicode escapes can decode to a wildcard.
    if (opening[1] && /\\(?:x[0-9a-f]|u[0-9a-f]|U[0-9a-f]|[0-7])/i.test(sql.slice(start + 1, end))) continue;
    let pattern = sql.slice(start + 1, end).replace(/''/g, "'");
    if (opening[1]) pattern = pattern.replace(/\\(.)/gs, '$1'); // E'...' unescapes once
    // Removing backslash pairs (\%, \_, \\) leaves only real wildcards.
    if (!/[%_]/.test(pattern.replace(/\\./gs, ''))) return true;
  }
  return false;
}

// Dividing one whole number by another drops the fraction in PostgreSQL,
// so count(*) / count(*) can turn a percentage into 0. Only flag count(...),
// which always returns a whole number, divided directly by a whole-number
// literal or another count(...). A decimal point or a cast on either side
// may keep the fraction, so those are left alone, as are columns of unknown
// type and counts multiplied by something that may already be decimal.
function dividesByWholeNumber(tail) {
  const division = tail.match(/^\s*\/\s*-?\s*/);
  if (!division) return false;
  let rest = tail.slice(division[0].length);
  const count = rest.match(/^(?:pg_catalog\.)?count\s*\(/i);
  if (count) {
    const end = closeAt(rest, count[0].length - 1);
    if (end < 0) return false;
    rest = rest.slice(end + 1);
  } else {
    const literal = rest.match(/^\d[\d_]*/);
    if (!literal) return false;
    rest = rest.slice(literal[0].length);
    if (/^(?:\.|e[+-]?\d|\w)/i.test(rest)) return false; // 3.0, 3e0 and 0x3::numeric are not plain whole numbers here
  }
  return !/^\s*::/.test(rest); // a cast may keep the fraction; do not guess
}

function hasWholeNumberDivision(s) {
  for (const m of s.matchAll(/\bcount\s*\(/gi)) {
    const before = s.slice(0, m.index);
    if (/[*/%]\s*$/.test(before)) continue; // may already be decimal: 100.0 * count(*) / 3
    const schema = before.match(/([\w"]+)\.\s*$/);
    if (schema && schema[1].toLowerCase() !== 'pg_catalog') continue; // not the built-in count
    let end = closeAt(s, m.index + m[0].length - 1);
    if (end < 0) continue;
    const filterOrOver = s.slice(end + 1).match(/^\s*(?:filter|over)\s*\(/i);
    if (filterOrOver) {
      const extraEnd = closeAt(s, end + filterOrOver[0].length);
      if (extraEnd > end) end = extraEnd;
    }
    if (dividesByWholeNumber(s.slice(end + 1))) return true;
  }
  return false;
}

// Things that are legal SQL but often a mistake.
export function lint(sql) {
  const s = blank(sql);
  const notes = [];
  if (/\bselect\s+\*/i.test(s)) notes.push('SELECT * returns every column. Name the ones you need.');
  if (/=\s*null\b/i.test(s) || /<>\s*null\b/i.test(s)) notes.push('Comparing with = NULL is never true. Use IS NULL.');
  if (hasLikeWithoutWildcard(sql, s)) notes.push('This LIKE pattern has no % or _ wildcard, so it matches one exact value only.');
  if (hasWholeNumberDivision(s)) notes.push('Dividing whole numbers drops the fraction, so a percentage can become 0. Cast one side to numeric, as in count(*)::numeric, if you want the fraction.');
  if (/\bnot\s+in\s*\(\s*select\b/i.test(s)) notes.push('NOT IN (SELECT ...) returns nothing if the subquery contains a NULL. Use NOT EXISTS.');
  if (/\blimit\b/i.test(s) && !/\border\s+by\b/i.test(s)) notes.push('LIMIT without ORDER BY returns arbitrary rows.');
  if (/\bbetween\b[^;]*\b(date|timestamp)/i.test(s)) notes.push('BETWEEN includes both ends. For timestamps, >= start AND < end is safer.');
  if ((s.match(/\bjoin\b/gi) || []).length >= 2 && /\b(sum|count|avg)\s*\((?!\s*distinct)/i.test(s)) {
    notes.push('Totals over several joins can count a row more than once. Check the row count before and after each join, or aggregate first.');
  }
  return notes;
}

export function* walk(plan) {
  yield plan;
  for (const child of plan.Plans || []) yield* walk(child);
}

async function planOf(sql, params) {
  const r = await rows(`EXPLAIN (FORMAT JSON) ${sql}`, params);
  return r[0]['QUERY PLAN'][0].Plan;
}

// Equality columns first, then one range column: the order a B-tree can use.
function indexColumns(filter, columns) {
  const eq = new Set();
  const range = new Set();
  for (const m of filter.matchAll(/\(?"?(\w+)"?\)?(?:::[\w ]+?)? (=|<=|>=|<|>) /g)) {
    if (columns.has(m[1])) (m[2] === '=' ? eq : range).add(m[1]);
  }
  const first = [...range].find((c) => !eq.has(c));
  return [...eq, ...(first ? [first] : [])].slice(0, 4);
}

// Index of the ')' that closes the '(' at position open, or -1. Quoted text is skipped.
function closeAt(s, open) {
  let depth = 0;
  let quote = false;
  for (let i = open; i < s.length; i++) {
    const ch = s[i];
    if (quote) { if (ch === "'") quote = false; } else if (ch === "'") quote = true;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

// Splits a filter at its top-level OR. Each alternative needs its own index,
// because a single (a, b) index cannot serve "a = 1 OR b = 2" for the b half.
function disjuncts(filter) {
  let s = filter.trim();
  while (s.startsWith('(') && closeAt(s, 0) === s.length - 1) s = s.slice(1, -1).trim();
  const parts = [];
  let depth = 0;
  let quote = false;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) { if (ch === "'") quote = false; } else if (ch === "'") quote = true;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && s.startsWith(' OR ', i)) { parts.push(s.slice(start, i)); start = i + 4; i += 3; }
  }
  parts.push(s.slice(start));
  return parts;
}

// Below this many rows PostgreSQL reads the table in one step and would not use an index. Same cutoff as explain in src/mirror/insight.js.
const SMALL_TABLE_ROWS = 5000;

export async function indexIdeas(sql, params) {
  const plan = await planOf(sql, params);
  const suggestions = [];
  const skipped = [];
  for (const node of walk(plan)) {
    if (node['Node Type'] !== 'Seq Scan' || !node.Filter) continue;
    const [table] = await rows(`SELECT n.nspname AS schema, c.reltuples::bigint AS rows, array_agg(a.attname::text) AS columns
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0
      WHERE c.relname = $1 AND pg_table_is_visible(c.oid) OR c.oid = to_regclass($2)
      GROUP BY 1, 2 LIMIT 1`, [node['Relation Name'], sql.match(new RegExp(`"?\\w+"?\\."?${node['Relation Name']}"?`, 'i'))?.[0] ?? '']);
    if (!table) continue;
    const name = `${table.schema}.${node['Relation Name']}`;
    // reltuples is -1 when the table has never been analyzed; its size is unknown, so it still gets a suggestion.
    const estimated = Number(table.rows);
    if (estimated >= 0 && estimated < SMALL_TABLE_ROWS) {
      if (!skipped.some((s) => s.table === name)) skipped.push({ table: name, estimated_rows: estimated });
      continue;
    }
    const seen = new Set();
    for (const part of disjuncts(node.Filter)) {
      const columns = indexColumns(part, new Set(table.columns));
      if (!columns.length) continue;
      const statement = `CREATE INDEX CONCURRENTLY ON ${ident(table.schema)}.${ident(node['Relation Name'])} (${columns.map(ident).join(', ')})`;
      if (seen.has(statement)) continue;
      seen.add(statement);
      suggestions.push({
        table: name, table_rows: table.rows, expected_matches: node['Plan Rows'], filter: node.Filter,
        statement,
      });
    }
  }
  const [hypo] = await rows(`SELECT quote_ident(n.nspname) AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE extname = 'hypopg'`);
  if (hypo) {
    for (const s of suggestions) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN READ ONLY');
        await client.query(`SELECT * FROM ${hypo.schema}.hypopg_create_index($1)`, [s.statement.replace(' CONCURRENTLY', '')]);
        const r = await client.query({ text: `EXPLAIN (FORMAT JSON) ${sql}`, values: params || [], queryMode: 'extended' });
        const after = r.rows[0]['QUERY PLAN'][0].Plan['Total Cost'];
        s.tested = { cost_before: plan['Total Cost'], cost_with_index: after, useful: after < plan['Total Cost'] * 0.9 };
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release(true); // hypothetical indexes live as long as the connection
      }
    }
  }
  return { plan, suggestions, skipped, hypo };
}

export function register(mcp) {
  mcp.tool(
    'check_sql',
    'Check one statement WITHOUT running it: is it valid, what would it cost, how many rows are expected, which tables are read in full, and does it contain common mistakes. Use it before a query you are unsure about. '
    + 'A statement with an error returns valid=false with the reason, not a failed call. Use explain for the full plan, query to get the rows, and check_migration for SQL that changes tables.',
    {
      sql: z.string().describe('One SQL statement. It may contain $1, $2 and so on.'),
      params: z.array(z.any()).optional().describe('Values for $1, $2 and so on, in that order.'),
    },
    async ({ sql, params }) => {
      try {
        const r = await readOnlyQuery(`EXPLAIN (FORMAT JSON) ${sql}`, params);
        const plan = r.rows[0]['QUERY PLAN'][0].Plan;
        return ok({
          valid: true, estimated_cost: plan['Total Cost'], estimated_rows: plan['Plan Rows'],
          full_scans: [...walk(plan)].filter((n) => n['Node Type'] === 'Seq Scan').map((n) => n['Relation Name']),
          notes: lint(sql),
        });
      } catch (e) {
        return ok({ valid: false, error: await describeError(e), notes: lint(sql) });
      }
    },
  );

  mcp.tool(
    'compare_queries',
    'Run two SELECT statements and report whether they return the same rows, ignoring order. Use it to verify a rewritten query, or to reconcile two tables. To compare only their speed, use explain on each. '
    + 'Returns same, the number of rows of each, how many rows only one of them has, and some examples of those. Both need the same number of columns with matching types, or it returns an error. '
    + 'Both run in full, so add a WHERE on large tables.',
    {
      sql_a: z.string().describe('The first SELECT, such as the original query.'),
      sql_b: z.string().describe('The second SELECT, such as the rewritten query.'),
      examples: z.number().int().min(0).max(50).optional().default(5).describe('How many differing rows to show from each side.'),
    },
    guarded('compare_queries', async ({ sql_a, sql_b, examples }) => {
      const a = trimSql(sql_a);
      const b = trimSql(sql_b);
      await checkCost(a);
      await checkCost(b);
      const both = `WITH a AS (${a}\n), b AS (${b}\n), only_a AS (TABLE a EXCEPT ALL TABLE b), only_b AS (TABLE b EXCEPT ALL TABLE a)`;
      const [count] = await rows(`${both} SELECT (SELECT count(*) FROM a) AS rows_a, (SELECT count(*) FROM b) AS rows_b,
        (SELECT count(*) FROM only_a) AS only_in_a, (SELECT count(*) FROM only_b) AS only_in_b`);
      const same = count.only_in_a === '0' && count.only_in_b === '0';
      if (same) return ok({ same, ...count });
      return ok({
        same, ...count,
        examples_only_in_a: await rows(`${both} SELECT * FROM only_a LIMIT ${examples}`),
        examples_only_in_b: await rows(`${both} SELECT * FROM only_b LIMIT ${examples}`),
      });
    }),
  );

  mcp.tool(
    'suggest_indexes',
    'Suggest indexes for one slow query. The query is planned, not run, and no index is created. Use explain to see the plan itself, and database_doctor to find missing indexes without a query. '
    + 'Returns the current cost and, for each table that is read in full with a filter, the CREATE INDEX statement. An empty list means that no such table was found. '
    + 'Tables with fewer than 5,000 rows get no suggestion, and the note says why. '
    + 'With the hypopg extension each idea is also tested, with the cost before and after. Without it the ideas are untested, and a note says so.',
    { sql: z.string().describe('One complete statement, usually a SELECT, with real values instead of $1. The values can change the plan.') },
    guarded('suggest_indexes', async ({ sql }) => {
      const { plan, suggestions, skipped, hypo } = await indexIdeas(sql);
      const notes = [];
      if (!hypo) notes.push('Suggestions come from the filters in the plan and were not tested. Install hypopg to test them without building an index.');
      if (skipped.length) {
        notes.push(`No index suggested for ${skipped.map((s) => s.table).join(', ')}: the table has fewer than 5,000 rows, so PostgreSQL reads it in one step and would not use an index.`);
      }
      return ok({
        current_cost: plan['Total Cost'], suggestions, skipped,
        note: notes.join(' ') || undefined,
      });
    }),
  );
}

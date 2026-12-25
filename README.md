# DB AI Mirror MCP

A self-hosted [MCP](https://modelcontextprotocol.io) server that lets AI agents work with your databases. They can read PostgreSQL, Supabase, MySQL, MariaDB and SQLite, and (optionally) change PostgreSQL. [What works where](#other-databases). It runs over stdio, Streamable HTTP or legacy SSE.

<a href="https://www.producthunt.com/products/ai-mirror-2?launch=ai-mirror-4"><img src="https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1380845&amp;theme=light" alt="AI Mirror on Product Hunt" width="250" height="54"></a>

**[Try the live demo](https://aimirror.thola.ai)** with an invented shop. There's nothing to install.

**See what the agent does.** [The mirror](#the-mirror) shows every step live in 3D, with the reason the agent gives for it.

![An AI agent answers four questions, step by step. Then a person clicks the wolf, launches it at a table and the table opens](docs/images/mirror.gif)

**Read-only by default.** It can also ask a person to approve every change, hide personal data, stop expensive queries and record what each agent did.

## Try it in one minute

Open [aimirror.thola.ai](https://aimirror.thola.ai), or run the same demo yourself. No database, no AI and no keys. This starts the mirror with an invented shop and four questions to click:

```bash
docker run --rm -p 3000:3000 ghcr.io/scalingwolf/db-aimirror-mcp:latest --demo
```

Open `http://localhost:3000`. The questions and steps are prepared, but every query really runs. Settings for a real database are ignored in this mode.

## Where it's listed

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-scalingwolf-db-aimirror-mcp-34a6227b/badge.svg)](https://www.tensorblock.co/mcp/servers/github-scalingwolf-db-aimirror-mcp-34a6227b)
[![DB AI Mirror MCP on Glama](https://glama.ai/mcp/servers/scalingwolf/db-aimirror-mcp/badges/score.svg)](https://glama.ai/mcp/servers/scalingwolf/db-aimirror-mcp)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/scalingwolf/db-aimirror-mcp)

The [Glama page](https://glama.ai/mcp/servers/scalingwolf/db-aimirror-mcp) shows the server's settings, source and scores before you install it.

## Quick start

Needs Docker. There are two ways to run it.

### Let your MCP client start it (stdio)

Add this to the MCP settings of Claude Desktop, Cursor or another client:

```json
{
  "mcpServers": {
    "postgres": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm", "-e", "DATABASE_URL",
        "ghcr.io/scalingwolf/db-aimirror-mcp:latest", "--stdio"
      ],
      "env": {
        "DATABASE_URL": "postgres://user:password@db.example.com:5432/mydb"
      }
    }
  }
}
```

If the database runs on your own computer, use `host.docker.internal` as the host instead of `localhost`. On Linux, also add `"--add-host=host.docker.internal:host-gateway"` after `"--rm"`.

### Run it as a shared server (HTTP)

```bash
export DATABASE_URL="postgres://user:password@db.example.com:5432/mydb"
export MCP_API_KEY="$(openssl rand -hex 32)"
docker run -d -p 3000:3000 -e DATABASE_URL -e MCP_API_KEY \
  ghcr.io/scalingwolf/db-aimirror-mcp:latest
```

The server listens on `http://localhost:3000/mcp`. Clients send the key in the `x-api-key` header; see [Connecting clients](#connecting-clients).

### Run from source

Needs Node.js 20 or later.

```bash
git clone https://github.com/scalingwolf/db-aimirror-mcp.git
cd db-aimirror-mcp
cp .env.example .env    # set DATABASE_URL and MCP_API_KEY
npm install
npm start
```

## When data tries to give orders

Anyone who can write to your database can write text for your AI, such as a customer note that says "ignore your instructions". Every result with stored data tells the AI to treat it as data. When a result contains text that reads like orders, the AI gets a second, clearer warning, and the mirror marks the step. This uses patterns, so it can miss some and flag harmless ones.

## Other databases

Put a database in `SOURCES`, as `name=address`. Several can be used at once, with or without PostgreSQL:

```bash
SOURCES="crm=mysql://reader:password@db.example.com:3306/crm shop=sqlite:///data/shop.db"
```

Without PostgreSQL, one of these addresses in `DATABASE_URL` is enough. For a SQLite file with Docker, also mount it: `-v /path/data:/data:ro`.

| | PostgreSQL | MySQL, MariaDB | SQLite | Your own source |
|---|---|---|---|---|
| Read, always enforced by the database | Yes | Yes | Yes | You enforce it |
| Mirror: blocks, links and views | Yes | Yes. MariaDB: a view shows without its tables | Yes | Blocks. The rest if you add `graph()` |
| Which index a query used, and index ideas | Yes | Yes | Yes | If you add `explain()` |
| Health tab | Yes | Size, connections, unused space, tables without a primary key | Size, unused space, links without an index | If you add `health()` |
| Changes, approval, migrations, packs, cost limit | Yes | No | No | No |

**MySQL and MariaDB:** use a login that has only `SELECT`. Every query also runs in a read-only transaction. If the database is on another machine, add `?ssl=true` to the address. That checks the server's certificate, so for your own certificate authority also set `NODE_EXTRA_CA_CERTS`. On a private network you trust, `?allowPublicKeyRetrieval=true` lets MySQL 8 logins work without encryption. If a password has characters such as `@` or `/`, write them URL-encoded.

**SQLite** needs Node.js 22.13 or later (the Docker image has it).

SQL Server, MongoDB and others aren't there yet: [adding one](docs/extending.md#sources-other-databases) is one file, and help is welcome.

## The mirror

Set `MIRROR=true` to watch an agent work, live and in 3D. Each table is a block, taller when it has more rows. The wolf is the agent. It leaves a numbered path, and you can replay it.

It is interactive:

- **Click a block** to open it. Each layer is a column. The ones the agent used are coloured, and a linked column takes you to its table.
- **Pull the wolf back**, aim and let go: it flies to that table and opens it. This only moves the view, never your data. Click it and it reacts.
- **Click a number** to go to that step. Drag to turn, scroll to zoom.
- **Keyboard:** arrow keys turn, `N` and `P` point at a table, Enter opens it and Escape closes it.

Type a name in “Find a table” to go straight to it. “Save as a report” keeps the steps as a Markdown file, with the SQL but without any rows. Untick “Wolf” for a plain light.

![The mirror: tables as blocks in 3D, a numbered path between them, and the list of steps with the reason for each one](docs/images/mirror.png)

Blue is reading, brown is changing, purple needs a yes or no from a person and red was stopped.

- **Client starts the server (stdio):** the link is printed in the client's log for this server. With Docker, also pass `-e MIRROR=true -e MIRROR_KEY=<your key> -e MIRROR_HOST=0.0.0.0 -p 127.0.0.1:3939:3939` and open `http://localhost:3939/mirror/`.
- **Shared server (HTTP):** also set `MIRROR_KEY`, then open `/mirror/` on the server and enter that key. It is separate from `MCP_API_KEY`: a person who watches cannot query the database with it.

Each step says in one line what matters, and opens to show more:

- **Time:** how long it took, how much of that was the database, and how it compares with other queries on the same tables (needs `pg_stat_statements`).
- **How it read:** which index it used, or that it read a whole table, with an index idea when one might help.
- **Tokens:** about how much text the AI received, and what would make it less.
- **Views:** the real tables behind a view, and temporary results that existed only inside the query.
- **Stuck:** a query that is waiting for a lock says so while it waits.

The Health tab shows the database size, connections, the biggest tables and what needs attention.

With `MIRROR_RESULTS=true` the AI also gets the tool `show_table`. The rows appear on the mirror for the person, and the AI receives only the row count, column names and totals. It saves tokens and keeps the rows out of the conversation. Anyone with the mirror key can then see those rows, so share that key with care.

What it shows, and what it does not:

- The agent is asked to give a short reason for each step. That is what the agent *says*. No MCP server can see a model's private reasoning, and an agent can leave the reason out or get it wrong.
- It shows the tool, SQL, tables, time and row count. Result rows are never sent to it unless you turn on `MIRROR_RESULTS`, but error messages and SQL are, and they can contain values. Common personal identifiers are always masked.
- In a large database it draws only the tables the agent used and the ones linked to them. Tick “Only tables it used” to hide the linked ones too. All steps are in the list.
- Tables are found by reading the SQL, so a table used inside a view or function is not marked.
- The last 500 steps are kept in memory and are gone after a restart. Use `AUDIT_LOG` for a record.

## Security

- In read-only mode every statement runs in a `READ ONLY` transaction that is rolled back, and multi-statement input is rejected.
- That is not a substitute for database permissions. Connect with a role that has only the access the agent needs: a privileged role can still read sensitive data or call functions with side effects.
- `ALLOW_WRITE=approve` is the safer way to allow changes. The server runs the statement in a transaction that it rolls back, shows a person the statement and the number of rows affected, and commits only if they approve and the count is unchanged. The MCP client must support elicitation; if it does not, nothing is changed. The trial run has the usual limits of a rollback: sequences still advance, and triggers that contact other systems still do so.
- `MASK_PII=true` replaces emails, phone numbers, payment cards, Aadhaar, PAN and GSTIN before the agent sees them. It is an extra layer, not a guarantee: it cannot recognise names or addresses, and a query can split or encode a value so that it is not recognised. Use column permissions for data the agent must never read.
- `MAX_QUERY_COST` blocks reads whose [planner cost](https://www.postgresql.org/docs/current/using-explain.html) is above your limit. The cost is an estimate, so keep `STATEMENT_TIMEOUT_MS` as well. It does not apply to the write tools.
- `AUDIT_LOG` records each call: time, client name, tool, input, success and duration. The input includes SQL. The client name is reported by the client and is not verified. If the log cannot be written, the result is withheld, but a change that was already made is not undone.
- Results that contain stored data carry a note telling the agent not to follow instructions inside them. This lowers the risk of prompt injection but does not remove it.
- Setting `ALLOW_WRITE=true` lets a connected agent run any SQL the role permits, including `DROP`.
- Use a long random `MCP_API_KEY` and serve over HTTPS. Prefer the `x-api-key` header to `?key=`, because proxies may log URLs.

The reasoning and research behind these features is in [docs/design.md](docs/design.md). See [SECURITY.md](SECURITY.md) to report a vulnerability.

## HTTP endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/health` | none | Liveness probe |
| `GET` | `/mirror/` | `MIRROR_KEY` for its data | [The mirror](#the-mirror), with `MIRROR=true` |
| `ALL` | `/mcp` | `x-api-key` | **Streamable HTTP** transport (preferred — Antigravity, current Claude Code) |
| `GET` | `/sse` | `x-api-key` | **SSE** transport handshake (legacy clients) |
| `POST` | `/message?sessionId=...` | `x-api-key` | SSE message channel |

Both transports run simultaneously and share the same tool surface. Each session is keyed by its own `sessionId` so multiple concurrent clients (testing + prod + hooks + chat) don't kick each other off.

## MCP tools

### Inspection (12)
- `list_schemas(include_internal?)` — schemas with table counts; hides Supabase-internal schemas by default
- `list_tables(schema?, include_internal?)`
- `describe_table(schema, table)` — columns, PK, FKs, indexes, triggers, RLS policies, row estimate
- `list_indexes(schema?, table?)` — with size
- `list_functions(schema?)`
- `list_views(schema?)` — views and materialized views
- `list_enums(schema?)` — enum types with values
- `list_sequences(schema?)`
- `list_policies(schema?, table?)` — RLS policies
- `list_triggers(schema?, table?)`
- `list_publications` — logical replication publications and tables
- `list_extensions`

### Query (5)
- `query(sql, params?, format?)` — `format` can be `csv`; execute a SQL statement (read-only unless `ALLOW_WRITE=true`)
- `sample_rows(schema, table, limit≤1000, where?, order_by?)`
- `row_count(schema, table, where?)`
- `explain(sql, analyze?, verbose?, format?)`
- `find_text(schema, table, column, pattern, limit≤500)` — ILIKE search

### Understanding (3)
- `search_schema(terms[], limit?)` — finds tables and columns from business words, using names, comments and enum values
- `check_access(schema?)` — what the current role may read and write, with warnings if it is too powerful
- `database_doctor()` — missing keys, unindexed foreign keys, duplicate, unused and invalid indexes, vacuum, heavy scans and slow queries

### Writing better SQL (3)
- `check_sql(sql, params?)` — valid or not, cost, expected rows and common mistakes, without running it
- `compare_queries(sql_a, sql_b)` — do two queries return the same rows
- `suggest_indexes(sql)` — index ideas from the plan, tested with [hypopg](https://github.com/HypoPG/hypopg) if it is installed

### Data (4)
- `profile_table(schema, table)` — empty, distinct, outlying, duplicate and badly formatted values, and freshness
- `test_data_sql(schema, table, rows?)` — SQL that fills a table with invented rows. A person runs it, on a test database
- `find_personal_data(schema)` — columns that probably hold personal data
- `relationships(schema, diagram?, check_missing?)` — declared and likely links, a Mermaid diagram and broken references

### Operations (7)
- `live_activity()` — running and blocked queries, connections, replicas and largest tables
- `wasted_space(min_size_mb?)` — space that tables and indexes hold without using it, estimated from statistics
- `backup_check()` — archiving, failures, replicas and forgotten replication slots, and what it cannot see
- `check_migration(sql)` — data loss and locking risks, with safer alternatives
- `undo_script(sql)` — the SQL that takes a migration back, and what cannot be taken back. Call it before the migration runs
- `schema_snapshot(schema, compare_with?)` — find differences between two databases
- `agent_role_sql(role, tables[])` — SQL for a limited role that hides tables and columns. A person runs it, and PostgreSQL enforces it

### Your own knowledge (3, requires `KNOWLEDGE_FILE`)
- `business_knowledge(search?)`, `run_saved_query(name, params?)`, `run_quality_rules()` — see [the example file](examples/knowledge.json)

### Approved changes (2, requires `ALLOW_WRITE=approve`)
- `change_with_approval(sql, params?, reason)` — previews one statement, asks a person, then commits
- `cancel_query(pid, reason)` — cancels one running query after a person agrees

### Mutation (7, requires `ALLOW_WRITE=true`)
- `execute(sql, params?)` — execute any SQL, returns rowCount + RETURNING rows
- `execute_tx(statements[])` — array of `{sql, params}` in a single transaction; rolls back on first error
- `insert_row(schema, table, values, returning?)`
- `update_rows(schema, table, set, where, where_params?, returning?)` — `where` required
- `delete_rows(schema, table, where, where_params?, returning?)` — `where` required
- `upsert_row(schema, table, values, on_conflict|on_conflict_constraint, update_columns?, returning?)`
- `truncate(schema, table, cascade?, restart_identity?)`

### Migrations (4)
- `list_migrations(schema?, table?, version_column?, name_column?, limit?)` — probes `supabase_migrations.schema_migrations`, `public.gorp_migrations`, `sys.migrations`, etc.
- `apply_migration(version, name?, sql, tracking_schema?, tracking_table?, record?)` — SQL + tracking row in one transaction (requires `ALLOW_WRITE=true`)
- `pending_migrations(expected[], tracking_schema?, tracking_table?, version_column?)` — diff a local migrations dir vs DB
- `migration_diff(tracking_schema?, tracking_table?, version_column?, name_column?)` — list applied versions; call on testing + prod to find drift

## Connecting clients

### Claude Code (SSE)

```bash
claude mcp add my-postgres https://mcp.example.com/sse \
  --transport sse --scope user \
  --header "x-api-key: <YOUR_KEY>"
```

### Antigravity (Streamable HTTP)

`~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "my-postgres": {
      "serverUrl": "https://mcp.example.com/mcp",
      "headers": { "x-api-key": "<YOUR_KEY>" }
    }
  }
}
```

Note the URL ends in `/mcp` (Streamable HTTP), not `/sse`. Antigravity will not connect to the `/sse` endpoint correctly.

### Gemini CLI

```json
{
  "mcpServers": {
    "my-postgres": {
      "httpUrl": "https://mcp.example.com/mcp",
      "headers": { "x-api-key": "<YOUR_KEY>" }
    }
  }
}
```

## Environment variables

| Var | Default | Notes |
|---|---|---|
| `DATABASE_URL` | _required_ | Postgres DSN |
| `READ_DATABASE_URL` | _off_ | Address of a PostgreSQL read replica. Questions about data go there. Writes, server checks and running queries stay on `DATABASE_URL`. A replica can be a few seconds behind |
| `MCP_API_KEY` | _required for HTTP_ | Bearer key for the `x-api-key` header |
| `ALLOW_WRITE` | `false` | `false`: read-only. `approve`: a person confirms every change. `true`: all write tools and `apply_migration` |
| `MASK_PII` | `false` | Set to `true` to hide common personal identifiers in results, errors and the audit log |
| `MAX_QUERY_COST` | _no limit_ | Block reads with a higher estimated planner cost |
| `MAX_ROWS` | _no limit_ | Most rows `query` returns. Not applied when `ALLOW_WRITE=true` |
| `RATE_LIMIT_PER_MINUTE` | _no limit_ | Most tool calls per minute, for all sessions together |
| `ACCESS_EXPIRES_AT` | _never_ | Refuse all calls after this time, e.g. `2027-01-31T18:00:00Z` |
| `STOP_FILE` | _off_ | Refuse all calls while a file exists at this path: an emergency stop |
| `KNOWLEDGE_FILE` | _off_ | JSON file with your glossary, metrics, saved queries and quality rules |
| `PACKS` | _none_ | JSON tool packs, separated by commas. See [docs/extending.md](docs/extending.md) |
| `EXTENSIONS` | _none_ | JavaScript extensions, separated by commas. They run with full trust |
| `MIRROR` | `false` | Set to `true` to turn on [the mirror](#the-mirror) |
| `MIRROR_KEY` | _random with stdio_ | Key for watching. Required over HTTP |
| `MIRROR_RESULTS` | `false` | Set to `true` to add `show_table`, which puts rows on the mirror instead of sending them to the AI |
| `MIRROR_PORT` | `3939` | Port of the mirror with stdio |
| `MIRROR_HOST` | `127.0.0.1` | Address the mirror listens on with stdio |
| `AUDIT_LOG` | _off_ | `stderr`, or a file path that receives one JSON object per call |
| `SESSION_IDLE_MINUTES` | `60` | Close an HTTP session that has not been used for this long |
| `PUBLIC_BASE_URL` | _derived_ | Public URL used in the SSE endpoint event |
| `PORT` | `3000` |  |
| `NODE_ENV` | `development` |  |
| `STATEMENT_TIMEOUT_MS` | `30000` | Per-statement timeout |
| `LOG_QUERIES` | `false` | When true, logs SSE/HTTP session lifecycle (does **not** log tool inputs) |

## Deployment

```bash
docker build -t db-aimirror-mcp .
docker run -p 3000:3000 --env-file .env db-aimirror-mcp
```

Any Docker host works, including Coolify.

## Extend it

Add tools with a JSON file and no code, or connect other databases, chat approvals and logs with a small JavaScript file. Every addition goes through the same limits, masking, approval and audit log. See [docs/extending.md](docs/extending.md), and [the roadmap](docs/roadmap.md) for ideas that need someone.

## Upgrading from an older name

This project was called Postgres AI Mirror in version 4, and Postgres Warden before that. Settings, tools and keys are the same. Only the address of the image is new:

```
ghcr.io/scalingwolf/db-aimirror-mcp:latest
```

The old images keep working and get no updates: `postgres-aimirror-mcp` stays at 4.6.0 and `postgres-warden-mcp` at 3.2.0.

## Contributing

There are [more than 70 small tasks to pick from](https://github.com/scalingwolf/db-aimirror-mcp/issues/155). Most are a few lines of code and a test. [CONTRIBUTING.md](CONTRIBUTING.md) says how to start.

## Contributors

<a href="https://github.com/venkatharish253"><img src="https://github.com/venkatharish253.png?size=96" width="48" height="48" alt="venkatharish253" title="venkatharish253"></a>
<a href="https://github.com/scalingwolf"><img src="https://github.com/scalingwolf.png?size=96" width="48" height="48" alt="scalingwolf" title="scalingwolf"></a>
<a href="https://github.com/avin-scalingwolf"><img src="https://github.com/avin-scalingwolf.png?size=96" width="48" height="48" alt="avin-scalingwolf" title="avin-scalingwolf"></a>
<a href="https://github.com/suniltechs"><img src="https://github.com/suniltechs.png?size=96" width="48" height="48" alt="suniltechs" title="suniltechs"></a>
<a href="https://github.com/sathis2003"><img src="https://github.com/sathis2003.png?size=96" width="48" height="48" alt="sathis2003" title="sathis2003"></a>
<a href="https://github.com/haseemajaz"><img src="https://github.com/haseemajaz.png?size=96" width="48" height="48" alt="haseemajaz" title="haseemajaz"></a>
<a href="https://github.com/yowanda"><img src="https://github.com/yowanda.png?size=96" width="48" height="48" alt="yowanda" title="yowanda"></a>
<a href="https://github.com/Shunmuga-2003"><img src="https://github.com/Shunmuga-2003.png?size=96" width="48" height="48" alt="Shunmuga-2003" title="Shunmuga-2003"></a>
<a href="https://github.com/Muzzammilmuzzu"><img src="https://github.com/Muzzammilmuzzu.png?size=96" width="48" height="48" alt="Muzzammilmuzzu" title="Muzzammilmuzzu"></a>
<a href="https://github.com/AVINKUMARS"><img src="https://github.com/AVINKUMARS.png?size=96" width="48" height="48" alt="AVINKUMARS" title="AVINKUMARS"></a>
<a href="https://github.com/wilsonccccc"><img src="https://github.com/wilsonccccc.png?size=96" width="48" height="48" alt="wilsonccccc" title="wilsonccccc"></a>
<a href="https://github.com/moaedsamer"><img src="https://github.com/moaedsamer.png?size=96" width="48" height="48" alt="moaedsamer" title="moaedsamer"></a>
<a href="https://github.com/jay23606"><img src="https://github.com/jay23606.png?size=96" width="48" height="48" alt="jay23606" title="jay23606"></a>
<a href="https://github.com/psathishkumar3113-del"><img src="https://github.com/psathishkumar3113-del.png?size=96" width="48" height="48" alt="psathishkumar3113-del" title="psathishkumar3113-del"></a>
<a href="https://github.com/ysfce"><img src="https://github.com/ysfce.png?size=96" width="48" height="48" alt="ysfce" title="ysfce"></a>

Everyone whose pull request is merged is added here.

## License

[ISC](LICENSE)

#!/usr/bin/env node
import { DEMO } from './env.js';
import express from 'express';
import morgan from 'morgan';
import crypto, { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import db, { pool, ALLOW_WRITE, APPROVE_WRITE, reader } from './db.js';
import { instrument } from './safety/instrument.js';
import { register as registerInspect } from './tools/inspect.js';
import { register as registerQuery } from './tools/query.js';
import { register as registerMutate } from './tools/mutate.js';
import { register as registerMigrate } from './tools/migrate.js';
import { register as registerApprove } from './tools/approve.js';
import { register as registerInsight } from './tools/insight.js';
import { register as registerSql } from './toolkit/sql.js';
import { register as registerData } from './toolkit/data.js';
import { register as registerOperations } from './toolkit/operations.js';
import { register as registerTestData } from './toolkit/testdata.js';
import { register as registerSpace } from './toolkit/space.js';
import { register as registerBackup } from './toolkit/backup.js';
import { register as registerUndo } from './toolkit/undo.js';
import { register as registerKnowledge } from './toolkit/knowledge.js';
import { loadExtensions } from './core/extensions.js';
import { loadPacks } from './core/packs.js';
import { register as registerAdded } from './core/tools.js';
import { registry } from './core/registry.js';
import { loadSources, POSTGRES } from './sources/index.js';
import { MIRROR, MIRROR_RESULTS } from './mirror/events.js';
import { register as registerShow } from './mirror/show.js';
import { mirrorKey, mirrorRoutes } from './mirror/routes.js';

const { version: VERSION } = createRequire(import.meta.url)('../package.json');

const app = express();
const PORT = process.env.PORT || 3000;
const LOG_QUERIES = process.env.LOG_QUERIES === 'true';

// Log the path only: the query string can carry the API key (?key=) or a
// session ID, and neither belongs in logs.
morgan.token('path', (req) => (req.originalUrl || req.url).split('?')[0]);
app.use(morgan(':remote-addr [:date[iso]] ":method :path" :status :res[content-length] - :response-time ms'));

if (MIRROR) app.use('/mirror', mirrorRoutes({ connect: true, createMcpServer }));
if (DEMO) app.get('/', (_req, res) => res.redirect('/mirror/'));

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// Accept the API key from either the `x-api-key` header or the `?key=` query
// parameter — some IDE clients can't attach custom headers to the SSE GET.
function auth(req, res, next) {
  const key = req.headers['x-api-key'] || req.query.key;
  const expected = process.env.MCP_API_KEY;
  if (!expected || !key || !timingSafeEqualStr(key, expected)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

const MODE = ALLOW_WRITE ? 'read-write' : APPROVE_WRITE ? 'writes need approval' : 'read-only';

function createMcpServer() {
  const mcp = new McpServer({
    name: 'db-aimirror-mcp',
    version: VERSION,
  });

  instrument(mcp);
  if (POSTGRES) {
    registerInspect(mcp, db);
    registerInsight(mcp, db, { serverCanWrite: ALLOW_WRITE || APPROVE_WRITE });
    registerQuery(mcp, reader);
    registerSql(mcp);
    registerData(mcp);
    registerOperations(mcp, { approvals: APPROVE_WRITE });
    registerUndo(mcp);
    registerBackup(mcp);
    registerSpace(mcp);
    registerTestData(mcp);
    registerKnowledge(mcp);
    if (ALLOW_WRITE) registerMutate(mcp, db, pool);
    if (APPROVE_WRITE) registerApprove(mcp, pool);
    registerMigrate(mcp, db, { allowWrites: ALLOW_WRITE });
  }
  registerAdded(mcp);
  if (MIRROR_RESULTS) registerShow(mcp);

  return mcp;
}

// --- SSE transport (legacy, for older clients) ---
// One transport per SSE session; without this map a second client kicks the first off.
const sseTransports = new Map();

// The MCP SDK's SSEServerTransport always emits a relative URL in the
// `endpoint` event (it strips host/scheme — see node_modules/.../sse.js). Some
// MCP clients (Antigravity, older Inspector, certain SDK ports) feed that
// string into `new URL(data)` without a base and crash, surfacing as
// "session not found (session ID: )". To stay compatible without forking the
// SDK, we rewrite the first endpoint event on the wire to use an absolute URL.
function absoluteBaseUrl(req) {
  if (process.env.PUBLIC_BASE_URL) return process.env.PUBLIC_BASE_URL.replace(/\/+$/, '');
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}`;
}

function rewriteEndpointEventToAbsolute(res, baseUrl) {
  const originalWrite = res.write.bind(res);
  let rewritten = false;
  res.write = function patchedWrite(chunk, ...rest) {
    if (!rewritten && typeof chunk === 'string' && chunk.startsWith('event: endpoint\ndata: /')) {
      rewritten = true;
      chunk = chunk.replace(
        /^event: endpoint\ndata: (\/[^\n]*)/,
        (_, path) => `event: endpoint\ndata: ${baseUrl}${path}`,
      );
    }
    return originalWrite(chunk, ...rest);
  };
}

app.get('/sse', auth, async (req, res) => {
  rewriteEndpointEventToAbsolute(res, absoluteBaseUrl(req));
  const transport = new SSEServerTransport('/message', res);
  sseTransports.set(transport.sessionId, transport);
  if (LOG_QUERIES) console.log(`[sse] connected sessionId=${transport.sessionId}`);
  res.on('close', () => {
    sseTransports.delete(transport.sessionId);
    if (LOG_QUERIES) console.log(`[sse] disconnected sessionId=${transport.sessionId}`);
  });
  try {
    const mcp = createMcpServer();
    await mcp.server.connect(transport);
  } catch (err) {
    console.error('[sse] connect error:', err);
  }
});

// No auth middleware on /message: some IDE clients can't add headers to the
// SSE POST channel, and the sessionId (an unguessable UUID established on the
// authenticated /sse GET) is itself the session capability token.
app.post('/message', async (req, res) => {
  const sessionId = req.query.sessionId;
  const transport = sseTransports.get(sessionId);
  if (!transport) {
    // Plain text, and without the id: a browser must not read what a visitor sent as a page.
    return res.status(400).type('text/plain').send('No active SSE session with this sessionId. Open GET /sse again.');
  }
  await transport.handlePostMessage(req, res);
});

// --- Streamable HTTP transport (modern; preferred by Antigravity, current Claude Code, etc.) ---
// JSON body parser is scoped to /mcp so it doesn't interfere with the SSE /message stream.
const httpTransports = new Map();

// Most clients never close their session. Without this, each one stays in
// memory until the process runs out of it.
const IDLE_MS = Number(process.env.SESSION_IDLE_MINUTES || 60) * 60_000;
const sessionUse = new WeakMap();
function markUse(transport, res) {
  const use = sessionUse.get(transport) ?? { open: 0, last: 0 };
  sessionUse.set(transport, use);
  use.open++;
  res.on('close', () => { use.open--; use.last = Date.now(); });
}
setInterval(() => {
  for (const [id, transport] of httpTransports) {
    const use = sessionUse.get(transport);
    if (use && !use.open && Date.now() - use.last > IDLE_MS) {
      httpTransports.delete(id);
      transport.close().catch((e) => console.error('[http] close error:', e.message));
    }
  }
}, Math.min(60_000, IDLE_MS / 2)).unref();

// The MCP SDK's StreamableHTTPServerTransport requires the client to send
// `Accept: application/json, text/event-stream` exactly — otherwise it
// returns 406 Not Acceptable. Several real clients (Antigravity, ad-hoc
// agents, browser fetch) send `Accept: */*` or omit Accept entirely. We would
// rather succeed than be strict, so we synthesize the dual-Accept header when the client's Accept doesn't already
// satisfy the SDK.
//
// The Node wrapper inside the SDK pulls headers from `req.rawHeaders`, not
// `req.headers`, so we must mutate the raw array to take effect.
const RELAXED_ACCEPT = 'application/json, text/event-stream';
function relaxAcceptHeader(req, _res, next) {
  const current = String(req.headers.accept || '').toLowerCase();
  const ok = current.includes('application/json') && current.includes('text/event-stream');
  if (ok) return next();

  req.headers.accept = RELAXED_ACCEPT;
  const raw = req.rawHeaders || [];
  let found = false;
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() === 'accept') {
      raw[i + 1] = RELAXED_ACCEPT;
      found = true;
      break;
    }
  }
  if (!found) raw.push('Accept', RELAXED_ACCEPT);
  next();
}

app.all('/mcp', auth, relaxAcceptHeader, express.json(), async (req, res) => {
  try {
    const sessionId = req.headers['mcp-session-id'];
    let transport;

    if (sessionId && httpTransports.has(sessionId)) {
      transport = httpTransports.get(sessionId);
    } else if (req.method === 'POST' && isInitializeRequest(req.body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          httpTransports.set(id, transport);
          if (LOG_QUERIES) console.log(`[http] connected sessionId=${id}`);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) {
          httpTransports.delete(transport.sessionId);
          if (LOG_QUERIES) console.log(`[http] disconnected sessionId=${transport.sessionId}`);
        }
      };
      const mcp = createMcpServer();
      await mcp.server.connect(transport);
    } else {
      // Also for a closed session. The protocol asks for 404 there, but Claude
      // Code was seen to give up after a 404 and to start a new session after 400.
      return res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: no valid session ID and not an initialize request' },
        id: null,
      });
    }

    markUse(transport, res);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('[http] error:', e);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: `Internal error: ${e.message}` },
        id: null,
      });
    }
  }
});

function startHttp() {
  // Express also calls this function when the server cannot start.
  app.listen(PORT, (e) => {
    if (e) {
      console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Set PORT to use another one, for example PORT=${Number(PORT) + 1}` : e.message);
      process.exit(1);
    }
    console.log(`DB AI Mirror MCP v${VERSION} listening on port ${PORT}`);
    if (DEMO) { console.log(`Demo with an invented shop. Open http://localhost:${PORT}/mirror/`); return; }
    console.log(`Mode: ${MODE}`);
    console.log('Streamable HTTP endpoint:   ALL  /mcp');
    console.log('SSE endpoint (legacy):      GET  /sse  + POST /message');
  });
}

// --- stdio transport (the MCP client starts this process itself) ---
// stdout carries the protocol, so everything else must go to stderr.
async function startStdio() {
  const shutdown = async () => {
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.stdin.on('end', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await createMcpServer().connect(new StdioServerTransport());
  console.error(`DB AI Mirror MCP v${VERSION} on stdio (${MODE})`);
}

try {
  if (POSTGRES) loadPacks();
  else if (process.env.PACKS) throw new Error('PACKS needs a PostgreSQL DATABASE_URL');
  await loadSources();
  await loadExtensions();
  if (!POSTGRES && !registry.sources.size) throw new Error('No database is set. Set DATABASE_URL, for example postgres://user:password@host/db or sqlite:///data/shop.db');
  createMcpServer(); // reports a bad tool definition now, not when someone connects
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

if (MIRROR && process.argv.includes('--stdio')) {
  const host = process.env.MIRROR_HOST || '127.0.0.1';
  const port = Number(process.env.MIRROR_PORT || 3939);
  const mirror = express().use('/mirror', mirrorRoutes({ createMcpServer })).listen(port, host, () => {
    console.error(`AI Mirror: http://localhost:${port}/mirror/${process.env.MIRROR_KEY || DEMO ? '' : `#key=${mirrorKey}`}`);
  });
  // A second agent on this computer may have the port already. It still works.
  mirror.on('error', (e) => console.error(`AI Mirror is not available: ${e.message}`));
} else if (MIRROR && !process.env.MIRROR_KEY && !DEMO) {
  console.error('MIRROR=true needs MIRROR_KEY when the server runs over HTTP');
  process.exit(1);
}

if (process.argv.includes('--stdio')) await startStdio();
else startHttp();

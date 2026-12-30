import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { accessMiddleware, accessVerificationEnabled, safeEqual, verifyAccess } from './auth.js';
import { getTemplate, loadTemplates, publicTemplate, USER_DIR } from './templates.js';
import { renderLabel } from './render.js';
import { fetchPeople, meditrakConfigured } from './meditrak.js';
import { authRouter, identityMiddleware, oidcEnabled, PROVIDER_NAME, requireUser, sessionMiddleware } from './oidc.js';
import { linkingAvailable, linkRouter } from './apps.js';
import { apiV1Router } from './api-v1.js';
import { apiCors } from './api-keys.js';
import { clampCopies, hub, jobs, printers, submitJob } from './printing.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const AGENT_TOKEN = process.env.AGENT_TOKEN || '';
const AGENT_PATH = process.env.AGENT_PATH || '/agent';

if (AGENT_TOKEN.length < 24) {
  console.warn('[server] AGENT_TOKEN is missing or shorter than 24 characters – print agents will be refused.');
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.get('/healthz', (_req, res) => res.json({ ok: true, agents: hub.list().length }));

// Before the Access check: browsers send CORS preflights without credentials.
app.use('/api/v1', apiCors());
app.use(accessMiddleware());
app.use(express.json({ limit: '256kb' }));
app.use(sessionMiddleware());
app.use(identityMiddleware());
app.use(authRouter());

// Versioned API for people and linked apps (does its own authentication).
app.use('/api/v1', apiV1Router());

// Everything below needs a signed-in person when myHearth sign-in is on.
app.use(requireUser());
app.use(linkRouter());

app.get('/api/me', (req, res) => {
  res.json({
    email: req.identity?.email || null,
    name: req.identity?.name || null,
    accessVerified: accessVerificationEnabled,
    signIn: oidcEnabled ? { provider: PROVIDER_NAME } : null,
    meditrak: meditrakConfigured || linkingAvailable('meditrak'),
  });
});

app.get('/api/templates', (_req, res) => {
  res.json(loadTemplates().map(publicTemplate));
});

app.get('/api/agents', (_req, res) => {
  const byId = Object.fromEntries(printers().map((p) => [p.id, p]));
  res.json(hub.list().map((a) => ({
    id: a.id, name: a.name, version: a.version, printer: a.printer,
    connectedAt: a.connectedAt, lastSeen: byId[a.id]?.lastSeen,
  })));
});

// Medication lists for templates that import from Meditrak. Fetched live on
// request; nothing is cached or stored.
// The signed-in person's own list comes through their Meditrak link; lists
// for MEDITRAK_TOKENS (shared keys, the older setup) follow.
app.get('/api/meditrak', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const linking = linkingAvailable('meditrak');
    if (!meditrakConfigured && !linking) return res.json({ configured: false, people: [], errors: [], link: null });
    res.json({ configured: true, ...(await fetchPeople(req.identity?.sub)) });
  } catch (err) { next(err); }
});

app.get('/api/jobs', (_req, res) => res.json(jobs.slice(0, 30)));

function findTemplateOr404(req, res) {
  const t = getTemplate(String(req.body?.templateId || ''));
  if (!t) { res.status(404).json({ error: 'Template not found' }); return null; }
  return t;
}

app.post('/api/preview', async (req, res, next) => {
  try {
    const t = findTemplateOr404(req, res);
    if (!t) return;
    const out = await renderLabel(t, req.body.fields || {}, { user: req.identity?.email, preview: true, lenient: true });
    res.set('Cache-Control', 'no-store').type('png').send(out.png);
  } catch (err) { next(err); }
});

app.post('/api/print', async (req, res, next) => {
  try {
    const t = findTemplateOr404(req, res);
    if (!t) return;
    const job = await submitJob(t, req.body.fields || {}, {
      copies: clampCopies(req.body.copies),
      agentId: req.body.agentId || null,
      user: req.identity?.email || 'unknown',
      source: 'web',
    });
    res.json(job);
  } catch (err) { next(err); }
});

app.use(express.static(path.join(here, '..', 'public'), { index: 'index.html', maxAge: '1h' }));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error('[server]', err);
  res.status(status).json({ error: err.message || 'Internal error' });
});

// ---------- WebSocket endpoint for print agents ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

server.on('upgrade', async (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const reject = (code, msg) => {
    socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };
  if (url.pathname !== AGENT_PATH) return reject(404, 'Not Found');

  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : req.headers['x-agent-token'];
  if (AGENT_TOKEN.length < 24 || !safeEqual(token, AGENT_TOKEN)) {
    console.warn(`[agents] rejected connection from ${req.headers['cf-connecting-ip'] || req.socket.remoteAddress}: bad token`);
    return reject(401, 'Unauthorized');
  }
  try {
    await verifyAccess(req.headers);
  } catch (err) {
    console.warn(`[agents] rejected connection: ${err.message}`);
    return reject(403, 'Forbidden');
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    hub.attach(ws, { remote: req.headers['cf-connecting-ip'] || req.socket.remoteAddress });
  });
});

server.listen(PORT, () => {
  console.log(`[server] listening on :${PORT}`);
  console.log(`[server] agent endpoint ${AGENT_PATH}; custom templates from ${USER_DIR}`);
  console.log(`[server] Cloudflare Access JWT verification: ${accessVerificationEnabled ? 'ON' : 'off'}`);
  console.log(`[server] ${PROVIDER_NAME} sign-in (OIDC): ${oidcEnabled ? 'ON' : 'off'}; Meditrak linking: ${linkingAvailable('meditrak') ? 'ON' : 'off'}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`[server] ${sig} received, shutting down`);
    for (const c of wss.clients) c.close(1001, 'server shutting down');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

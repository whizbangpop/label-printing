// Versioned HTTP API for people and for linked apps (such as Meditrak).
//
// Who's calling:
//  * a signed-in person (the web session); or
//  * a linked app: "Authorization: Bearer <app link secret>",
//    "X-Linked-App: <app id>" and "X-On-Behalf-Of: <myHearth subject>".
//    The app is served only for people who linked it, and only within the
//    scopes they approved (labels:print covers everything here); or
//  * a device or script with its own key from API_KEYS:
//    "Authorization: Bearer <key>".
//
// Errors are JSON: { "error": "message", "code": "machine_code" }.
import express from 'express';
import { apiKeyFromRequest } from './api-keys.js';
import { appFromRequest, getApp, linkingAvailable, unlink } from './apps.js';
import { oidcEnabled, PROVIDER_NAME } from './oidc.js';
import { getTemplate, loadTemplates, publicTemplate } from './templates.js';
import { renderLabel } from './render.js';
import { applyData, clampCopies, findJob, jobs, MAX_COPIES, printers, submitJob } from './printing.js';
import { getLink, linkedUser } from './state.js';

export const API_VERSION = '1.0';
const fail = (res, status, code, error) => res.status(status).json({ error, code });

function caller(req) {
  const app = appFromRequest(req);
  if (app) {
    const subject = String(req.get('x-on-behalf-of') || '');
    const link = subject ? getLink(subject, app.id) : null;
    if (!link) return { error: [403, 'not_linked', `This person hasn't linked ${app.name} to the label printing service.`] };
    const who = linkedUser(subject) || {};
    return { kind: 'app', app, subject, scopes: link.scopes, user: who.email || who.name || subject, source: app.id };
  }
  const key = apiKeyFromRequest(req);
  if (key) return { kind: 'key', subject: null, scopes: ['labels:print'], user: key.name, source: `key:${key.name}` };
  if (req.get('authorization')) return { error: [401, 'invalid_credentials', 'The credentials were not accepted.'] };
  if (oidcEnabled && !req.session?.user) return { error: [401, 'sign_in_required', `Sign in with ${PROVIDER_NAME} first.`] };
  return {
    kind: 'user',
    subject: req.identity?.sub || null,
    scopes: ['labels:print'],
    user: req.identity?.email || req.identity?.name || 'unknown',
    source: 'web',
  };
}

const can = (scope) => (req, res, next) => {
  if (req.caller.scopes.includes(scope)) return next();
  fail(res, 403, 'insufficient_scope', `The link doesn't allow ${scope}. Link again to approve it.`);
};

/** Template as the API shows it: fields, size and the structured-data mapping. */
function apiTemplate(t) {
  const { meditrak, source, ...rest } = publicTemplate(t);
  return { ...rest, source, table: t.table || meditrak || null };
}

function templateOr404(res, id) {
  const t = getTemplate(String(id || ''));
  if (!t) fail(res, 404, 'template_not_found', `Template "${id}" not found.`);
  return t;
}

/** Body: { template, fields?, data? } (templateId also accepted). */
function readLabel(req, res) {
  const b = req.body || {};
  const t = templateOr404(res, b.template ?? b.templateId);
  if (!t) return null;
  if (b.fields !== undefined && (typeof b.fields !== 'object' || Array.isArray(b.fields))) {
    fail(res, 400, 'invalid_fields', '"fields" must be an object');
    return null;
  }
  return { t, fields: applyData(t, b.fields || {}, b.data) };
}

const publicJob = (j) => ({
  id: j.id, status: j.status, template: j.templateId, templateName: j.template, copies: j.copies,
  printer: j.agentId ? { id: j.agentId, name: printers().find((p) => p.id === j.agentId)?.name || j.agentId } : null,
  source: j.source, summary: j.summary, user: j.user,
  createdAt: j.createdAt, finishedAt: j.finishedAt || null, error: j.error || null,
});

export function apiV1Router() {
  const r = express.Router();
  r.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const c = caller(req);
    if (c.error) return fail(res, ...c.error);
    req.caller = c;
    next();
  });

  r.get('/', (req, res) => {
    res.json({
      version: API_VERSION,
      caller: req.caller.kind === 'app' ? { app: req.caller.app.id, subject: req.caller.subject } : { user: req.caller.user, subject: req.caller.subject },
      scopes: req.caller.scopes,
      limits: { maxCopies: MAX_COPIES },
    });
  });

  r.get('/templates', can('labels:print'), (_req, res) => res.json({ templates: loadTemplates().map(apiTemplate) }));
  r.get('/templates/:id', can('labels:print'), (req, res) => {
    const t = templateOr404(res, req.params.id);
    if (t) res.json(apiTemplate(t));
  });

  r.get('/printers', can('labels:print'), (_req, res) => res.json({ printers: printers() }));

  // Render without printing. Lenient: missing required fields are allowed.
  r.post('/preview', can('labels:print'), async (req, res, next) => {
    try {
      const l = readLabel(req, res);
      if (!l) return;
      const out = await renderLabel(l.t, l.fields, { user: req.caller.user, preview: true, lenient: true });
      res.type('png').send(out.png);
    } catch (err) { next(err); }
  });

  // Print. Body: { template, fields?, data?, copies?, printer?, wait? (default true) }
  // → 200 with the finished job, or 202 with the queued job when wait is false.
  r.post('/jobs', can('labels:print'), async (req, res, next) => {
    try {
      const l = readLabel(req, res);
      if (!l) return;
      const wait = req.body.wait !== false;
      const job = await submitJob(l.t, l.fields, {
        copies: clampCopies(req.body.copies),
        agentId: req.body.printer ? String(req.body.printer) : null,
        user: req.caller.user,
        source: req.caller.source,
        wait,
      });
      res.status(wait ? 200 : 202).json(publicJob(job));
    } catch (err) { next(err); }
  });

  // Jobs this caller started (a linked app sees only its own for that person).
  const mine = (req) => (j) => j.user === req.caller.user && (req.caller.kind === 'user' || j.source === req.caller.source);
  r.get('/jobs', can('labels:print'), (req, res) => res.json({ jobs: jobs.filter(mine(req)).slice(0, 50).map(publicJob) }));
  r.get('/jobs/:id', can('labels:print'), (req, res) => {
    const j = findJob(req.params.id);
    if (!j || !mine(req)(j)) return fail(res, 404, 'job_not_found', 'Job not found.');
    res.json(publicJob(j));
  });

  // Linked apps. A person sees and removes their own; an app can remove the
  // link to itself (Meditrak does when someone unlinks there).
  r.get('/links', (req, res) => {
    if (req.caller.kind !== 'user') return fail(res, 403, 'forbidden', 'Only the person can list their links.');
    const out = ['meditrak'].filter((id) => getApp(id)).map((id) => {
      const l = req.caller.subject ? getLink(req.caller.subject, id) : null;
      return { app: id, name: getApp(id).name, available: linkingAvailable(id), linked: Boolean(l), person: l?.person || null, linkedAt: l?.linkedAt || null, scopes: l?.scopes || [] };
    });
    res.json({ links: out });
  });
  r.delete('/links/:app', async (req, res, next) => {
    try {
      const app = getApp(req.params.app);
      if (!app) return fail(res, 404, 'app_not_found', 'Unknown app.');
      if (req.caller.kind === 'app' && req.caller.app.id !== app.id) return fail(res, 403, 'forbidden', 'An app can only remove its own link.');
      if (!req.caller.subject) return fail(res, 409, 'no_identity', `Sign in with ${PROVIDER_NAME} to manage links.`);
      // When the app itself asks, it has already revoked the key on its side.
      const removed = await unlink(app, req.caller.subject, { notify: req.caller.kind === 'user' });
      res.json({ ok: true, removed });
    } catch (err) { next(err); }
  });

  r.use((_req, res) => fail(res, 404, 'not_found', 'Not found'));
  // eslint-disable-next-line no-unused-vars
  r.use((err, _req, res, _next) => {
    const status = err.status || 500;
    if (status >= 500) console.error('[api/v1]', err);
    const code = { 400: 'invalid_request', 502: 'printer_error', 503: 'printer_offline', 504: 'printer_timeout' }[status] || 'internal_error';
    fail(res, status, code, status >= 500 && !err.status ? 'Internal error' : err.message);
  });
  return r;
}

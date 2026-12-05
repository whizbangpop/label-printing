// Print jobs: render a template and send it to a print agent. Shared by the
// web UI's /api/print and the versioned /api/v1/jobs.
import crypto from 'node:crypto';
import { AgentHub } from './agents.js';
import { renderLabel } from './render.js';

export const MAX_COPIES = Number(process.env.MAX_COPIES || 20);
const JOB_TIMEOUT_MS = Number(process.env.JOB_TIMEOUT_MS || 60_000);
const MAX_HISTORY = 100;

export const hub = new AgentHub({ jobTimeoutMs: JOB_TIMEOUT_MS });
export const jobs = []; // recent job history, newest first (in memory)

export const clampCopies = (n) => Math.min(MAX_COPIES, Math.max(1, Number.parseInt(n, 10) || 1));

export function printers() {
  return hub.list().map((a) => ({
    id: a.id,
    name: a.name,
    online: a.printer?.connected !== false,
    model: a.printer?.model || null,
    version: a.version,
    connectedAt: a.connectedAt,
    lastSeen: new Date(a.lastSeen).toISOString(),
  }));
}

function summarise(t, fields) {
  const first = t.fields.find((f) => ['text', 'textarea'].includes(f.type) && fields[f.name]);
  return first ? String(fields[first.name]).split('\n')[0].slice(0, 60) : '';
}

/**
 * Fill template fields from structured data, using the template's "table"
 * mapping (the older name "meditrak" works too). For a mapping like
 *   { "rows": 8, "time": "time{n}", "medication": "med{n}", "patient": "patient" }
 * data { patient: "Jo", rows: [{ time: "0800", medication: "…" }] } sets
 * patient, time1, med1 and clears the unused rows. Explicit fields win.
 */
export function applyData(t, fields = {}, data) {
  if (data === undefined || data === null) return { ...fields };
  const map = t.table || t.meditrak;
  if (!map) throw Object.assign(new Error(`Template "${t.id}" doesn't take structured data; send "fields" instead.`), { status: 400 });
  if (typeof data !== 'object' || Array.isArray(data)) throw Object.assign(new Error('"data" must be an object'), { status: 400 });
  const out = {};
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const max = Number(map.rows) || 0;
  if (rows.length > max) throw Object.assign(new Error(`This label holds ${max} rows; ${rows.length} were sent.`), { status: 400 });
  for (const [key, target] of Object.entries(map)) {
    if (typeof target !== 'string') continue;
    if (target.includes('{n}')) {
      for (let n = 1; n <= max; n++) out[target.replaceAll('{n}', n)] = rows[n - 1]?.[key] ?? '';
    } else if (data[key] !== undefined && data[key] !== null) {
      out[target] = data[key];
    }
  }
  // Respect each field's maxLength, as the web form does.
  for (const f of t.fields) {
    if (f.maxLength && typeof out[f.name] === 'string') out[f.name] = out[f.name].slice(0, f.maxLength);
  }
  return { ...out, ...fields };
}

/**
 * Render and print. Resolves with the finished job when `wait` is true;
 * otherwise resolves as soon as the job is queued and the result lands in
 * the job record. Rendering errors (missing fields etc.) always reject.
 */
export async function submitJob(t, fields, { copies = 1, agentId = null, user = 'unknown', source = 'web', wait = true } = {}) {
  const out = await renderLabel(t, fields, { user });
  const job = {
    id: crypto.randomUUID(),
    template: t.name,
    templateId: t.id,
    label: t.label,
    copies: clampCopies(copies),
    user,
    source,
    agentId: agentId || null,
    summary: summarise(t, fields),
    status: 'sending',
    createdAt: new Date().toISOString(),
  };
  jobs.unshift(job);
  if (jobs.length > MAX_HISTORY) jobs.length = MAX_HISTORY;

  const done = hub.sendJob(agentId || null, { label: out.label, png: out.png, copies: job.copies, cut: t.cut !== false }, {
    jobId: job.id,
    onProgress: (s) => { job.status = s; },
  }).then((result) => {
    Object.assign(job, { agentId: result.agentId, status: 'done', finishedAt: new Date().toISOString() });
    console.log(`[print] ${user} (${source}) printed ${job.copies}× "${t.name}" on ${result.agentId}`);
    return job;
  }, (err) => {
    Object.assign(job, { status: 'error', error: err.message, finishedAt: new Date().toISOString() });
    throw err;
  });

  if (wait) return done;
  done.catch(() => {}); // recorded on the job
  return job;
}

export const findJob = (id) => jobs.find((j) => j.id === id);

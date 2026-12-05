// Small persistent state: the session secret and each person's linked apps.
// Kept as JSON in STATE_DIR (default /data/state, a Docker volume). Linked-app
// tokens are encrypted (AES-256-GCM) with a key derived from SESSION_SECRET,
// so a copy of the file alone doesn't hand out working tokens when the secret
// is set in the environment.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const STATE_DIR = process.env.STATE_DIR || '/data/state';

function ensureDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
}

function persistentSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  ensureDir();
  const file = path.join(STATE_DIR, 'session-secret');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

let secret = null;
export function sessionSecret() {
  secret ??= persistentSecret();
  return secret;
}

const key = () => crypto.hkdfSync('sha256', sessionSecret(), 'label-server', 'linked-app-tokens', 32);

function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(key()), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url')}`;
}

function open(sealed) {
  const raw = Buffer.from(String(sealed).slice(3), 'base64url');
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key()), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

// ---------- linked apps ----------
// { users: { "<myHearth subject>": { email, name, links: { "<app>": {
//     token: <sealed>, scopes: [...], person: {name}, linkedAt } } } } }
const linksFile = () => path.join(STATE_DIR, 'links.json');
let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(linksFile(), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[state] could not read ${linksFile()}: ${err.message}`);
    cache = { users: {} };
  }
  cache.users ??= {};
  return cache;
}

function save() {
  ensureDir();
  const tmp = `${linksFile()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, linksFile());
}

/** The link record (with the token decrypted), or null. */
export function getLink(subject, app) {
  const l = load().users[subject]?.links?.[app];
  if (!l) return null;
  try {
    return { ...l, token: open(l.token) };
  } catch {
    console.warn(`[state] a stored ${app} link could not be decrypted (SESSION_SECRET changed?); treating it as unlinked`);
    return null;
  }
}

export function setLink(subject, app, { token, scopes, person }, who = {}) {
  const data = load();
  const u = (data.users[subject] ??= { links: {} });
  u.email = who.email ?? u.email ?? null;
  u.name = who.name ?? u.name ?? null;
  u.links ??= {};
  u.links[app] = { token: seal(token), scopes, person: person || null, linkedAt: new Date().toISOString() };
  save();
}

export function removeLink(subject, app) {
  const data = load();
  const u = data.users[subject];
  if (!u?.links?.[app]) return false;
  delete u.links[app];
  if (!Object.keys(u.links).length) delete data.users[subject];
  save();
  return true;
}

/** Who a subject is (email and name as of when they linked), for job records. */
export function linkedUser(subject) {
  const u = load().users[subject];
  return u ? { email: u.email || null, name: u.name || null } : null;
}

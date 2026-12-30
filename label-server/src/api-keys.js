// Keys for devices and scripts that call /api/v1 without a browser sign-in.
//
//   API_KEYS          name:key pairs, comma separated; keys of 32+ characters
//   API_CORS_ORIGINS  websites that may call /api/v1 from a browser, comma separated
//
// Cookies are never allowed cross-origin, so another site can only use the API
// with a key it was given, not with a visitor's sign-in.
import { safeEqual } from './auth.js';

const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

const KEYS = [];
for (const entry of list(process.env.API_KEYS)) {
  const i = entry.indexOf(':');
  const name = entry.slice(0, i).trim();
  const key = entry.slice(i + 1).trim();
  if (i < 1 || key.length < 32) console.warn('[api] ignoring an API_KEYS entry: use name:key with a key of 32+ characters.');
  else KEYS.push({ name, key });
}
const ORIGINS = new Set(list(process.env.API_CORS_ORIGINS).map((o) => o.replace(/\/+$/, '')));

/** The key presented as a bearer token, as { name }, or null. */
export function apiKeyFromRequest(req) {
  const auth = req.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  const found = KEYS.find((k) => safeEqual(token, k.key));
  return found ? { name: found.name } : null;
}

export function apiCors() {
  return (req, res, next) => {
    const origin = req.get('origin');
    if (ORIGINS.size) res.vary('Origin');
    if (!origin || !ORIGINS.has(origin)) return next();
    res.set('Access-Control-Allow-Origin', origin);
    if (req.method !== 'OPTIONS') return next();
    res.set({
      'Access-Control-Allow-Methods': 'GET, POST',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, CF-Access-Client-Id, CF-Access-Client-Secret',
      'Access-Control-Max-Age': '600',
    });
    res.sendStatus(204);
  };
}

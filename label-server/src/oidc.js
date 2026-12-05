// Optional sign-in with myHearth (authentik) over OpenID Connect.
//
// With OIDC_ISSUER and OIDC_CLIENT_ID set, everyone signs in with their myHearth
// account and is known by its subject. That identity is what links them to
// other myHearth services, such as Meditrak. Cloudflare Access can still sit in
// front; without OIDC the server keeps using the Access e-mail as before.
//
//   BASE_URL              public address, e.g. https://labels.example.com
//   OIDC_ISSUER           e.g. https://auth.myhearth.uk/application/o/label-printing/
//   OIDC_CLIENT_ID / OIDC_CLIENT_SECRET
//   OIDC_PROVIDER_NAME    shown on the page (default myHearth)
//   SESSION_SECRET        optional; generated into STATE_DIR if unset
import express from 'express';
import cookieSession from 'cookie-session';
import openid from 'openid-client';
import { sessionSecret } from './state.js';

const { Issuer, generators } = openid;

const BASE_URL = (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/+$/, '');
const ISSUER = (process.env.OIDC_ISSUER || '').trim();
const CLIENT_ID = (process.env.OIDC_CLIENT_ID || '').trim();
const CLIENT_SECRET = (process.env.OIDC_CLIENT_SECRET || '').trim();
const SCOPES = process.env.OIDC_SCOPES || 'openid profile email';
export const PROVIDER_NAME = process.env.OIDC_PROVIDER_NAME || 'myHearth';
export const oidcEnabled = Boolean(ISSUER && CLIENT_ID);
export const baseUrl = BASE_URL;
const redirectUri = `${BASE_URL}/auth/callback`;

let clientPromise = null;
function getClient() {
  clientPromise ??= Issuer.discover(ISSUER)
    .then((issuer) => new issuer.Client({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET || undefined,
      redirect_uris: [redirectUri],
      post_logout_redirect_uris: [`${BASE_URL}/`],
      response_types: ['code'],
      token_endpoint_auth_method: CLIENT_SECRET ? 'client_secret_basic' : 'none',
    }))
    .catch((err) => { clientPromise = null; throw err; });
  return clientPromise;
}

export function sessionMiddleware() {
  return cookieSession({
    name: 'labels.sid',
    keys: [sessionSecret()],
    maxAge: 30 * 24 * 60 * 60 * 1000,
    sameSite: 'lax',
    secure: BASE_URL.startsWith('https://'),
    httpOnly: true,
  });
}

/** Merge the signed-in myHearth user into req.identity. */
export function identityMiddleware() {
  return (req, _res, next) => {
    const u = req.session?.user;
    if (oidcEnabled && u) {
      req.identity = { ...(req.identity || {}), email: u.email || req.identity?.email || null, name: u.name, sub: u.sub, iss: u.iss };
    }
    next();
  };
}

const safeReturn = (v) => (typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') ? v : '/');

export function authRouter() {
  const r = express.Router();
  r.get('/auth/login', async (req, res, next) => {
    try {
      if (!oidcEnabled) return res.redirect('/');
      const client = await getClient();
      const code_verifier = generators.codeVerifier();
      const state = generators.state();
      const nonce = generators.nonce();
      req.session.oidc = { code_verifier, state, nonce, returnTo: safeReturn(req.query.return) };
      res.redirect(client.authorizationUrl({
        scope: SCOPES, state, nonce,
        code_challenge: generators.codeChallenge(code_verifier), code_challenge_method: 'S256',
      }));
    } catch (err) { next(err); }
  });

  r.get('/auth/callback', async (req, res, next) => {
    try {
      const pending = req.session.oidc;
      if (!oidcEnabled || !pending) return res.redirect('/');
      req.session.oidc = null;
      const client = await getClient();
      const tokenSet = await client.callback(redirectUri, client.callbackParams(req), pending);
      const c = tokenSet.claims();
      req.session.user = {
        sub: c.sub, iss: c.iss, email: c.email || null,
        name: c.name || c.preferred_username || c.email || null,
      };
      req.session.idToken = tokenSet.id_token;
      res.redirect(pending.returnTo || '/');
    } catch (err) { next(err); }
  });

  r.post('/auth/logout', async (req, res) => {
    const idToken = req.session?.idToken;
    req.session = null;
    if (oidcEnabled && idToken) {
      try {
        const client = await getClient();
        if (client.issuer.metadata.end_session_endpoint) {
          return res.redirect(303, client.endSessionUrl({ id_token_hint: idToken, post_logout_redirect_uri: `${BASE_URL}/` }));
        }
      } catch (err) { console.warn('[oidc] logout redirect failed:', err.message); }
    }
    res.redirect(303, '/');
  });
  return r;
}

/**
 * With OIDC on, everything after this needs a signed-in user: pages redirect to
 * the myHearth sign-in, API calls get 401.
 */
export function requireUser() {
  return (req, res, next) => {
    if (!oidcEnabled || req.session?.user) return next();
    const wantsHtml = req.method === 'GET' && !req.path.startsWith('/api/') && (req.accepts(['html', 'json']) === 'html');
    if (wantsHtml) return res.redirect(`/auth/login?return=${encodeURIComponent(req.originalUrl)}`);
    res.status(401).json({ error: `Sign in with ${PROVIDER_NAME} first.` });
  };
}

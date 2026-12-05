// Linked apps: other myHearth services a person connects to their label
// printing account. Meditrak is the first. Linking needs myHearth sign-in
// (OIDC) here, because both sides check they're the same myHearth user.
//
//   MEDITRAK_URL                        e.g. https://meditrak.hendonet.xyz
//   MEDITRAK_LINK_SECRET                shared with Meditrak's LABELS_LINK_SECRET (32+ chars)
//   MEDITRAK_CF_ACCESS_CLIENT_ID/SECRET Cloudflare Access service token, if Meditrak is behind Access
//
// The link works both ways:
//  * this server reads the person's medicines from Meditrak with the key
//    Meditrak issued when they linked;
//  * Meditrak calls /api/v1 here with the shared secret and the person's
//    myHearth subject, and is only served for people who have linked.
import crypto from 'node:crypto';
import express from 'express';
import openid from 'openid-client';
import { safeEqual } from './auth.js';
import { baseUrl, oidcEnabled, PROVIDER_NAME } from './oidc.js';
import { getLink, removeLink, setLink } from './state.js';

const { generators } = openid;

const env = (k) => (process.env[k] || '').trim();
const APPS = {};
if (env('MEDITRAK_URL') && env('MEDITRAK_LINK_SECRET').length >= 32) {
  APPS.meditrak = {
    id: 'meditrak',
    name: 'Meditrak',
    url: env('MEDITRAK_URL').replace(/\/+$/, ''),
    secret: env('MEDITRAK_LINK_SECRET'),
    clientId: 'labels', // how Meditrak knows this server
    scopes: ['medications:read', 'labels:print'],
    cfId: env('MEDITRAK_CF_ACCESS_CLIENT_ID'),
    cfSecret: env('MEDITRAK_CF_ACCESS_CLIENT_SECRET'),
  };
} else if (env('MEDITRAK_LINK_SECRET')) {
  console.warn('[apps] MEDITRAK_LINK_SECRET needs MEDITRAK_URL and at least 32 characters; Meditrak linking is off.');
}

export const getApp = (id) => (Object.hasOwn(APPS, id) ? APPS[id] : null);
export const linkingAvailable = (id) => Boolean(getApp(id) && oidcEnabled);

/** The app making a server-to-server call, from its secret, or null. */
export function appFromRequest(req) {
  const auth = req.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return null;
  const named = getApp(String(req.get('x-linked-app') || ''));
  const candidates = named ? [named] : Object.values(APPS);
  return candidates.find((a) => safeEqual(token, a.secret)) || null;
}

function appHeaders(app, extra = {}) {
  const h = { Accept: 'application/json', ...extra };
  if (app.cfId) {
    h['CF-Access-Client-Id'] = app.cfId;
    h['CF-Access-Client-Secret'] = app.cfSecret;
  }
  return h;
}

export function explainStatus(app, status) {
  if (status >= 300 && status < 400) return `Cloudflare Access sent the request to a login page. Check the ${app.name} Access service token settings.`;
  if (status === 403) return 'Cloudflare Access refused the service token.';
  if (status === 404) return `${app.name} has no API at that address. Check its URL and that it is up to date.`;
  return `${app.name} responded with HTTP ${status}.`;
}

async function postToApp(app, pathname, body) {
  const res = await fetch(`${app.url}${pathname}`, {
    method: 'POST',
    headers: appHeaders(app, { Authorization: `Bearer ${app.secret}`, 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  const json = (res.headers.get('content-type') || '').includes('application/json') ? await res.json().catch(() => null) : null;
  return { res, json };
}

/** GET from the app as the linked person. A 401 means they unlinked there: forget the link. */
export async function fetchAsUser(app, subject, pathname) {
  const link = getLink(subject, app.id);
  if (!link) throw Object.assign(new Error(`${app.name} isn't linked.`), { status: 409 });
  const res = await fetch(`${app.url}${pathname}`, {
    headers: appHeaders(app, { Authorization: `Bearer ${link.token}` }),
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 401) {
    removeLink(subject, app.id);
    throw Object.assign(new Error(`${app.name} no longer accepts the link (it was unlinked there). Connect it again.`), { status: 409, unlinked: true });
  }
  if (!res.ok) throw new Error(explainStatus(app, res.status));
  if (!(res.headers.get('content-type') || '').includes('application/json')) {
    throw new Error(`${app.name} returned a web page instead of data. Cloudflare Access may be showing its login page.`);
  }
  return { json: await res.json(), link };
}

/** Unlink: revoke the key at the app (best effort) and forget it here. */
export async function unlink(app, subject, { notify = true } = {}) {
  const link = getLink(subject, app.id);
  if (notify && link) {
    try {
      await postToApp(app, '/api/v1/link/revoke', { client_id: app.clientId, token: link.token });
    } catch (err) {
      console.warn(`[apps] could not tell ${app.name} about the unlink: ${err.message}`);
    }
  }
  return removeLink(subject, app.id);
}

// ---------- the browser side of linking ----------

const pageFor = (title, message, back = '/') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><link rel="stylesheet" href="/style.css"></head>
<body><div class="header"><div class="header-title">Label Printing System</div></div>
<div class="menubar"><span class="tab active">${title}</span></div>
<div class="box link-page"><div class="box-title">${title}</div><div class="box-body"><p>${message}</p>
<div class="button-row"><a class="btn btn-primary" href="${back}">Continue</a></div></div></div></body></html>`;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function linkRouter() {
  const r = express.Router();

  // Start: send the person to the app to approve.
  r.get('/link/:app', (req, res) => {
    const app = getApp(req.params.app);
    if (!app) return res.status(404).send(pageFor('Not available', 'That app is not set up on this server.'));
    if (!oidcEnabled) {
      return res.status(409).send(pageFor('Sign-in needed', `Linking needs ${esc(PROVIDER_NAME)} sign-in on this server. Ask your administrator to set OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET.`));
    }
    const u = req.session.user;
    const code_verifier = generators.codeVerifier();
    const state = crypto.randomBytes(24).toString('base64url');
    req.session.link = { app: app.id, state, code_verifier, returnTo: req.query.return === 'meditrak' ? `${app.url}/labels` : '/' };
    const url = new URL(`${app.url}/link/authorize`);
    url.search = new URLSearchParams({
      client_id: app.clientId,
      redirect_uri: `${baseUrl}/link/${app.id}/callback`,
      state,
      code_challenge: generators.codeChallenge(code_verifier),
      code_challenge_method: 'S256',
      scope: app.scopes.join(' '),
      subject: u.sub,
      issuer: u.iss,
    }).toString();
    res.redirect(url.toString());
  });

  r.get('/link/:app/callback', async (req, res) => {
    const app = getApp(req.params.app);
    const pending = req.session.link;
    req.session.link = null;
    if (!app || !pending || pending.app !== app.id || !safeEqual(req.query.state, pending.state)) {
      return res.status(400).send(pageFor('Link failed', 'This link attempt has expired or did not start here. Try again.'));
    }
    if (req.query.error) {
      return res.send(pageFor('Not linked', `You didn't link ${esc(app.name)}. Nothing was changed.`, pending.returnTo));
    }
    const u = req.session.user;
    try {
      const { res: r2, json } = await postToApp(app, '/api/v1/link/token', {
        client_id: app.clientId,
        grant_type: 'authorization_code',
        code: String(req.query.code || ''),
        redirect_uri: `${baseUrl}/link/${app.id}/callback`,
        code_verifier: pending.code_verifier,
      });
      if (!r2.ok || !json?.access_token) {
        const why = json?.error === 'invalid_client'
          ? `${app.name} did not accept this server's link secret. Check that MEDITRAK_LINK_SECRET matches LABELS_LINK_SECRET.`
          : json?.error ? `${app.name} refused the link (${esc(json.error)}). Try again.` : explainStatus(app, r2.status);
        return res.status(502).send(pageFor('Link failed', why, pending.returnTo));
      }
      // Belt and braces: the account Meditrak linked must be this myHearth user.
      if (json.subject !== u.sub) {
        await postToApp(app, '/api/v1/link/revoke', { client_id: app.clientId, token: json.access_token }).catch(() => {});
        return res.status(409).send(pageFor('Link refused', `${esc(app.name)} linked a different ${esc(PROVIDER_NAME)} account, so the link was cancelled.`, pending.returnTo));
      }
      setLink(u.sub, app.id, {
        token: json.access_token,
        scopes: String(json.scope || '').split(' ').filter(Boolean),
        person: json.person || null,
      }, { email: u.email, name: u.name });
      console.log(`[apps] ${u.email || u.sub} linked ${app.name}`);
      res.redirect(pending.returnTo === '/' ? '/?linked=' + app.id : pending.returnTo);
    } catch (err) {
      console.warn(`[apps] linking ${app.name} failed: ${err.message}`);
      res.status(502).send(pageFor('Link failed', `Could not reach ${esc(app.name)} to finish linking. Try again.`, pending.returnTo));
    }
  });
  return r;
}

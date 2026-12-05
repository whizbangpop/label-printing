import { fetchAsUser, getApp, linkingAvailable } from './apps.js';
import { getLink } from './state.js';

// Reads medication lists from Meditrak's read-only API and turns them into
// rows for a label (time, medication, dose). Nothing is stored here: the
// list is fetched when someone clicks "Load from Meditrak".
//
// The signed-in person's own list comes through their Meditrak link (see
// apps.js). The shared keys below are the older setup and still work:
//
//   MEDITRAK_URL                      e.g. https://meditrak.hendonet.xyz
//   MEDITRAK_TOKENS                   one or more Meditrak API keys, comma separated
//                                     (one per person; create them on Meditrak's Profile page)
//   MEDITRAK_CF_ACCESS_CLIENT_ID      Cloudflare Access service token, if Meditrak
//   MEDITRAK_CF_ACCESS_CLIENT_SECRET  is behind Cloudflare Access

const BASE = (process.env.MEDITRAK_URL || '').trim().replace(/\/+$/, '');
const TOKENS = (process.env.MEDITRAK_TOKENS || '').split(',').map((t) => t.trim()).filter(Boolean);
const CF_ID = (process.env.MEDITRAK_CF_ACCESS_CLIENT_ID || '').trim();
const CF_SECRET = (process.env.MEDITRAK_CF_ACCESS_CLIENT_SECRET || '').trim();

export const meditrakConfigured = Boolean(BASE && TOKENS.length);

function explain(status) {
  if (status >= 300 && status < 400) {
    return 'Cloudflare Access redirected the request to a login page. Check MEDITRAK_CF_ACCESS_CLIENT_ID/SECRET and that the Meditrak /api Access application uses a Service Auth policy.';
  }
  if (status === 401) return 'Meditrak rejected the API key. It may have been revoked; create a new one on the Meditrak Profile page.';
  if (status === 403) return 'Cloudflare Access refused the service token.';
  if (status === 404) return 'Meditrak has no API at that address. Check MEDITRAK_URL and that Meditrak is up to date.';
  return `Meditrak responded with HTTP ${status}.`;
}

async function fetchOne(token) {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  if (CF_ID) {
    headers['CF-Access-Client-Id'] = CF_ID;
    headers['CF-Access-Client-Secret'] = CF_SECRET;
  }
  const res = await fetch(`${BASE}/api/v1/medications`, {
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(explain(res.status));
  if (!(res.headers.get('content-type') || '').includes('application/json')) {
    throw new Error('Meditrak returned a web page instead of data. Cloudflare Access may be showing its login page.');
  }
  return res.json();
}

const hhmm = (t) => String(t).replace(':', '').padStart(4, '0');

function qualifier(s) {
  if (s.frequency === 'weekly' && s.days?.length) return ` (${s.days.join(',\u00a0')})`;
  if (s.frequency === 'every_n_days' && s.interval_days > 1) return ` (every\u00a0${s.interval_days}\u00a0days)`;
  if (s.frequency === 'as_needed') return ' (as\u00a0needed)';
  return '';
}

const num = (n) => String(Number(Number(n).toFixed(3)));

/** The dose for the Dose column: "1000 mg (2 tablets)", "20 mg (1 capsule)", "125 mg (0.5 ml)". */
// Non-breaking spaces keep "1000 mg" and "(2 tablets)" whole on the label,
// so a long dose wraps only before the bracket.
const NB = '\u00a0';
export function doseLabel(m, dose) {
  if (dose === null || dose === undefined || !(m.strength > 0)) return dose ? `${num(dose)}${NB}${m.strength_unit}` : '';
  const amount = `${num(dose)}${NB}${m.strength_unit}`;
  if (m.form === 'vial') return `${amount} (${num(dose / m.strength)}${NB}ml)`;
  const count = dose / m.strength;
  return `${amount} (${num(count)}${NB}${m.form}${count === 1 ? '' : 's'})`;
}

/** One row per scheduled time; as-needed and unscheduled medicines get one row with no time. */
export function toEntries(data) {
  const entries = [];
  for (const m of data.medications || []) {
    const notes = [m.instructions];
    if (!m.schedules?.length) {
      entries.push({ time: '', medication: m.name, dose: doseLabel(m, m.default_dose), note: 'No schedule', notes: notes.filter(Boolean), medName: m.name, timed: false });
      continue;
    }
    for (const s of m.schedules) {
      const n = [...notes, s.notes].filter(Boolean);
      const times = s.times?.length ? s.times : [''];
      for (const t of times) {
        entries.push({
          time: t ? hhmm(t) : '',
          medication: m.name + qualifier(s),
          dose: doseLabel(m, s.dose),
          note: s.description,
          notes: n,
          medName: m.name,
          timed: Boolean(t),
        });
      }
    }
  }
  entries.sort((a, b) => (a.timed !== b.timed ? (a.timed ? -1 : 1) : a.time.localeCompare(b.time) || a.medication.localeCompare(b.medication)));
  return entries.map((e, i) => ({ ...e, key: String(i) }));
}

function describeFailure(err) {
  if (err?.name === 'TimeoutError') return 'Meditrak did not respond within 10 seconds.';
  const code = err?.cause?.code;
  if (code === 'ECONNREFUSED') return `Could not connect to ${BASE} (connection refused). Is Meditrak running?`;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `Could not find ${BASE} (DNS lookup failed). Check MEDITRAK_URL.`;
  if (code && /CERT|SSL|TLS/.test(code)) return `Could not make a secure connection to ${BASE} (${code}).`;
  if (code) return `Could not connect to ${BASE} (${code}).`;
  return err?.message || 'Unknown error';
}

/** The signed-in person's own list through their link, as { person, error, link }. */
async function fetchLinked(subject) {
  if (!linkingAvailable('meditrak')) return { link: null };
  const app = getApp('meditrak');
  const link = { available: true, linked: false, connectUrl: '/link/meditrak' };
  const stored = subject ? getLink(subject, 'meditrak') : null;
  if (!stored) return { link };
  Object.assign(link, { linked: true, person: stored.person?.name || null, linkedAt: stored.linkedAt });
  try {
    const { json } = await fetchAsUser(app, subject, '/api/v1/medications');
    return { link, person: { id: 'me', name: json.person?.name || stored.person?.name || 'Me', linked: true, entries: toEntries(json) } };
  } catch (err) {
    if (err.unlinked) link.linked = false;
    const reason = err.unlinked || err.status ? err.message : describeFailure(err);
    console.warn(`[meditrak] linked list: ${reason}`);
    return { link, error: `Your Meditrak: ${reason}` };
  }
}

/** Every available person's list. A failure for one person doesn't hide the others. */
export async function fetchPeople(subject) {
  const mine = await fetchLinked(subject);
  const results = await Promise.allSettled(TOKENS.map(fetchOne));
  const people = mine.person ? [mine.person] : [];
  const errors = mine.error ? [mine.error] : [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      people.push({ id: String(i), name: r.value.person?.name || `Person ${i + 1}`, entries: toEntries(r.value) });
    } else {
      const reason = describeFailure(r.reason);
      console.warn(`[meditrak] key #${i + 1}: ${reason}`); // never log medication data
      errors.push(`Key #${i + 1}: ${reason}`);
    }
  });
  return { people, errors, link: mine.link };
}

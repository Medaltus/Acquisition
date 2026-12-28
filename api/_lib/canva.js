/**
 * api/_lib/canva.js
 *
 * Small Canva Connect API client, used to build discovery-call decks from the tagged template.
 *
 * Auth: Canva only offers OAuth (authorization code + PKCE) with a client ID and secret from the
 * Canva Developer Portal, kept in Vercel as CANVA_CLIENT_ID and CANVA_CLIENT_SECRET. Connect once with
 * /api/canva-connect; the tokens are kept encrypted on the Settings tab. Canva refresh tokens can be
 * used only once, so every refresh saves the new one straight away.
 */
import { getSetting, setSetting } from './settings.js';
import { sleep } from './util.js';

export const API = 'https://api.canva.com/rest/v1';
export const AUTHORIZE_URL = 'https://www.canva.com/api/oauth/authorize';
export const TOKEN_KEY = 'canva_oauth';
export const SCOPES = [
  'design:content:read', 'design:content:write', 'design:meta:read',
  'brandtemplate:meta:read', 'brandtemplate:content:read', 'folder:read', 'folder:write',
].join(' ');

/** "Medaltus.com Discovery Calls" folder in Canva, where new decks are saved. */
export const DECK_FOLDER_ID = 'FAHducMhsLE';
/** Brand Template the decks are filled from (found by name), and the tagged design used until it is published. */
export const TEMPLATE_NAME = /discovery call autofill/i;
export const TEMPLATE_DESIGN_ID = 'DAHfBlSN2RA';

export function clientCreds() {
  const id = (process.env.CANVA_CLIENT_ID || '').trim(), secret = (process.env.CANVA_CLIENT_SECRET || '').trim();
  if (!id || !secret) throw new Error('CANVA_CLIENT_ID and CANVA_CLIENT_SECRET are not set in Vercel yet.');
  return { id, secret, basic: Buffer.from(`${id}:${secret}`).toString('base64') };
}

/** POST to Canva's token endpoint (authorization code or refresh token). */
export async function tokenRequest(params) {
  const { basic } = clientCreds();
  const r = await fetch(`${API}/oauth/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok && !!data.access_token, status: r.status, data };
}

export const tokenRecord = (data, prev = {}) => ({
  ...prev, access_token: data.access_token, refresh_token: data.refresh_token || prev.refresh_token || '',
  expires_at: Date.now() + (Number(data.expires_in) || 14400) * 1000,
  connected_at: prev.connected_at || new Date().toISOString(),
});

let cached = null;
async function accessToken(force = false) {
  cached = await getSetting(TOKEN_KEY);   // always re-read: another run may have rotated the refresh token
  if (!cached?.refresh_token && !cached?.access_token) throw new Error('Canva is not connected. Open /api/canva-connect to connect it.');
  if (!force && cached.access_token && Date.now() < (cached.expires_at || 0) - 120000) return cached.access_token;
  if (!cached.refresh_token) throw new Error('The Canva connection expired. Open /api/canva-connect to reconnect.');
  const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: cached.refresh_token });
  if (!t.ok) throw new Error(`The Canva sign-in expired (${t.data.error || t.status}). Open /api/canva-connect to reconnect.`);
  cached = tokenRecord(t.data, cached);
  await setSetting(TOKEN_KEY, cached);
  return cached.access_token;
}

/** True once /api/canva-connect has been completed. */
export async function canvaReady() {
  try { const c = await getSetting(TOKEN_KEY); return !!(c?.refresh_token || c?.access_token); } catch { return false; }
}

/** Call the Canva API. Retries once with a fresh token on 401. */
export async function canva(path, { method = 'GET', body } = {}, retried = false) {
  const token = await accessToken(retried);
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401 && !retried) return canva(path, { method, body }, true);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Canva ${method} ${path.split('?')[0]} failed (${r.status}): ${data.message || data.code || 'no detail'}`);
  return data;
}

/** The deck source: the published Brand Template if there is one, else the tagged design. */
export async function deckSource() {
  try {
    const list = await canva(`/brand-templates?${new URLSearchParams({ query: 'Discovery Call Autofill', dataset: 'non_empty' })}`);
    const t = (list.items || []).find(x => TEMPLATE_NAME.test(x.title || ''));
    if (t) {
      const ds = await canva(`/brand-templates/${t.id}/dataset`);
      return { type: 'create_from_brand_template', brand_template_id: t.id, fields: Object.keys(ds.dataset || {}) };
    }
  } catch { /* fall back to the tagged design */ }
  const ds = await canva(`/designs/${TEMPLATE_DESIGN_ID}/dataset`).catch(() => ({}));
  return { type: 'create_from_design', design_id: TEMPLATE_DESIGN_ID, fields: Object.keys(ds.dataset || {}) };
}

/** Fill the template with { field: text } and wait for the new design (up to ~50s). */
export async function autofillDeck(values, title) {
  const src = await deckSource();
  if (!src.fields.length) throw new Error('The Canva template has no data fields tagged yet.');
  const data = Object.fromEntries(Object.entries(values)
    .filter(([k, v]) => src.fields.includes(k) && String(v ?? '').trim())
    .map(([k, v]) => [k, { type: 'text', text: String(v) }]));
  const { type, brand_template_id, design_id } = src;
  let { job } = await canva('/autofills', { method: 'POST',
    body: { type, ...(brand_template_id ? { brand_template_id } : { design_id }), title: title.slice(0, 255), data } });
  for (let i = 0; job.status === 'in_progress' && i < 25; i++) {
    await sleep(2000);
    ({ job } = await canva(`/autofills/${job.id}`));
  }
  if (job.status !== 'success') throw new Error(job.error?.message || (job.status === 'in_progress' ? 'Canva is still building the deck. Try again in a minute.' : 'Canva could not build the deck.'));
  const design = job.result.design;
  await canva('/folders/move', { method: 'POST', body: { item_id: design.id, to_folder_id: DECK_FOLDER_ID } }).catch(() => {});
  return { id: design.id, edit_url: design.urls?.edit_url || design.url, view_url: design.urls?.view_url || '',
    unfilled: src.fields.filter(f => !(f in data)) };
}

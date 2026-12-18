/**
 * api/_lib/website.js
 *
 * Shared helpers for the medaltus.com website tracking jobs: Google auth (Sheets, GA4, Search Console),
 * the eleven tracking sheets, source grouping, the spam settings and the sync log.
 * Env: GOOGLE_CLIENT_EMAIL, GOOGLE_PRIVATE_KEY (the scanner's service account; no new keys)
 */
import crypto from 'node:crypto';

/** Each data set lives in its own Google Sheet. The jobs always use the first tab of each file. */
export const FILES = {
  TRAFFIC_DAILY: '1qq3liuowX5a4eCUxH8Ag20xc42znL4xI96Lqeis6BJI',
  TRAFFIC_SOURCES: '14Nnbw2jfvWk1V9jtn7Lf6yHDRgkQsYyzYXtFAhYWqts',
  LANDING_PAGES: '1R2-rlZvzQqJUb7e0iztVIqczXpJVydIfiM1oikUV-V8',
  ADS_CAMPAIGNS: '1oe2gntRRQT9UTQ3BV8HPqwaFYeDjm2vKTmmTVks2U7Q',
  ADS_SEARCH_TERMS: '1KttCQp7fx_sJzxvOPMcBNQL_a_7ABiOoeNYY3ohezGw',
  SEO_QUERIES: '1yn5hrMjvaBXgKATFi9IUemDzQQocrvOOENHyzv8nTN8',
  SEO_WEEKLY: '1Ab1CFZ31NVf4GQPtVJvNDny-AFsSRvGdDJOmrYejMvc',   // one row per week: site totals, top searches, top pages
  VISITS: '1TiY6SzokVT_c4BmN32ajvCotYinm0eYPCbEwHI0xn9w',
  LEADS: '1d8VwWiEto1myo65s9CLN5eo_cnx0jYj_oB8P8k_3wWA',
  SETTINGS: '1A9PyP33REhJgTrj0mJiCwFBOFIhVkEzmAH6ExGgq9Lg',
  SYNC_LOG: '1CGcKe2bb-cMNIkqdCH3KhVazR2_4jB8vDiU6NJxgKAE',
};

export const GA4_PROPERTY = '494499647';
export const GSC_SITE = 'sc-domain:medaltus.com';

/** Countries where tracking waits for "Accept all" (matches the cookie bar's region list). */
export const CONSENT_FIRST = ['AT','BE','BG','HR','CY','CZ','DK','EE','FI','FR','DE','GR','HU','IS','IE','IT','LV','LI','LT','LU','MT','NL','NO','PL','PT','RO','SK','SI','ES','SE','GB','CH'];

const SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/analytics.readonly',
  'https://www.googleapis.com/auth/webmasters.readonly',
].join(' ');

let tokenCache = { token: null, exp: 0 };
const b64url = s => Buffer.from(s).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

export async function googleToken() {
  const now = Math.floor(Date.now() / 1000);
  if (tokenCache.token && now < tokenCache.exp - 60) return tokenCache.token;
  const email = (process.env.GOOGLE_CLIENT_EMAIL || '').trim();
  const key = (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  if (!email || !key) throw new Error('Missing GOOGLE_CLIENT_EMAIL or GOOGLE_PRIVATE_KEY env var');
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({ iss: email, scope: SCOPES, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = crypto.createSign('RSA-SHA256').update(`${head}.${claim}`).sign(key);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${b64url(sig)}` }),
  });
  if (!res.ok) throw new Error(`Google auth failed ${res.status}: ${await res.text()}`);
  const data = await res.json();
  tokenCache = { token: data.access_token, exp: now + (data.expires_in || 3600) };
  return tokenCache.token;
}

/** Authorized Google API call with retries on rate limits and server errors. */
export async function gcall(url, options = {}) {
  const token = await googleToken();
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(url, { ...options, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(options.headers || {}) } });
    if (res.ok) return res.status === 204 ? {} : res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await new Promise(r => setTimeout(r, 1500 * attempt)); continue; }
    throw new Error(`${res.status} on ${url.split('?')[0]}: ${(await res.text()).slice(0, 400)}`);
  }
}

/* ---------- Sheets: one file = one data set, always its first tab ---------- */

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const tabCache = {};

async function firstTab(fileId) {
  if (tabCache[fileId]) return tabCache[fileId];
  const meta = await gcall(`${SHEETS}/${fileId}?fields=sheets.properties(sheetId,title)`);
  const p = meta.sheets?.[0]?.properties;
  if (!p) throw new Error(`Sheet ${fileId} has no tabs`);
  tabCache[fileId] = { title: p.title, sheetId: p.sheetId };
  return tabCache[fileId];
}
const range = (title, a1) => encodeURIComponent(`'${title}'!${a1}`);

/** Returns { headers, rows }, rows as objects keyed by header with _row = sheet row number. */
export async function readFile(fileId) {
  const { title } = await firstTab(fileId);
  const data = await gcall(`${SHEETS}/${fileId}/values/${range(title, 'A1:ZZ')}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`);
  const values = data.values || [];
  const headers = (values[0] || []).map(h => String(h).trim());
  const rows = values.slice(1).map((r, i) => {
    const o = { _row: i + 2 };
    headers.forEach((h, j) => { if (h) o[h] = r[j] ?? ''; });
    return o;
  }).filter(o => headers.some(h => h && o[h] !== ''));
  return { headers, rows, values };
}

/** Header row only (cheap: doesn't read the data). */
export async function readHeaders(fileId) {
  const { title } = await firstTab(fileId);
  const data = await gcall(`${SHEETS}/${fileId}/values/${range(title, '1:1')}`);
  return (data.values?.[0] || []).map(h => String(h).trim());
}

function toValues(headers, objects) {
  return objects.map(o => headers.map(h => (o[h] === undefined || o[h] === null ? '' : o[h])));
}

export async function appendFile(fileId, headers, objects) {
  if (!objects.length) return 0;
  const { title } = await firstTab(fileId);
  for (let i = 0; i < objects.length; i += 1000) {
    await gcall(`${SHEETS}/${fileId}/values/${range(title, 'A1')}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
      method: 'POST', body: JSON.stringify({ values: toValues(headers, objects.slice(i, i + 1000)) }),
    });
  }
  return objects.length;
}

/** Replace every data row (headers stay). Used by the daily jobs, which rewrite the dates they pull. */
export async function rewriteFile(fileId, headers, objects) {
  const { title } = await firstTab(fileId);
  await gcall(`${SHEETS}/${fileId}/values/${range(title, 'A2:ZZ')}:clear`, { method: 'POST', body: '{}' });
  if (!objects.length) return 0;
  const values = toValues(headers, objects);
  for (let i = 0; i < values.length; i += 5000) {
    await gcall(`${SHEETS}/${fileId}/values/${range(title, `A${i + 2}`)}?valueInputOption=RAW`, {
      method: 'PUT', body: JSON.stringify({ values: values.slice(i, i + 5000) }),
    });
  }
  return objects.length;
}

/** Keep rows whose date is outside the pulled dates, add the fresh rows, sort by date. */
export async function replaceDates(fileId, dates, freshRows, sortKey) {
  const { headers, rows } = await readFile(fileId);
  if (!headers.length) throw new Error(`Sheet ${fileId} has no header row`);
  const pulled = new Set(dates);
  const kept = rows.filter(r => !pulled.has(String(r.date)));
  const all = [...kept, ...freshRows].sort((a, b) => String(a.date).localeCompare(String(b.date)) || (Number(b[sortKey]) || 0) - (Number(a[sortKey]) || 0));
  await rewriteFile(fileId, headers, all);
  return freshRows.length;
}

/** Add any missing header names to the end of the header row. Returns the full header list. */
export async function ensureColumns(fileId, headers, names) {
  const missing = names.filter(n => !headers.includes(n));
  if (!missing.length) return headers;
  const { title } = await firstTab(fileId);
  const col = i => { let n = i + 1, out = ''; while (n > 0) { const m = (n - 1) % 26; out = String.fromCharCode(65 + m) + out; n = Math.floor((n - 1) / 26); } return out; };
  await gcall(`${SHEETS}/${fileId}/values/${range(title, `${col(headers.length)}1`)}?valueInputOption=RAW`, {
    method: 'PUT', body: JSON.stringify({ values: [missing] }),
  });
  return [...headers, ...missing];
}

/** Update named cells on many rows in one call. updates = [{ row: 5, data: { review: 'spam', reviewed_at: '...' } }] */
export async function updateRows(fileId, headers, updates) {
  const { title } = await firstTab(fileId);
  const col = i => { let n = i + 1, out = ''; while (n > 0) { const m = (n - 1) % 26; out = String.fromCharCode(65 + m) + out; n = Math.floor((n - 1) / 26); } return out; };
  const data = updates.flatMap(u => Object.entries(u.data).map(([k, v]) => {
    const i = headers.indexOf(k);
    if (i < 0) throw new Error(`Leads sheet is missing the column "${k}"`);
    return { range: `'${title}'!${col(i)}${u.row}`, values: [[v ?? '']] };
  }));
  for (let i = 0; i < data.length; i += 1000) {
    await gcall(`${SHEETS}/${fileId}/values:batchUpdate`, { method: 'POST', body: JSON.stringify({ valueInputOption: 'RAW', data: data.slice(i, i + 1000) }) });
  }
}

export async function logSync(job, status, rowsWritten, message = '') {
  try {
    const { headers } = await readFile(FILES.SYNC_LOG);
    await appendFile(FILES.SYNC_LOG, headers.length ? headers : ['run_at', 'job', 'status', 'rows_written', 'message'], [{
      run_at: new Date().toISOString(), job, status, rows_written: rowsWritten, message: String(message).slice(0, 500),
    }]);
  } catch (e) { console.error('Sync Log write failed:', e.message); }
}

/* ---------- Settings (spam rules) ---------- */

const DEFAULT_SETTINGS = {
  spam_threshold: 50, review_threshold: 25,
  weight_no_prior_pages: 30, weight_fast_fill_under_sec: 25, fast_fill_seconds: 5,
  weight_repeat_ip_24h: 20, weight_gibberish_text: 25, weight_throwaway_email: 30, weight_outside_market: 15,
  allowed_countries: 'US,CA',
  throwaway_domains: 'mailinator.com,guerrillamail.com,10minutemail.com,tempmail.com,yopmail.com,sharklasers.com,trashmail.com',
};

/** Reads the Settings sheet. Also copes with the whole block pasted into one cell. Missing values use the defaults. */
export async function loadSettings() {
  const s = { ...DEFAULT_SETTINGS };
  try {
    const { values } = await readFile(FILES.SETTINGS);
    let pairs = values.map(r => [String(r[0] ?? '').trim(), String(r[1] ?? '').trim()]);
    if (pairs.length && /\n/.test(pairs[0][0])) pairs = pairs[0][0].split(/\r?\n/).map(l => l.split('\t').map(x => x.trim()));
    for (const [k, v] of pairs) {
      if (!k || k === 'setting' || v === undefined || v === '') continue;
      s[k] = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
    }
  } catch (e) { console.error('Settings read failed, using defaults:', e.message); }
  s.allowed = String(s.allowed_countries).toUpperCase().split(/[\s,]+/).filter(Boolean);
  s.throwaway = String(s.throwaway_domains).toLowerCase().split(/[\s,]+/).filter(Boolean);
  return s;
}

/* ---------- Source grouping (same rules for GA4 rows and tracker visits) ---------- */

const AI = /chatgpt|openai|perplexity|gemini\.google|bard\.google|copilot|claude\.ai|anthropic|you\.com|phind|meta\.ai|deepseek|grok|mistral/i;
const SOCIAL = /facebook|instagram|fb\.com|t\.co$|twitter|x\.com|youtube|tiktok|pinterest|reddit/i;
const SEARCH = /bing|duckduckgo|yahoo|ecosia|brave|baidu|yandex/i;

export function sourceGroup(source = '', medium = '', opts = {}) {
  const s = String(source).toLowerCase().trim(), m = String(medium).toLowerCase().trim();
  if (opts.gclid || (/google/.test(s) && /cpc|ppc|paid/.test(m))) return 'Google Ads';
  if (AI.test(s)) return 'AI assistant';
  if (/linkedin|lnkd\.in/.test(s)) return 'LinkedIn';
  if (/^google/.test(s) && (m === 'organic' || m === '' || m === 'referral')) return 'Google organic';
  if (/cpc|ppc|paid|display/.test(m)) return 'Other paid';
  if (m === 'email' || /hubspot|hs_email|mailchimp|klaviyo/.test(s)) return 'Email';
  if (SEARCH.test(s) && (m === 'organic' || m === '' || m === 'referral')) return 'Other search';
  if (SOCIAL.test(s) || m === 'social') return 'Social';
  if (s === '(direct)' || s === 'direct' || s === '') return 'Direct';
  if (m === 'referral') return 'Referral';
  return 'Other';
}

/** Turns a visit's referrer + UTMs into source and medium, the way GA4 would. */
export function visitSource(referrer, utmSource, utmMedium) {
  if (utmSource) return { source: utmSource, medium: utmMedium || '' };
  if (!referrer) return { source: '(direct)', medium: '(none)' };
  let host = '';
  try { host = new URL(referrer).hostname.replace(/^www\./, ''); } catch { return { source: '(direct)', medium: '(none)' }; }
  if (/medaltus\.com$/.test(host)) return { source: '(direct)', medium: '(none)' };
  if (/^google\./.test(host) || SEARCH.test(host)) return { source: host.split('.')[0], medium: 'organic' };
  return { source: host, medium: 'referral' };
}

/* ---------- Small shared bits ---------- */

export const isoDate = d => d.toISOString().slice(0, 10);
export function daysAgo(n) { const d = new Date(); d.setUTCDate(d.getUTCDate() - n); return isoDate(d); }
export function dateList(fromDaysAgo, toDaysAgo) {
  const out = [];
  for (let n = fromDaysAgo; n >= toDaysAgo; n--) out.push(daysAgo(n));
  return out;
}
export const num = v => Number(v) || 0;
export const round = (v, p = 2) => Math.round(num(v) * 10 ** p) / 10 ** p;

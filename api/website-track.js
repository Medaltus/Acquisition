/**
 * api/website-track.js
 *
 * Public collector for the medaltus.com page tracker (site footer code). Two kinds of message:
 *   view - one page view, added to Visits
 *   lead - a form submission: joined to the visitor's page history, scored for spam, added to Leads
 * Only accepts calls from medaltus.com. Drops bots. Honors the cookie bar: nothing is sent after
 * "Reject", and visitors in the consent-first countries are only stored after "Accept all".
 * Form submissions are always stored: giving us an email is the consent.
 * It never touches the form itself; Webflow still sends every submission to HubSpot and email.
 */
import crypto from 'node:crypto';
import { isFreeMail } from './_lib/inbound.js';
import {
  FILES, CONSENT_FIRST, readFile, readHeaders, appendFile, ensureColumns, loadSettings, sourceGroup, visitSource,
} from './_lib/website.js';

const BOT = /bot|crawl|spider|slurp|headless|lighthouse|pingdom|uptime|monitor|preview|facebookexternalhit|python|curl|wget|axios|node-fetch/i;
const clip = (v, n = 300) => String(v ?? '').slice(0, n);

function cors(req, res) {
  const origin = req.headers.origin || '';
  if (/^https:\/\/([a-z0-9-]+\.)?medaltus\.com$/.test(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function fromSite(req) {
  const src = req.headers.origin || req.headers.referer || '';
  return /^https:\/\/([a-z0-9-]+\.)?medaltus\.com(\/|$)/.test(src);
}

function device(ua) {
  if (/ipad|tablet|kindle|silk/i.test(ua)) return 'tablet';
  if (/mobi|iphone|android/i.test(ua)) return 'mobile';
  return 'desktop';
}

function ipHash(req) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.headers['x-real-ip'] || '';
  if (!ip) return '';
  return crypto.createHash('sha256').update(`${ip}|${process.env.GOOGLE_CLIENT_EMAIL || 'medaltus'}`).digest('hex').slice(0, 16);
}

/** Referring website as a bare host ("google.com"); blank for direct visits and our own pages. */
function refHost(url) {
  try { const h = new URL(url).hostname.replace(/^www\./, ''); return /medaltus\.com$/.test(h) ? '' : h; } catch { return ''; }
}

/** Picks name, email, company and message out of whatever fields the form has. */
function readFields(fields = {}) {
  const out = { name: '', email: '', company: '', message: '' };
  let first = '', last = '';
  const texts = [];
  for (const [rawKey, rawVal] of Object.entries(fields)) {
    const k = rawKey.toLowerCase(), v = clip(rawVal, 2000).trim();
    if (!v) continue;
    if (!out.email && (/e-?mail/.test(k) || /@/.test(v))) out.email = v.toLowerCase();
    else if (/first/.test(k) && /name/.test(k)) first = v;
    else if (/last/.test(k) && /name/.test(k)) last = v;
    else if (!out.company && /company|brand|business|organi[sz]ation/.test(k)) out.company = v;
    else if (!out.name && /name/.test(k)) out.name = v;
    else if (!out.message && /message|comment|note|help|detail|question|tell|describe/.test(k)) out.message = v;
    else texts.push(v);
  }
  if (!out.name) out.name = [first, last].filter(Boolean).join(' ');
  if (!out.message && texts.length) out.message = texts.sort((a, b) => b.length - a.length)[0];
  return out;
}

/** Random keyboard text, e.g. "xkqzvbn", "aSdKjHqWeR", "hjsdfkjhsdfk". */
function looksGibberish(...parts) {
  const words = parts.join(' ').split(/\s+/).filter(w => /^[a-z]{5,}$/i.test(w));
  return words.some(w =>
    !/[aeiouy]/i.test(w) ||
    /[bcdfghjklmnpqrstvwxz]{5,}/i.test(w) ||
    (w.length >= 8 && (w.match(/[a-z][A-Z]|[A-Z][a-z]/g) || []).length >= 5));
}

/** Score a lead. Returns { score, reasons, status }. */
export function scoreLead(lead, s, recentLeads) {
  let score = 0; const reasons = [];
  const hit = (weight, why) => { score += Number(weight) || 0; reasons.push(why); };
  if (lead.pages_viewed === 0 || (lead.pages_viewed <= 1 && lead.time_on_site_sec < 15)) hit(s.weight_no_prior_pages, 'No pages viewed before the form');
  if (lead.fill_sec !== '' && lead.fill_sec !== null && Number(lead.fill_sec) < Number(s.fast_fill_seconds)) hit(s.weight_fast_fill_under_sec, `Form filled in ${lead.fill_sec}s`);
  if (lead.ip_hash) {
    const dayAgo = Date.now() - 864e5;
    const repeats = recentLeads.filter(r => r.ip_hash === lead.ip_hash && Date.parse(r.submitted_at) > dayAgo).length;
    if (repeats) hit(s.weight_repeat_ip_24h, `${repeats + 1} submissions from one IP in 24h`);
  }
  if (looksGibberish(lead.name, lead.company, lead.message)) hit(s.weight_gibberish_text, 'Gibberish text');
  if (lead.email && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(lead.email)) hit(s.weight_gibberish_text, 'Invalid email address');
  const domain = (lead.email.split('@')[1] || '').toLowerCase();
  if (domain && s.throwaway.includes(domain)) hit(s.weight_throwaway_email, `Throwaway email (${domain})`);
  if (lead.country && s.allowed.length && !s.allowed.includes(lead.country)) hit(s.weight_outside_market, `Outside market (${lead.country})`);
  let status = score >= s.spam_threshold ? 'Spam' : score >= s.review_threshold ? 'Review' : 'Lead';
  // Outside our market, a personal email and no company website: hold it for a person to check before it counts as a lead
  const outside = lead.country && s.allowed.length && !s.allowed.includes(lead.country);
  const hasSite = /[a-z0-9-]+\.[a-z]{2,}/i.test(String(lead.company || '')) || !isFreeMail(lead.email);
  if (status === 'Lead' && outside && isFreeMail(lead.email) && !hasSite) { status = 'Review'; reasons.push('Outside market with a personal email and no website'); }
  return { score, reasons, status };
}

/** Joins a lead to its page history from Visits. */
export function buildHistory(visits, visitorId, sessionId, submittedAt) {
  const mine = visits.filter(v => v.visitor_id === visitorId && Date.parse(v.timestamp) <= Date.parse(submittedAt) + 5000)
    .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
  const session = mine.filter(v => v.session_id === sessionId);
  const entry = session[0] || mine[0] || null;
  const history = mine.slice(-60).map(v => `${String(v.timestamp).slice(0, 16).replace('T', ' ')} ${v.page_path}`).join(' → ');
  const first = mine[0] ? Date.parse(mine[0].timestamp) : Date.parse(submittedAt);
  const sessionStart = session[0] ? Date.parse(session[0].timestamp) : first;
  return { mine, entry, history, timeOnSite: Math.max(0, Math.round((Date.parse(submittedAt) - sessionStart) / 1000)) };
}

export default async function handler(req, res) {
  cors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(200).json({ ok: true, note: 'Tracker endpoint is live.' });
  if (!fromSite(req)) return res.status(403).json({ ok: false });

  const ua = String(req.headers['user-agent'] || '');
  if (BOT.test(ua)) return res.status(200).json({ ok: true, stored: false });

  let b = req.body;
  try { if (typeof b === 'string') b = JSON.parse(b || '{}'); } catch { return res.status(400).json({ ok: false }); }
  b = b || {};

  const country = String(req.headers['x-vercel-ip-country'] || '').toUpperCase();
  const consent = b.consent === 'accepted' ? 'accepted' : 'none';
  // Page views honor the cookie bar. A form submission is always recorded: someone who hands us their
  // email is asking us to contact them, so the submission itself is the consent.
  if (b.t !== 'lead') {
    if (b.consent === 'rejected') return res.status(200).json({ ok: true, stored: false });
    if (consent !== 'accepted' && CONSENT_FIRST.includes(country)) return res.status(200).json({ ok: true, stored: false, drop: true });
  }

  const vid = clip(b.vid, 40), sid = clip(b.sid, 40);
  if (!/^[a-z0-9-]{8,40}$/i.test(vid) || !/^[a-z0-9-]{8,40}$/i.test(sid)) return res.status(400).json({ ok: false });
  const now = new Date().toISOString();

  try {
    if (b.t === 'view') {
      // gclid: Google's ad click ID, kept so a lead can be matched to the keyword it clicked
      const headers = typeof b.gclid === 'string' && b.gclid ? await ensureColumns(FILES.VISITS, await readHeaders(FILES.VISITS), ['gclid']) : await readHeaders(FILES.VISITS);
      await appendFile(FILES.VISITS, headers, [{
        timestamp: now, visitor_id: vid, session_id: sid, page_path: clip(b.path, 300) || '/',
        referrer: clip(b.ref, 300), utm_source: clip(b.us, 100), utm_medium: clip(b.um, 100), utm_campaign: clip(b.uc, 150),
        has_gclid: b.gclid ? 'yes' : '', gclid: typeof b.gclid === 'string' ? clip(b.gclid, 200) : '', country, device: device(ua), consent,
      }]);
      return res.status(200).json({ ok: true, stored: true });
    }

    if (b.t === 'lead') {
      const [visits, leads, settings] = await Promise.all([readFile(FILES.VISITS), readFile(FILES.LEADS), loadSettings()]);
      const f = readFields(b.fields);
      let { mine, entry, history, timeOnSite } = buildHistory(visits.rows, vid, sid, now);
      // No stored visits (cookie bar not accepted): use the visit the browser kept for this tab and
      // sent only with the form - where they landed, how they got there, and the pages they read.
      const land = b.land && typeof b.land === 'object' ? b.land : null;
      if (!entry && land) {
        entry = { referrer: clip(land.ref, 300), utm_source: clip(land.us, 100), utm_medium: clip(land.um, 100),
          utm_campaign: clip(land.uc, 150), has_gclid: land.gclid ? 'yes' : '', gclid: typeof land.gclid === 'string' ? clip(land.gclid, 200) : '', page_path: clip(land.path, 300) };
        const pages = Array.isArray(b.hist) ? b.hist.slice(-60) : [];
        mine = pages.length ? pages : [entry];
        history = pages.map(h => `${new Date(Number(h.t) || Date.now()).toISOString().slice(0, 16).replace('T', ' ')} ${clip(h.p, 300)}`).join(' → ');
        if (Number(land.t)) timeOnSite = Math.max(0, Math.round((Date.now() - Number(land.t)) / 1000));
      }
      const src = entry ? visitSource(entry.referrer, entry.utm_source, entry.utm_medium) : visitSource(b.ref, b.us, b.um);
      const gclid = entry ? entry.has_gclid === 'yes' : Boolean(b.gclid);
      const lead = {
        submitted_at: now,
        lead_id: `L${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`,
        visitor_id: vid, form_name: clip(b.form, 120) || 'Website form', page_path: clip(b.path, 300) || '/',
        name: clip(f.name, 150), email: clip(f.email, 200), company: clip(f.company, 200), message: clip(f.message, 1000),
        source_group: sourceGroup(src.source, src.medium, { gclid }), source: src.source, medium: src.medium,
        campaign: entry ? entry.utm_campaign : clip(b.uc, 150), has_gclid: gclid ? 'yes' : '',
        gclid: (entry && entry.gclid) || (typeof b.gclid === 'string' ? clip(b.gclid, 200) : ''),
        landing_page: entry ? entry.page_path : clip(b.path, 300),
        pages_viewed: mine.length, page_history: history, time_on_site_sec: timeOnSite,
        country, ip_hash: ipHash(req), fill_sec: b.fill_sec === undefined ? '' : Math.round(Number(b.fill_sec) || 0),
        referrer: refHost(entry ? entry.referrer : b.ref),
      };
      const sc = scoreLead(lead, settings, leads.rows);
      lead.spam_score = sc.score; lead.spam_reasons = sc.reasons.join('; '); lead.status = sc.status;
      const leadHeaders = lead.gclid ? await ensureColumns(FILES.LEADS, leads.headers, ['gclid']) : leads.headers;
      await appendFile(FILES.LEADS, leadHeaders, [lead]);
      return res.status(200).json({ ok: true, stored: true, status: sc.status });
    }

    return res.status(400).json({ ok: false });
  } catch (e) {
    console.error('website-track failed:', e.message);
    return res.status(500).json({ ok: false });
  }
}
 

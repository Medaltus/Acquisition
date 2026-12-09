/**
 * api/website-cleanup.js
 *
 * Daily cron, two jobs:
 *   1. Trims Visits: page views older than 90 days are removed, except for visitors who became leads
 *      (their history stays so the Leads click-in keeps working).
 *   2. Catches submissions the page tracker never saw (an ad blocker, or a bot posting straight to Webflow). Every submission the scanner's Webflow webhook logged
 *      in the Inbound Log in the last 7 days that has no matching Leads row is added to Leads with
 *      0 pages viewed, then scored like any other lead.
 */
import { isAuthorized } from './_lib/util.js';
import { TABS } from './_lib/schema.js';
import { readTab } from './_lib/sheets.js';
import { FILES, readFile, rewriteFile, appendFile, loadSettings, logSync } from './_lib/website.js';
import { scoreLead } from './website-track.js';

const KEEP_DAYS = 90;
const MATCH_WINDOW_MS = 15 * 60 * 1000;

export default async function handler(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  const out = { visits_removed: 0, leads_added: 0 };
  try {
    const [visits, leads, settings] = await Promise.all([readFile(FILES.VISITS), readFile(FILES.LEADS), loadSettings()]);

    // 1. Trim Visits
    const leadVisitors = new Set(leads.rows.map(r => r.visitor_id).filter(Boolean));
    const cutoff = Date.now() - KEEP_DAYS * 864e5;
    const kept = visits.rows.filter(v => leadVisitors.has(v.visitor_id) || !(Date.parse(v.timestamp) < cutoff));
    out.visits_removed = visits.rows.length - kept.length;
    if (out.visits_removed) await rewriteFile(FILES.VISITS, visits.headers, kept);

    // 2. Submissions the tracker missed
    const inbound = await readTab(TABS.INBOUND).catch(() => ({ rows: [] }));
    const weekAgo = Date.now() - 7 * 864e5;
    const existingIds = new Set(leads.rows.map(r => String(r.lead_id)));
    const added = [];
    for (const r of inbound.rows) {
      const at = Date.parse(r.received_at);
      if (!(at > weekAgo) || /^TEST/i.test(r.outcome || '')) continue;
      const id = `W${r.submission_id || at}`;
      if (existingIds.has(id)) continue;
      const email = String(r.email || '').toLowerCase();
      const seen = leads.rows.some(l => String(l.email).toLowerCase() === email && Math.abs(Date.parse(l.submitted_at) - at) < MATCH_WINDOW_MS);
      if (seen) continue;
      let page = r.page || '';
      try { page = new URL(page).pathname; } catch {}
      const lead = {
        submitted_at: new Date(at).toISOString(), lead_id: id, visitor_id: '', form_name: r.form_name || 'Website form', page_path: page,
        name: r.name || '', email, company: r.brand_text || '', message: '',
        source_group: 'No tracker visit', source: '', medium: '', campaign: '', has_gclid: '', landing_page: '',
        pages_viewed: 0, page_history: '', time_on_site_sec: '', country: '', ip_hash: '', fill_sec: '',
      };
      // Not being tracked is no spam signal on its own (cookie choice or ad blocker); score the rest.
      const sc = scoreLead({ ...lead, pages_viewed: 99, time_on_site_sec: 999 }, settings, []);
      lead.spam_score = sc.score;
      lead.spam_reasons = ['Not tracked (cookie choice, ad blocker, or bot)', ...sc.reasons].join('; ');
      lead.status = sc.status;
      added.push(lead);
      existingIds.add(id);
    }
    out.leads_added = await appendFile(FILES.LEADS, leads.headers, added);

    await logSync('website-cleanup', 'OK', out.leads_added, JSON.stringify(out));
    return res.status(200).json({ ok: true, ...out });
  } catch (e) {
    await logSync('website-cleanup', 'ERROR', 0, e.message);
    return res.status(500).json({ ok: false, error: e.message, ...out });
  }
}

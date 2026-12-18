/**
 * api/website-search-clues.js
 *
 * What a website lead was likely searching when they found us, for the brand page's "How they found us" card.
 * GET ?lead_id=...   (dashboard password, same as the rest of the dashboard)
 *
 * Google Ads lead: the keyword their click matched (when the page tracker kept the ad click ID), plus the
 *   searches that got ad clicks that day, narrowed to the same ad group when we know it.
 * Google organic lead: the Google searches that brought clicks to their landing page that day, from
 *   Search Console. Google never says which search one person typed, so these are likely searches.
 */
import { isDashboardAuthorized } from './_lib/util.js';
import { FILES, GSC_SITE, gcall, readFile } from './_lib/website.js';
import { adsToken, gaql } from './_lib/googleads.js';

const GSC = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(GSC_SITE)}/searchAnalytics/query`;
const SITE_ORIGIN = 'https://www.medaltus.com';

// A calendar date for a moment, in a given time zone (Search Console reports in Pacific time)
const dayIn = (ms, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const cleanPath = p => { const s = String(p || '').split(/[?#]/)[0] || '/'; return s.length > 1 ? s.replace(/\/+$/, '') : s; };
const tidy = s => String(s || '').replace(/_/g, ' ').toLowerCase();

async function organic(lead) {
  const at = Date.parse(lead.submitted_at), date = dayIn(at, 'America/Los_Angeles');
  const path = cleanPath(lead.landing_page || lead.page_path);
  const ask = (dimensions, filter) => gcall(GSC, { method: 'POST', body: JSON.stringify({
    startDate: date, endDate: date, dimensions, dataState: 'all', rowLimit: 100,
    dimensionFilterGroups: [{ filters: [filter] }],
  }) });
  let filter = { dimension: 'page', operator: 'equals', expression: SITE_ORIGIN + (path === '/' ? '/' : path) };
  let byQuery = await ask(['query'], filter);
  if (!(byQuery.rows || []).length) {
    filter = { dimension: 'page', operator: 'contains', expression: path };
    byQuery = await ask(['query'], filter);
  }
  const total = await ask([], filter);
  const pageClicks = Number(total.rows?.[0]?.clicks) || 0;
  const rows = (byQuery.rows || []).map(r => ({ query: r.keys[0], clicks: r.clicks, impressions: r.impressions, position: Math.round(r.position * 10) / 10 }))
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
  const shownClicks = rows.reduce((n, r) => n + r.clicks, 0);
  const ageDays = (Date.now() - at) / 864e5;
  return {
    kind: 'organic', date, page: path,
    clicked: rows.filter(r => r.clicks > 0).slice(0, 8),
    seen: rows.filter(r => !r.clicks).slice(0, 5),
    page_clicks: pageClicks,
    hidden_clicks: Math.max(0, pageClicks - shownClicks),   // Google hides rare searches for privacy
    pending: ageDays < 3 && !rows.length,                    // Search Console runs 2-3 days behind
  };
}

async function ads(lead) {
  const at = Date.parse(lead.submitted_at);
  const token = await adsToken();
  const gclid = String(lead.gclid || '').replace(/[^A-Za-z0-9_-]/g, '');
  let click = null;
  if (gclid) {
    // click_view takes one day per query; the click can fall on the day before the form in either time zone
    for (const date of [...new Set([dayIn(at, 'America/New_York'), dayIn(at - 864e5, 'America/New_York')])]) {
      const r = await gaql(token, `SELECT segments.date, campaign.name, ad_group.id, ad_group.name,
          click_view.keyword_info.text, click_view.keyword_info.match_type
        FROM click_view WHERE segments.date = '${date}' AND click_view.gclid = '${gclid}'`).catch(() => []);
      if (r.length) {
        const c = r[0];
        click = { date: c.segments.date, campaign: c.campaign?.name || '', ad_group: c.adGroup?.name || '', ad_group_id: c.adGroup?.id || '',
          keyword: c.clickView?.keywordInfo?.text || '', match_type: tidy(c.clickView?.keywordInfo?.matchType) };
        break;
      }
    }
  }
  const date = click?.date || dayIn(at, 'America/New_York');
  const where = [`segments.date = '${date}'`, 'metrics.clicks > 0'];
  if (click?.ad_group_id) where.push(`ad_group.id = ${Number(click.ad_group_id)}`);
  const terms = await gaql(token, `SELECT campaign.name, ad_group.name, search_term_view.search_term, metrics.clicks, metrics.impressions
    FROM search_term_view WHERE ${where.join(' AND ')}`).catch(e => ({ error: e.message }));
  const list = Array.isArray(terms) ? terms.map(r => ({ query: r.searchTermView?.searchTerm || '', clicks: Number(r.metrics?.clicks) || 0,
      campaign: r.campaign?.name || '', ad_group: r.adGroup?.name || '' }))
    .filter(r => r.query)
    .sort((a, b) => b.clicks - a.clicks).slice(0, 8) : [];
  // Google hides low-volume searches for privacy, often every clicked one. Then show what the ads showed up for that day.
  let seen = [];
  if (!list.length) {
    const w = [`segments.date = '${date}'`, 'metrics.impressions > 0'];
    if (click?.ad_group_id) w.push(`ad_group.id = ${Number(click.ad_group_id)}`);
    const r = await gaql(token, `SELECT search_term_view.search_term, metrics.impressions FROM search_term_view WHERE ${w.join(' AND ')}`).catch(() => []);
    seen = r.map(x => ({ query: x.searchTermView?.searchTerm || '', impressions: Number(x.metrics?.impressions) || 0 })).filter(x => x.query)
      .sort((a, b) => b.impressions - a.impressions).slice(0, 8);
  }
  // No search terms usually means the click came from a campaign type that doesn't report them (Performance Max, Display)
  let campaigns = [];
  if (!list.length) {
    const c = await gaql(token, `SELECT campaign.name, campaign.advertising_channel_type, metrics.clicks
      FROM campaign WHERE segments.date = '${date}' AND metrics.clicks > 0`).catch(() => []);
    campaigns = c.map(r => ({ name: r.campaign?.name || '', type: tidy(r.campaign?.advertisingChannelType), clicks: Number(r.metrics?.clicks) || 0 }))
      .sort((a, b) => b.clicks - a.clicks).slice(0, 5);
  }
  return { kind: 'ads', date, click, has_click_id: Boolean(gclid), searches: list, campaigns, error: terms.error || '', seen };
}

export default async function handler(req, res) {
  if (!isDashboardAuthorized(req)) return res.status(401).json({ error: 'Wrong or missing dashboard password' });
  const id = String(req.query.lead_id || '');
  if (!id) return res.status(400).json({ error: 'lead_id is required' });
  try {
    const { rows } = await readFile(FILES.LEADS);
    const lead = rows.find(r => String(r.lead_id) === id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    res.setHeader('Cache-Control', 'no-store');
    if (lead.source_group === 'Google Ads') return res.status(200).json(await ads(lead));
    if (lead.source_group === 'Google organic') return res.status(200).json(await organic(lead));
    return res.status(200).json({ kind: 'none', group: lead.source_group || '' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}

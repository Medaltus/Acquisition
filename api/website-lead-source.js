/**
 * api/website-lead-source.js
 *
 * Looks up where an untracked website lead came from in Google Analytics, for leads the page tracker
 * missed (submitted before form submissions were always recorded, or behind an ad blocker).
 * GET ?lead_id=...            shows GA4's form-submission events near the lead's time and page
 * GET ?lead_id=...&apply=1    if exactly one event matches, writes its source onto the lead's row
 * Needs the dashboard password (same as the rest of the dashboard).
 */
import { isDashboardAuthorized } from './_lib/util.js';
import { FILES, GA4_PROPERTY, GSC_SITE, gcall, readFile, updateRows, sourceGroup } from './_lib/website.js';

const GSC = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(GSC_SITE)}/searchAnalytics/query`;
const API = `https://analyticsdata.googleapis.com/v1beta/properties/${GA4_PROPERTY}:runReport`;

export default async function handler(req, res) {
  if (!isDashboardAuthorized(req)) return res.status(401).json({ error: 'Wrong or missing dashboard password' });
  const id = String(req.query.lead_id || '');
  if (!id) return res.status(400).json({ error: 'lead_id is required' });
  try {
    const { headers, rows } = await readFile(FILES.LEADS);
    const lead = rows.find(r => String(r.lead_id) === id);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const at = Date.parse(lead.submitted_at);
    const day = d => new Date(d).toISOString().slice(0, 10);
    const report = await gcall(API, { method: 'POST', body: JSON.stringify({
      dateRanges: [{ startDate: day(at - 864e5), endDate: day(at + 864e5) }],
      dimensions: ['dateHour', 'eventName', 'country', 'pagePath', 'sessionSource', 'sessionMedium', 'sessionCampaignName'].map(name => ({ name })),
      metrics: [{ name: 'eventCount' }],
      dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: ['generate_lead', 'form_submit', 'form_lead'] } } },
      limit: 500,
    }) });
    const events = (report.rows || []).map(r => {
      const [dateHour, eventName, country, pagePath, source, medium, campaign] = r.dimensionValues.map(v => v.value);
      return { dateHour, eventName, country, pagePath, source, medium, campaign, count: Number(r.metricValues[0].value) };
    });
    // GA4 reports dateHour in the property's time zone, so match on page and a few hours either side.
    const path = String(lead.page_path || '');
    const near = events.filter(e => e.pagePath === path);
    // Also every session that viewed the lead's page in that window, by country and source.
    const views = await gcall(API, { method: 'POST', body: JSON.stringify({
      dateRanges: [{ startDate: day(at - 864e5), endDate: day(at + 864e5) }],
      dimensions: ['dateHour', 'country', 'sessionSource', 'sessionMedium'].map(name => ({ name })),
      metrics: [{ name: 'screenPageViews' }],
      dimensionFilter: { filter: { fieldName: 'pagePath', stringFilter: { value: path } } },
      limit: 200,
    }) });
    const pageViews = (views.rows || []).map(r => [...r.dimensionValues.map(v => v.value), r.metricValues[0].value].join(' | '));
    // Google search clicks to that page that day, by country (Search Console keeps these whatever the cookie choice).
    const gsc = await gcall(GSC, { method: 'POST', body: JSON.stringify({
      startDate: day(at - 864e5), endDate: day(at + 864e5),
      dimensions: ['date', 'country'], dataState: 'all',
      dimensionFilterGroups: [{ filters: [{ dimension: 'page', operator: 'contains', expression: path }] }],
      rowLimit: 200,
    }) }).catch(e => ({ error: e.message }));
    const site = await gcall(GSC, { method: 'POST', body: JSON.stringify({
      startDate: day(at), endDate: day(at), dimensions: ['country', 'page', 'query'], dataState: 'all', rowLimit: 500,
    }) }).catch(e => ({ error: e.message }));
    const siteClicks = site.error ? site.error : (site.rows || []).filter(r => r.clicks > 0 || r.keys[0] !== 'usa').map(r => ({ keys: r.keys, clicks: r.clicks, impressions: r.impressions }));
    const searchClicks = gsc.error ? gsc.error : (gsc.rows || []).map(r => ({ keys: r.keys, clicks: r.clicks, impressions: r.impressions }));
    const out = { searchClicks, siteClicks, lead: { id, submitted_at: lead.submitted_at, page_path: path, email: lead.email }, matches: near, events, page_views: pageViews };
    const picks = [...new Map(near.map(e => [`${e.source}|${e.medium}|${e.campaign}`, e])).values()];
    if (req.query.apply === '1') {
      if (picks.length !== 1) return res.status(200).json({ ...out, applied: false, why: picks.length ? 'More than one possible source' : 'Google Analytics has no record of this submission' });
      const p = picks[0];
      const data = { source: p.source, medium: p.medium, campaign: p.campaign === '(not set)' ? '' : p.campaign,
        source_group: sourceGroup(p.source, p.medium, {}), country: lead.country || '' };
      await updateRows(FILES.LEADS, headers, [{ row: lead._row, data }]);
      return res.status(200).json({ ...out, applied: true, data });
    }
    return res.status(200).json(out);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}

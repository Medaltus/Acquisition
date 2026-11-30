/**
 * api/website-seo.js
 *
 * Daily cron: pulls the top 250 Search Console queries per day for medaltus.com (Domain property)
 * into SEO Queries, one row per query and page. Search Console runs 2-3 days behind, so each run
 * rewrites the 7 days from 9 to 3 days ago.
 * First fill: /api/website-seo?days=90 (Search Console keeps 16 months).
 */
import { isAuthorized } from './_lib/util.js';
import { FILES, GSC_SITE, gcall, replaceDates, logSync, dateList, round } from './_lib/website.js';

const API = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(GSC_SITE)}/searchAnalytics/query`;

export default async function handler(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  const days = Math.min(Math.max(parseInt(req.query?.days, 10) || 9, 4), 480);
  const dates = dateList(days, 3);
  try {
    const rows = [];
    for (const date of dates) {
      const data = await gcall(API, {
        method: 'POST',
        body: JSON.stringify({ startDate: date, endDate: date, dimensions: ['query', 'page'], rowLimit: 250, dataState: 'final' }),
      });
      for (const r of data.rows || []) {
        let page = r.keys[1];
        try { const u = new URL(page); page = u.pathname || '/'; } catch {}
        rows.push({ date, query: r.keys[0], page, clicks: r.clicks, impressions: r.impressions, ctr: round(r.ctr, 4), position: round(r.position, 1) });
      }
    }
    const n = await replaceDates(FILES.SEO_QUERIES, dates, rows, 'impressions');
    await logSync('website-seo', 'OK', n, `${dates[0]} to ${dates[dates.length - 1]}`);
    return res.status(200).json({ ok: true, from: dates[0], to: dates[dates.length - 1], rows: n });
  } catch (e) {
    await logSync('website-seo', 'ERROR', 0, e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
}

/**
 * api/website-seo-weekly.js
 *
 * Weekly cron (Thursdays): writes one row per week to the SEO Weekly sheet so we can see whether
 * search is improving over time. Weeks run Monday to Sunday. Search Console runs 2-3 days behind,
 * so each run rewrites the last 2 complete weeks (the newest week settles on the next run).
 *
 * Rows per week:
 *   scope=site   key=medaltus.com   totals for the whole site (exact, includes hidden queries) + how many searches showed us
 *   scope=query  key=<search>       the top 100 searches by impressions, with the page that ranked most
 *   scope=page   key=<path>         the top 25 pages by impressions
 *
 * First fill: /api/website-seo-weekly?weeks=16 (Search Console keeps 16 months).
 */
import { isAuthorized } from './_lib/util.js';
import { FILES, GSC_SITE, gcall, readFile, rewriteFile, logSync, isoDate, round } from './_lib/website.js';

const API = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(GSC_SITE)}/searchAnalytics/query`;
const HEADERS = ['week_start', 'week_end', 'scope', 'key', 'clicks', 'impressions', 'ctr', 'position', 'top_page', 'queries', 'pulled_at'];
const SCOPE_ORDER = { site: 0, query: 1, page: 2 };

const gsc = body => gcall(API, { method: 'POST', body: JSON.stringify({ dataState: 'final', ...body }) });
const pathOf = url => { try { return new URL(url).pathname || '/'; } catch { return url; } };

/** Monday-to-Sunday weeks, newest last. The newest is the latest week that ended at least 3 days ago. */
function weekList(n) {
  const end = new Date(); end.setUTCHours(0, 0, 0, 0); end.setUTCDate(end.getUTCDate() - 3);
  const back = end.getUTCDay();                         // days since the last Sunday (0 if today-3 is Sunday)
  end.setUTCDate(end.getUTCDate() - back);
  const weeks = [];
  for (let i = n - 1; i >= 0; i--) {
    const sun = new Date(end); sun.setUTCDate(sun.getUTCDate() - 7 * i);
    const mon = new Date(sun); mon.setUTCDate(mon.getUTCDate() - 6);
    weeks.push({ start: isoDate(mon), end: isoDate(sun) });
  }
  return weeks;
}

async function pullWeek({ start, end }, pulledAt) {
  const base = { startDate: start, endDate: end };
  const [tot, qs, qp, pages] = await Promise.all([
    gsc({ ...base }),
    gsc({ ...base, dimensions: ['query'], rowLimit: 5000 }),
    gsc({ ...base, dimensions: ['query', 'page'], rowLimit: 5000 }),
    gsc({ ...base, dimensions: ['page'], rowLimit: 25 }),
  ]);
  const t = tot.rows?.[0] || { clicks: 0, impressions: 0, ctr: 0, position: 0 };
  const queries = qs.rows || [];
  const topPage = {};
  for (const r of qp.rows || []) {
    const q = r.keys[0];
    if (!topPage[q] || r.impressions > topPage[q].i) topPage[q] = { i: r.impressions, p: pathOf(r.keys[1]) };
  }
  const row = (scope, key, r, extra = {}) => ({
    week_start: start, week_end: end, scope, key, clicks: r.clicks, impressions: r.impressions,
    ctr: round(r.ctr, 4), position: round(r.position, 1), top_page: '', queries: '', pulled_at: pulledAt, ...extra,
  });
  return [
    row('site', 'medaltus.com', t, { queries: queries.length }),
    ...queries.sort((a, b) => b.impressions - a.impressions).slice(0, 100).map(r => row('query', r.keys[0], r, { top_page: topPage[r.keys[0]]?.p || '' })),
    ...(pages.rows || []).map(r => row('page', pathOf(r.keys[0]), r)),
  ];
}

export default async function handler(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  const n = Math.min(Math.max(parseInt(req.query?.weeks, 10) || 2, 1), 70);
  const weeks = weekList(n);
  try {
    const pulledAt = new Date().toISOString();
    const fresh = [];
    for (const w of weeks) {
      const rows = await pullWeek(w, pulledAt);
      if (Number(rows[0].impressions) > 0) fresh.push(...rows);   // skip weeks before Search Console has data
    }
    const { headers, rows } = await readFile(FILES.SEO_WEEKLY);
    const cols = headers.filter(Boolean).length ? headers : HEADERS;
    const pulled = new Set(weeks.map(w => w.start));
    const all = [...rows.filter(r => !pulled.has(String(r.week_start))), ...fresh]
      .sort((a, b) => String(a.week_start).localeCompare(String(b.week_start)) || (SCOPE_ORDER[a.scope] ?? 9) - (SCOPE_ORDER[b.scope] ?? 9) || (Number(b.impressions) || 0) - (Number(a.impressions) || 0));
    await rewriteFile(FILES.SEO_WEEKLY, cols, all);
    const site = fresh.filter(r => r.scope === 'site').map(r => `${r.week_start}: ${r.clicks} clicks, ${r.impressions} shown, pos ${r.position}`);
    await logSync('website-seo-weekly', 'OK', fresh.length, `${weeks[0].start} to ${weeks[weeks.length - 1].end}`);
    return res.status(200).json({ ok: true, weeks, rows: fresh.length, site });
  } catch (e) {
    await logSync('website-seo-weekly', 'ERROR', 0, e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
}

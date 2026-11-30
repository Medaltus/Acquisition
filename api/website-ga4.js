/**
 * api/website-ga4.js
 *
 * Daily cron: pulls medaltus.com traffic from Google Analytics (property 494499647) into
 * Traffic Daily, Traffic Sources and Landing Pages. Each run rewrites the last 4 full days,
 * because GA4 keeps updating recent days.
 * Leads = the generate_lead event fired by the site's form tracking.
 * First fill: /api/website-ga4?days=90 (up to 400).
 */
import { isAuthorized } from './_lib/util.js';
import { FILES, GA4_PROPERTY, gcall, replaceDates, logSync, sourceGroup, dateList, num, round } from './_lib/website.js';

const API = `https://analyticsdata.googleapis.com/v1beta/properties/${GA4_PROPERTY}:runReport`;
const LEAD_FILTER = { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'generate_lead' } } };

async function report(dimensions, metrics, start, end, leadsOnly = false) {
  const rows = [];
  for (let offset = 0; ; offset += 100000) {
    const body = {
      dateRanges: [{ startDate: start, endDate: end }],
      dimensions: dimensions.map(name => ({ name })),
      metrics: metrics.map(name => ({ name })),
      limit: 100000, offset,
      ...(leadsOnly ? { dimensionFilter: LEAD_FILTER } : {}),
    };
    const data = await gcall(API, { method: 'POST', body: JSON.stringify(body) });
    for (const r of data.rows || []) {
      const o = {};
      dimensions.forEach((d, i) => { o[d] = r.dimensionValues[i].value; });
      metrics.forEach((m, i) => { o[m] = num(r.metricValues[i].value); });
      if (o.date) o.date = `${o.date.slice(0, 4)}-${o.date.slice(4, 6)}-${o.date.slice(6, 8)}`;
      rows.push(o);
    }
    if (!data.rowCount || offset + 100000 >= data.rowCount) break;
  }
  return rows;
}

const key = (o, dims) => dims.map(d => o[d]).join('|');

export default async function handler(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  const days = Math.min(Math.max(parseInt(req.query?.days, 10) || 4, 1), 400);
  const dates = dateList(days, 1);
  const start = dates[0], end = dates[dates.length - 1];
  const written = {};

  try {
    // 1. Traffic Daily
    const daily = await report(['date'], ['sessions', 'totalUsers', 'newUsers', 'engagedSessions', 'userEngagementDuration'], start, end);
    const dailyLeads = await report(['date'], ['eventCount'], start, end, true);
    const leadsByDate = Object.fromEntries(dailyLeads.map(r => [r.date, r.eventCount]));
    written.traffic_daily = await replaceDates(FILES.TRAFFIC_DAILY, dates, daily.map(r => {
      const leads = leadsByDate[r.date] || 0;
      return {
        date: r.date, sessions: r.sessions, users: r.totalUsers, new_users: r.newUsers, engaged_sessions: r.engagedSessions,
        avg_engagement_sec: r.sessions ? round(r.userEngagementDuration / r.sessions, 1) : 0,
        leads, lead_rate: r.sessions ? round(leads / r.sessions, 4) : 0,
      };
    }), 'sessions');

    // 2. Traffic Sources
    const srcDims = ['date', 'sessionSource', 'sessionMedium', 'sessionCampaignName'];
    const src = await report(srcDims, ['sessions', 'totalUsers', 'engagedSessions'], start, end);
    const srcLeads = await report(srcDims, ['eventCount'], start, end, true);
    const srcLeadMap = Object.fromEntries(srcLeads.map(r => [key(r, srcDims), r.eventCount]));
    const srcKeys = new Set(src.map(r => key(r, srcDims)));
    const srcRows = src.map(r => ({ ...r, leads: srcLeadMap[key(r, srcDims)] || 0 }))
      .concat(srcLeads.filter(r => !srcKeys.has(key(r, srcDims))).map(r => ({ ...r, sessions: 0, totalUsers: 0, engagedSessions: 0, leads: r.eventCount })));
    written.traffic_sources = await replaceDates(FILES.TRAFFIC_SOURCES, dates, srcRows.map(r => ({
      date: r.date, source_group: sourceGroup(r.sessionSource, r.sessionMedium),
      source: r.sessionSource, medium: r.sessionMedium, campaign: r.sessionCampaignName === '(not set)' ? '' : r.sessionCampaignName,
      sessions: r.sessions, users: r.totalUsers, engaged_sessions: r.engagedSessions, leads: r.leads,
    })), 'sessions');

    // 3. Landing Pages (grouped by page + source group)
    const lpDims = ['date', 'landingPage', 'sessionSource', 'sessionMedium'];
    const lp = await report(lpDims, ['sessions', 'totalUsers', 'engagedSessions'], start, end);
    const lpLeads = await report(lpDims, ['eventCount'], start, end, true);
    const grouped = {};
    const add = (r, f) => {
      const g = sourceGroup(r.sessionSource, r.sessionMedium);
      const page = r.landingPage === '(not set)' ? '(not set)' : (r.landingPage.split('?')[0] || '/');
      const k = `${r.date}|${page}|${g}`;
      grouped[k] = grouped[k] || { date: r.date, landing_page: page, source_group: g, sessions: 0, users: 0, engaged_sessions: 0, leads: 0 };
      f(grouped[k]);
    };
    lp.forEach(r => add(r, o => { o.sessions += r.sessions; o.users += r.totalUsers; o.engaged_sessions += r.engagedSessions; }));
    lpLeads.forEach(r => add(r, o => { o.leads += r.eventCount; }));
    written.landing_pages = await replaceDates(FILES.LANDING_PAGES, dates, Object.values(grouped), 'sessions');

    const total = Object.values(written).reduce((a, b) => a + b, 0);
    await logSync('website-ga4', 'OK', total, `${start} to ${end}: ${JSON.stringify(written)}`);
    return res.status(200).json({ ok: true, start, end, written });
  } catch (e) {
    await logSync('website-ga4', 'ERROR', 0, e.message);
    return res.status(500).json({ ok: false, error: e.message, written });
  }
}

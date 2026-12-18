/**
 * api/website-data.js
 *
 * Data for the dashboard's Website page. GET /api/website-data?days=7|30|90
 * Reads the tracking sheets and returns everything already added up for the chosen range,
 * plus the range before it for the "vs prior" comparisons.
 * Form submission counts come from the Leads sheet (spam left out); traffic comes from GA4;
 * keyword positions compare the latest 7 days of Search Console with the 7 before.
 */
import { isDashboardAuthorized } from './_lib/util.js';
import { FILES, readFile, sourceGroup, visitSource, num } from './_lib/website.js';

const TZ = 'America/New_York';
const dayOf = iso => new Date(iso).toLocaleDateString('en-CA', { timeZone: TZ });
function shift(date, n) { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
const inRange = (d, a, b) => d >= a && d <= b;
// Test rows: a form named Test, someone named Test, or anyone at medaltus.com (our own team testing the form)
const isTest = l => /^test/i.test(String(l.form_name || '')) || /^test$/i.test(String(l.name || '').split(' ')[0] || '') || /@medaltus\.com$/i.test(String(l.email || '').trim());
const cleanPath = p => { const s = String(p || '/').split('?')[0].split('#')[0]; return s.length > 1 ? s.replace(/\/$/, '') : '/'; };

export default async function handler(req, res) {
  if (!isDashboardAuthorized(req)) return res.status(401).json({ error: 'Wrong or missing dashboard password' });
  const days = [7, 30, 90].includes(Number(req.query?.days)) ? Number(req.query.days) : 30;
  const today = dayOf(new Date().toISOString());
  const end = shift(today, -1), start = shift(end, -(days - 1));
  const pEnd = shift(start, -1), pStart = shift(pEnd, -(days - 1));

  try {
    const [daily, sources, landing, ads, seo, leadsF, visitsF, seoWk] = await Promise.all([
      readFile(FILES.TRAFFIC_DAILY), readFile(FILES.TRAFFIC_SOURCES), readFile(FILES.LANDING_PAGES),
      readFile(FILES.ADS_CAMPAIGNS), readFile(FILES.SEO_QUERIES), readFile(FILES.LEADS), readFile(FILES.VISITS),
      readFile(FILES.SEO_WEEKLY).catch(() => ({ rows: [] })),
    ]);

    /* ---- Leads (spam and test rows left out of the counts) ---- */
    const allLeads = leadsF.rows.filter(l => l.submitted_at && !isTest(l)).map(l => ({ ...l, day: dayOf(l.submitted_at) }));
    // A submission counts as a lead unless it was flagged (Spam or Review) and not cleared on the Spam review page
    const flagged = l => l.status === 'Spam' || l.status === 'Review';
    const counted = l => l.review === 'not_spam' || (!flagged(l) && l.review !== 'spam');
    const real = allLeads.filter(counted);
    const leadsIn = real.filter(l => inRange(l.day, start, today));
    const leadsPrior = real.filter(l => inRange(l.day, pStart, shift(start, -1)));
    const spamIn = allLeads.filter(l => !counted(l) && inRange(l.day, start, today)).length;

    // This month so far and the projection (Eastern time)
    const [y, m, d] = today.split('-').map(Number);
    const monthStart = `${today.slice(0, 7)}-01`, daysInMonth = new Date(y, m, 0).getDate();
    const monthLeads = real.filter(l => l.day >= monthStart && l.day <= today).length;
    const projection = Math.round(monthLeads / d * daysInMonth);

    /* ---- Traffic (GA4) ---- */
    const dailyIn = daily.rows.filter(r => inRange(String(r.date), start, end));
    const sum = (rows, k) => rows.reduce((a, r) => a + num(r[k]), 0);
    const visits = sum(dailyIn, 'sessions');
    const visitsPrior = sum(daily.rows.filter(r => inRange(String(r.date), pStart, pEnd)), 'sessions');

    const GROUPS = ['Google organic', 'Google Ads', 'AI assistant', 'LinkedIn'];
    const byDate = {};
    for (let dt = start; dt <= end; dt = shift(dt, 1)) byDate[dt] = { date: dt, all: 0, leads: 0, ...Object.fromEntries(GROUPS.map(g => [g, 0])) };
    dailyIn.forEach(r => { if (byDate[r.date]) byDate[r.date].all = num(r.sessions); });
    const srcIn = sources.rows.filter(r => inRange(String(r.date), start, end));
    srcIn.forEach(r => { const g = r.source_group; if (byDate[r.date] && GROUPS.includes(g)) byDate[r.date][g] += num(r.sessions); });
    leadsIn.forEach(l => { if (byDate[l.day]) byDate[l.day].leads++; });

    /* ---- Lead sources ---- */
    const bucket = g => (g === 'Google Ads' ? 'Google Ads' : g === 'Google organic' ? 'Google organic' : g === 'AI assistant' ? 'AI assistants' : g === 'LinkedIn' ? 'LinkedIn' : 'Direct & other');
    const srcTable = Object.fromEntries(['Google Ads', 'Google organic', 'AI assistants', 'LinkedIn', 'Direct & other'].map(k => [k, { source: k, visits: 0, leads: 0 }]));
    srcIn.forEach(r => { srcTable[bucket(r.source_group)].visits += num(r.sessions); });
    leadsIn.forEach(l => { srcTable[bucket(l.source_group)].leads++; });
    const adsIn = ads.rows.filter(r => inRange(String(r.date), start, end));
    const adSpend = Math.round(sum(adsIn, 'cost') * 100) / 100, adClicks = sum(adsIn, 'clicks');
    const adLeads = srcTable['Google Ads'].leads, organicLeads = leadsIn.length - adLeads - srcTable['Direct & other'].leads;

    /* ---- Traffic by page (landing pages, kept per source so the page can filter) ---- */
    const pageMap = {};
    landing.rows.filter(r => inRange(String(r.date), start, end)).forEach(r => {
      const k = `${r.landing_page}|${r.source_group}`;
      pageMap[k] = pageMap[k] || { page: String(r.landing_page), group: r.source_group, visits: 0, engaged: 0 };
      pageMap[k].visits += num(r.sessions); pageMap[k].engaged += num(r.engaged_sessions);
    });
    const pageLeads = {};
    leadsIn.forEach(l => { const k = `${cleanPath(l.landing_page || l.page_path)}|${l.source_group}`; pageLeads[k] = (pageLeads[k] || 0) + 1; });
    const pages = Object.values(pageMap);
    const pageLeadRows = Object.entries(pageLeads).map(([k, n]) => { const [page, group] = k.split('|'); return { page, group, leads: n }; });

    /* ---- Keyword rankings: latest 7 days of Search Console vs the 7 before ---- */
    const seoDates = [...new Set(seo.rows.map(r => String(r.date)))].sort();
    const last = seoDates[seoDates.length - 1] || '';
    const wkA = last ? shift(last, -6) : '', wkB = last ? shift(last, -13) : '';
    const kw = {};
    seo.rows.forEach(r => {
      const dt = String(r.date), q = String(r.query);
      const w = dt >= wkA ? 'now' : dt >= wkB ? 'prev' : null;
      if (!w) return;
      kw[q] = kw[q] || { query: q, now: { c: 0, i: 0, p: 0 }, prev: { c: 0, i: 0, p: 0 }, pages: {} };
      const o = kw[q][w], imp = num(r.impressions);
      o.c += num(r.clicks); o.i += imp; o.p += num(r.position) * imp;
      if (w === 'now') kw[q].pages[r.page] = (kw[q].pages[r.page] || 0) + imp;
    });
    const keywords = Object.values(kw).filter(k => k.now.i > 0).map(k => ({
      query: k.query, clicks: k.now.c, impressions: k.now.i,
      position: Math.round(k.now.p / k.now.i * 10) / 10,
      change: k.prev.i ? Math.round((k.prev.p / k.prev.i - k.now.p / k.now.i) * 10) / 10 : null,
      page: Object.entries(k.pages).sort((a, b) => b[1] - a[1])[0]?.[0] || '',
    })).sort((a, b) => b.impressions - a.impressions).slice(0, 25);

    /* ---- SEO week by week (from the weekly Search Console snapshot) ---- */
    const wkStarts = [...new Set(seoWk.rows.map(r => String(r.week_start)))].sort().slice(-12);
    const siteBy = {}; seoWk.rows.filter(r => r.scope === 'site').forEach(r => { siteBy[String(r.week_start)] = r; });
    const seoWeeks = wkStarts.map(w => { const r = siteBy[w] || {}; return { start: w, end: String(r.week_end || ''), clicks: num(r.clicks), impressions: num(r.impressions), ctr: num(r.ctr), position: num(r.position), queries: num(r.queries) }; });
    const lastWk = wkStarts[wkStarts.length - 1], seriesWks = wkStarts.slice(-8);
    const qBy = {};
    seoWk.rows.filter(r => r.scope === 'query').forEach(r => { (qBy[r.key] = qBy[r.key] || {})[String(r.week_start)] = r; });
    const seoKeywords = Object.entries(qBy).filter(([, w]) => w[lastWk]).sort((a, b) => num(b[1][lastWk].impressions) - num(a[1][lastWk].impressions)).slice(0, 15)
      .map(([q, w]) => ({ query: q, page: String(w[lastWk].top_page || ''), clicks: num(w[lastWk].clicks), impressions: num(w[lastWk].impressions),
        positions: seriesWks.map(s => w[s] ? num(w[s].position) : null) }));

    /* ---- Page journey (from the site tracker's Visits) ---- */
    const sessions = {};
    visitsF.rows.forEach(v => {
      if (!v.session_id || !v.timestamp) return;
      const s = sessions[v.session_id] = sessions[v.session_id] || { vid: v.visitor_id, views: [] };
      s.views.push(v);
    });
    const leadByVisitor = {};
    real.forEach(l => { (leadByVisitor[l.visitor_id] = leadByVisitor[l.visitor_id] || []).push(Date.parse(l.submitted_at)); });
    const flowCount = { landing: {}, next: {}, l2n: {}, n2o: {} }, paths = {};
    let trackedSessions = 0;
    Object.values(sessions).forEach(s => {
      s.views.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
      const first = s.views[0], firstT = Date.parse(first.timestamp), lastT = Date.parse(s.views[s.views.length - 1].timestamp);
      const day = dayOf(first.timestamp);
      if (!inRange(day, start, today)) return;
      trackedSessions++;
      const formed = (leadByVisitor[s.vid] || []).some(t => t >= firstT - 60e3 && t <= lastT + 30 * 60e3);
      const pagesSeq = s.views.map(v => cleanPath(v.page_path)).filter((p, i, a) => i === 0 || p !== a[i - 1]);
      const src = visitSource(first.referrer, first.utm_source, first.utm_medium);
      const group = sourceGroup(src.source, src.medium, { gclid: first.has_gclid === 'yes' });
      const L = pagesSeq[0], N = pagesSeq[1] || (formed ? '(same page)' : 'Left the site'), O = formed ? 'Form submitted' : 'Left the site';
      flowCount.landing[L] = (flowCount.landing[L] || 0) + 1;
      flowCount.next[N] = (flowCount.next[N] || 0) + 1;
      flowCount.l2n[`${L}|${N}`] = (flowCount.l2n[`${L}|${N}`] || 0) + 1;
      if (N !== 'Left the site') flowCount.n2o[`${N}|${O}`] = (flowCount.n2o[`${N}|${O}`] || 0) + 1;
      const key = [group, ...pagesSeq.slice(0, 3)].join(' › ');
      paths[key] = paths[key] || { steps: [group, ...pagesSeq.slice(0, 3)], sessions: 0, leads: 0 };
      paths[key].sessions++; if (formed) paths[key].leads++;
    });
    const topN = (obj, n, keep = []) => {
      const sorted = Object.entries(obj).filter(([k]) => !keep.includes(k)).sort((a, b) => b[1] - a[1]);
      return new Set(sorted.slice(0, n).map(([k]) => k));
    };
    const keepL = topN(flowCount.landing, 4), keepN = topN(flowCount.next, 3, ['Left the site', '(same page)']);
    const mapL = k => (keepL.has(k) ? k : 'Other pages'), mapN = k => (keepN.has(k) || k === 'Left the site' || k === '(same page)' ? k : 'Other pages');
    const agg = (obj, fa, fb) => { const o = {}; Object.entries(obj).forEach(([k, v]) => { const [a, b] = k.split('|'); const kk = `${fa(a)}|${fb(b)}`; o[kk] = (o[kk] || 0) + v; }); return Object.entries(o).map(([k, v]) => { const [a, b] = k.split('|'); return { from: a, to: b, value: v }; }); };
    const flow = { l2n: agg(flowCount.l2n, mapL, mapN), n2o: agg(flowCount.n2o, mapN, x => x) };
    const topPaths = Object.values(paths).filter(p => p.leads > 0).sort((a, b) => b.leads - a.leads || b.sessions - a.sessions).slice(0, 8);

    const leadList = allLeads.filter(l => inRange(l.day, start, today))
      .sort((a, b) => String(b.submitted_at).localeCompare(String(a.submitted_at))).slice(0, 100)
      .map(l => ({
        submitted_at: l.submitted_at, name: l.name, company: l.company, email: l.email, form: l.form_name,
        source_group: l.source_group, source: l.source, campaign: l.campaign, pages_viewed: num(l.pages_viewed),
        time_on_site_sec: num(l.time_on_site_sec), page_history: String(l.page_history || ''), page: l.page_path,
        status: l.review === 'spam' ? 'Spam' : l.review === 'not_spam' ? 'Lead' : l.status, spam_reasons: l.spam_reasons, country: l.country,
      }));

    /* ---- Spam review (all time) and spam sources (last 90 days) ---- */
    const campName = {};
    ads.rows.forEach(r => { if (r.campaign_id) campName[String(r.campaign_id)] = r.campaign; });
    const reviewItem = l => ({
      lead_id: String(l.lead_id), submitted_at: l.submitted_at, name: l.name, company: l.company, email: l.email, form: l.form_name,
      page: l.page_path, landing_page: l.landing_page, source_group: l.source_group, campaign: l.campaign ? (campName[String(l.campaign)] || `Campaign ${l.campaign}`) : '',
      referrer: l.referrer || '', country: l.country, score: num(l.spam_score), reasons: String(l.spam_reasons || '').replace(/;?\s*Backfilled from Webflow \+ HubSpot/, ''),
      status: l.status, review: l.review || '', reviewed_at: l.reviewed_at || '',
    });
    const newest = (a, b) => String(b.submitted_at).localeCompare(String(a.submitted_at));
    const flaggedAll = allLeads.filter(l => flagged(l) || l.review === 'spam').sort(newest);
    const review = {
      pending: flaggedAll.filter(l => !l.review).map(reviewItem),
      spam: flaggedAll.filter(l => l.review === 'spam').slice(0, 300).map(reviewItem),
      notSpam: flaggedAll.filter(l => l.review === 'not_spam').slice(0, 300).map(reviewItem),
    };
    const since90 = shift(today, -89);
    const spam90 = allLeads.filter(l => l.day >= since90 && !counted(l));
    const all90 = allLeads.filter(l => l.day >= since90);
    const host = r => String(r || '').replace(/^www\./, '');
    const siteAction = h => /googlesyndication|doubleclick/.test(h) ? 'Google display network: set the campaign to Search only, or exclude display'
      : /syndicatedsearch\.goog/.test(h) ? 'Google search partners: turn off search partners in campaign settings'
      : /youtube\.com/.test(h) ? 'YouTube: exclude YouTube placements'
      : /^google\./.test(h) ? 'Google search: add negative keywords from the search terms report'
      : /chatgpt|perplexity|gemini|copilot|claude/.test(h) ? 'AI assistant: no ad setting to change; watch it'
      : 'Exclude this site as a placement in Google Ads';
    const group = (keyFn, actionFn) => {
      const m = {};
      all90.forEach(l => { const k = keyFn(l); if (!k) return; m[k] = m[k] || { key: k, spam: 0, total: 0 }; m[k].total++; if (!counted(l)) m[k].spam++; });
      return Object.values(m).filter(g => g.spam).sort((a, b) => b.spam - a.spam).slice(0, 8).map(g => ({ ...g, action: actionFn(g.key) }));
    };
    const spamSources = {
      total90: all90.length, spam90: spam90.length,
      campaigns: group(l => l.source_group === 'Google Ads' ? `Ads: ${l.campaign ? (campName[String(l.campaign)] || `campaign ${l.campaign}`) : 'no campaign'}` : (l.source_group || 'Unknown'),
        k => k.startsWith('Ads: ') ? 'Limit locations to US and Canada (people in, not interested in) and check where the ads show'
          : k === 'No tracker visit' ? 'Ad blockers or bots posting straight to the form: if these are mostly spam, add a honeypot field or captcha'
          : 'Not ad traffic: the spam rules catch these'),
      sites: group(l => host(l.referrer), siteAction),
      countries: group(l => l.country, k => `Exclude ${k} in campaign locations if any spam here came from ads`),
      pages: group(l => cleanPath(l.landing_page || l.page_path), () => 'Check which ads point here'),
      weekly: (() => { const w = []; for (let i = 11; i >= 0; i--) { const end = shift(today, -7 * i), startW = shift(end, -6); w.push({ week: startW, spam: allLeads.filter(l => !counted(l) && l.day >= startW && l.day <= end).length, leads: allLeads.filter(l => counted(l) && l.day >= startW && l.day <= end).length }); } return w; })(),
    };

    // Every real lead's visit, by email (newest submission wins), for the Inbound page and the brand page
    const leadSources = {};
    for (const l of [...allLeads].sort((a, b) => String(a.submitted_at).localeCompare(String(b.submitted_at)))) {
      const em = String(l.email || '').trim().toLowerCase();
      if (!em) continue;
      leadSources[em] = {
        lead_id: l.lead_id || '', submitted_at: l.submitted_at, form: l.form_name || '', group: l.source_group || '', source: l.source || '',
        campaign: l.campaign ? (campName[String(l.campaign)] || String(l.campaign)) : '', referrer: l.referrer || '',
        landing: cleanPath(l.landing_page || ''), page: cleanPath(l.page_path || ''), page_history: l.page_history || '',
        pages_viewed: num(l.pages_viewed), time_on_site_sec: num(l.time_on_site_sec), country: l.country || '',
        backfilled: /Backfilled/.test(String(l.spam_reasons || '')),
      };
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      leadSources,
      generatedAt: new Date().toISOString(), days, start, end, today,
      kpi: {
        leads: leadsIn.length, leadsPrior: leadsPrior.length, spam: spamIn,
        month: { label: new Date(`${today}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' }), soFar: monthLeads, day: d, daysInMonth, projection },
        visits, visitsPrior, adLeads, organicLeads,
      },
      traffic: Object.values(byDate),
      sources: Object.values(srcTable), ads: { spend: adSpend, clicks: adClicks, costPerLead: adLeads ? Math.round(adSpend / adLeads) : null },
      keywords, keywordWeek: last ? { from: wkA, to: last } : null,
      seoWeekly: { weeks: seoWeeks, keywordWeeks: seriesWks, keywords: seoKeywords },
      flow, topPaths, trackedSessions, leads: leadList, pages, pageLeads: pageLeadRows, review, spamSources,
      trackerSince: visitsF.rows.length ? String(visitsF.rows.map(v => v.timestamp).sort()[0]).slice(0, 10) : null,
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}

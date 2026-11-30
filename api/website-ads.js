/**
 * api/website-ads.js
 *
 * Daily cron: pulls Google Ads for the Medaltus account (864-165-1215, under manager 627-455-7152)
 * into Ads Campaigns and Ads Search Terms. Each run rewrites the last 4 full days, because
 * conversions keep arriving for a few days after the click.
 * First fill: /api/website-ads?days=90
 * Env: GOOGLE_ADS_DEVELOPER_TOKEN, GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET, GOOGLE_ADS_REFRESH_TOKEN
 */
import { isAuthorized } from './_lib/util.js';
import { FILES, replaceDates, logSync, dateList, num, round } from './_lib/website.js';

const API_VERSION = 'v26';
const CUSTOMER_ID = '8641651215';
const MANAGER_ID = '6274557152';

function env(name) {
  const v = (process.env[name] || '').trim();
  if (!v) throw new Error(`Missing ${name} env var`);
  return v;
}

async function adsToken() {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: env('GOOGLE_ADS_CLIENT_ID'),
      client_secret: env('GOOGLE_ADS_CLIENT_SECRET'),
      refresh_token: env('GOOGLE_ADS_REFRESH_TOKEN'),
    }),
  });
  if (!res.ok) throw new Error(`Google Ads sign-in failed ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()).access_token;
}

async function gaql(token, query) {
  const res = await fetch(`https://googleads.googleapis.com/${API_VERSION}/customers/${CUSTOMER_ID}/googleAds:searchStream`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'developer-token': env('GOOGLE_ADS_DEVELOPER_TOKEN'),
      'login-customer-id': MANAGER_ID,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Google Ads ${res.status}: ${text.slice(0, 500)}`);
  const batches = JSON.parse(text || '[]');
  return batches.flatMap(b => b.results || []);
}

const money = micros => round(num(micros) / 1e6, 2);
const tidy = s => String(s || '').replace(/_/g, ' ').toLowerCase();

export default async function handler(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  const days = Math.min(Math.max(parseInt(req.query?.days, 10) || 4, 1), 400);
  const dates = dateList(days, 1);
  const between = `segments.date BETWEEN '${dates[0]}' AND '${dates[dates.length - 1]}'`;
  const written = {};

  try {
    const token = await adsToken();

    // 1. Ads Campaigns
    const camp = await gaql(token, `
      SELECT segments.date, campaign.id, campaign.name, campaign.status,
             metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions
      FROM campaign WHERE ${between}`);
    written.ads_campaigns = await replaceDates(FILES.ADS_CAMPAIGNS, dates, camp.map(r => {
      const m = r.metrics || {}, cost = money(m.costMicros), clicks = num(m.clicks), impr = num(m.impressions), conv = round(m.conversions, 2);
      return {
        date: r.segments.date, campaign_id: r.campaign.id, campaign: r.campaign.name, status: tidy(r.campaign.status),
        impressions: impr, clicks, cost, ctr: impr ? round(clicks / impr, 4) : 0, avg_cpc: clicks ? round(cost / clicks, 2) : 0,
        conversions: conv, cost_per_conversion: conv ? round(cost / conv, 2) : '',
      };
    }), 'cost');

    // 2. Ads Search Terms (with the keyword that matched, when Google reports one)
    const base = `segments.date, campaign.name, ad_group.name, search_term_view.search_term,
                  metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions`;
    let terms, withKeyword = true;
    try {
      terms = await gaql(token, `SELECT ${base}, segments.keyword.info.text, segments.keyword.info.match_type
                                 FROM search_term_view WHERE ${between}`);
    } catch (e) {
      withKeyword = false;
      terms = await gaql(token, `SELECT ${base}, segments.search_term_match_type FROM search_term_view WHERE ${between}`);
    }
    written.ads_search_terms = await replaceDates(FILES.ADS_SEARCH_TERMS, dates, terms.map(r => {
      const m = r.metrics || {}, kw = r.segments.keyword?.info || {};
      return {
        date: r.segments.date, campaign: r.campaign?.name || '', ad_group: r.adGroup?.name || '',
        search_term: r.searchTermView?.searchTerm || '', keyword: withKeyword ? (kw.text || '') : '',
        match_type: tidy(withKeyword ? kw.matchType : r.segments.searchTermMatchType),
        impressions: num(m.impressions), clicks: num(m.clicks), cost: money(m.costMicros), conversions: round(m.conversions, 2),
      };
    }), 'cost');

    const total = Object.values(written).reduce((a, b) => a + b, 0);
    await logSync('website-ads', 'OK', total, `${dates[0]} to ${dates[dates.length - 1]}: ${JSON.stringify(written)}`);
    return res.status(200).json({ ok: true, from: dates[0], to: dates[dates.length - 1], written });
  } catch (e) {
    await logSync('website-ads', 'ERROR', 0, e.message);
    return res.status(500).json({ ok: false, error: e.message, written });
  }
}

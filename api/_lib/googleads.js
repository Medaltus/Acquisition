/**
 * api/_lib/googleads.js
 *
 * Google Ads API access for the Medaltus account (864-165-1215, under manager 627-455-7152).
 * Shared by the daily Ads job (website-ads.js) and the lead search lookup (website-search-clues.js).
 * Env: GOOGLE_ADS_DEVELOPER_TOKEN, GOOGLE_ADS_CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET, GOOGLE_ADS_REFRESH_TOKEN
 */
export const API_VERSION = 'v26';
export const CUSTOMER_ID = '8641651215';
export const MANAGER_ID = '6274557152';

function env(name) {
  const v = (process.env[name] || '').trim();
  if (!v) throw new Error(`Missing ${name} env var`);
  return v;
}

export async function adsToken() {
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

export async function gaql(token, query) {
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

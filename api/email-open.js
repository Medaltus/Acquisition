/**
 * api/email-open.js
 *
 * Open tracking for outreach emails sent by hand from Gmail.
 * The dashboard gives a 1x1 invisible image for each brand and email step:
 *   GET /api/email-open?b=<brand_id>&s=<e1|e2|e3|e4>&k=<signature>
 * When the recipient's email app loads the image, the open is logged to the "Email Opens" tab
 * of the Brand Scanner sheet. The signature stops anyone from logging opens for made-up brands.
 * The image is always returned, logged or not, so an email never shows a broken image.
 */
import crypto from 'node:crypto';
import { readTab, appendRows, listTabs, addTab, writeHeaderCells } from './_lib/sheets.js';
import { TABS } from './_lib/schema.js';
import { nowIso } from './_lib/util.js';

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const STEPS = ['e1', 'e2', 'e3', 'e4'];
const HEADERS = ['brand_id', 'step', 'opened_at', 'user_agent'];

export function pixelKey(brandId, step) {
  const secret = (process.env.CRON_SECRET || '').trim();
  return crypto.createHmac('sha256', `email-open:${secret}`).update(`${brandId}|${step}`).digest('hex').slice(0, 20);
}

export function pixelUrl(base, brandId, step) {
  return `${base}/api/email-open?b=${encodeURIComponent(brandId)}&s=${step}&k=${pixelKey(brandId, step)}`;
}

export default async function handler(req, res) {
  const { b = '', s = '', k = '' } = req.query || {};
  try {
    const ok = b && STEPS.includes(s) && (process.env.CRON_SECRET || '').trim()
      && crypto.timingSafeEqual(Buffer.from(String(k).padEnd(20).slice(0, 20)), Buffer.from(pixelKey(b, s)));
    if (ok) {
      if (!(await listTabs()).includes(TABS.OPENS)) { await addTab(TABS.OPENS); await writeHeaderCells(TABS.OPENS, 0, HEADERS); }
      const tab = await readTab(TABS.OPENS);
      await appendRows(TABS.OPENS, tab.headers.length ? tab.headers : HEADERS, [{
        brand_id: String(b), step: s, opened_at: nowIso(), user_agent: String(req.headers['user-agent'] || '').slice(0, 200) }]);
    }
  } catch (e) {
    console.error('email-open:', e.message);
  }
  res.setHeader('Content-Type', 'image/gif');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.status(200).send(GIF);
}

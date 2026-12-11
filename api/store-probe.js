/**
 * api/store-probe.js
 *
 * Test: can the server read an Amazon product page and find the brand store link?
 * Reads a few fixed listings only (no input), so it is safe to leave open while we test.
 * GET /api/store-probe
 */
import { fetchText } from './_lib/util.js';

const TEST_ASINS = ['B0BHGNNBBG', 'B07HJFDRX5', 'B0B3ZM5NY2', 'B0FR1TY36D']; // Everyday Oil listings, Exponent's serum

export default async function handler(req, res) {
  const out = [];
  for (const asin of TEST_ASINS) {
    const t0 = Date.now();
    const r = await fetchText(`https://www.amazon.com/dp/${asin}`, { timeout: 12000, retries: 0 });
    const text = r.text || '';
    out.push({
      asin, status: r.status, ms: Date.now() - t0, bytes: text.length,
      blocked: /validateCaptcha|Robot Check|Type the characters you see/i.test(text),
      byline: /id="bylineInfo"/.test(text),
      store: (text.match(/href="(\/stores\/[^"?#]*\/page\/[0-9A-Fa-f-]{36})/) || [])[1] || '',
      storeName: (text.match(/Visit the (.{1,60}?) Store/) || [])[1] || '',
      title: ((text.match(/<title>([^<]{0,120})/) || [])[1] || '').trim(),
      addToCart: /id="add-to-cart-button"/.test(text),
      unavailable: /Currently unavailable/i.test(text),
      wholeFoods: /Whole Foods Market/i.test(text),
      soldBy: (text.match(/(?:Sold by|merchant-info)[\s\S]{0,400}?>([^<>]{2,60})<\/(?:a|span)>/) || [])[1]?.trim() || '',
      price: (text.match(/class="a-offscreen">\$([\d.,]+)/) || [])[1] || '',
      error: r.error || '',
    });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ at: new Date().toISOString(), results: out });
}

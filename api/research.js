/**
 * api/research.js
 *
 * Post-call Amazon competitor research and sales projections for one brand (brand page, Research tab).
 * Runs only when someone clicks a button: nothing here is scheduled. Logic in _lib/research.js.
 *
 * GET  ?brand_id=…  -> { types: [{ id, status, type, picks, keywords, projection, updated_at }] }
 * POST { action:'plan', brand_id }                         groups website products into exact-form product types (replaces any plan)
 * POST { action:'save_type', brand_id, type_id, type }      edits a type (name, form, phrase, exclude, category, lo, hi, skus)
 * POST { action:'add_type', brand_id }                      adds an empty type to fill in by hand
 * POST { action:'delete_type', brand_id, type_id }
 * POST { action:'add_product', brand_id, type_id, url } or { …, title, price }   adds a website product to a type by its page link
 *   (Shopify product pages are read for name and price; works for products hidden from the store's product list), or by hand
 * POST { action:'run', brand_id, type_id, depth: 3|10 }     competitors, leaders, benchmark, keywords (3 Helium 10 calls)
 * POST { action:'drop', brand_id, type_id, list:'comps'|'leaders', asin }  swaps in the next listing in line
 * POST { action:'bench', brand_id, type_id, bench }         sets the benchmark by hand (blank = back to the research value)
 * POST { action:'workbook', brand_id }                      saves the competitor workbook to the brand's files (Medaltus resources)
 */
import { isDashboardAuthorized, nowIso } from './_lib/util.js';
import { readTab, appendRows, updateRows, deleteRows, listTabs, addTab, writeHeaderCells } from './_lib/sheets.js';
import { TABS } from './_lib/schema.js';
import { helium10Ready } from './_lib/helium10.js';
import { planTypes, researchType, dropPick, projectType } from './_lib/research.js';
import { buildWorkbook, workbookName } from './_lib/research-workbook.js';
import { rootFolder, brandFolder, folderFiles, startUpload, trashFile, ROOT_FOLDER_NAME, serviceEmail } from './_lib/drive.js';

const TAB = TABS.RESEARCH;
const COLS = ['brand_id', 'type_id', 'status', 'updated_at', 'type', 'picks', 'keywords', 'projection'];
const J = v => JSON.stringify(v ?? null);
const P = s => { try { return JSON.parse(s || 'null'); } catch { return null; } };

async function ensureTab() {
  if (!(await listTabs()).includes(TAB)) { await addTab(TAB); await writeHeaderCells(TAB, 0, COLS); }
  const t = await readTab(TAB);
  if (!t.headers.length) { await writeHeaderCells(TAB, 0, COLS); return readTab(TAB); }
  return t;
}
const view = r => ({ id: r.type_id, status: r.status, updated_at: r.updated_at, type: P(r.type), picks: P(r.picks), keywords: P(r.keywords), projection: P(r.projection) || [] });

export default async function handler(req, res) {
  if (!isDashboardAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const b = req.method === 'POST' ? (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {})) : (req.query || {});
    const id = String(b.brand_id || '').trim();
    if (!id) return res.status(400).json({ error: 'brand_id is required' });
    const tab = await ensureTab();
    const mine = () => tab.rows.filter(r => r.brand_id === id).sort((x, y) => String(x.type_id).localeCompare(String(y.type_id), undefined, { numeric: true }));
    const out = () => res.status(200).json({ types: mine().map(view) });
    if (req.method === 'GET') return out();

    const brand = (await readTab(TABS.BRANDS)).rows.find(r => r.brand_id === id);
    if (!brand) return res.status(404).json({ error: 'Brand not found' });
    const row = mine().find(r => r.type_id === String(b.type_id || ''));
    // Find the row again right before writing: a run takes a minute, and rows can move in the meantime
    // (another type added or removed), so a row number read at the start could point at a different type by then
    const save = async (r, data) => {
      const fresh = (await readTab(TAB)).rows.find(x => x.brand_id === id && x.type_id === r.type_id);
      if (!fresh) throw new Error('This product type was removed while it was running. Nothing was saved.');
      await updateRows(TAB, tab.headers, [{ row: fresh._row, data: { ...data, updated_at: nowIso() } }]);
      Object.assign(r, data);
    };

    switch (b.action) {
      case 'plan': {
        const products = (await readTab(TABS.PRODUCTS)).rows.filter(p => p.brand_id === id);
        // Types already researched are kept (with their research); only types not run yet are replaced
        const keep = mine().filter(r => r.status === 'Done');
        const keepNames = new Set(keep.map(r => String(P(r.type)?.name || '').toLowerCase()));
        let n = Math.max(0, ...keep.map(r => Number(String(r.type_id).slice(1)) || 0));
        const types = (await planTypes(brand, products)).filter(t => !keepNames.has(t.name.toLowerCase())).map(t => ({ ...t, id: `t${++n}` }));
        await deleteRows(TAB, mine().filter(r => r.status !== 'Done').map(r => r._row));
        await appendRows(TAB, tab.headers, types.map(t => ({ brand_id: id, type_id: t.id, status: 'Planned', updated_at: nowIso(), type: J(t), picks: '', keywords: '', projection: '' })));
        tab.rows = (await readTab(TAB)).rows;
        return out();
      }
      case 'add_type': {
        const n = Math.max(0, ...mine().map(r => Number(String(r.type_id).slice(1)) || 0)) + 1;
        const t = { id: `t${n}`, name: 'New product type', form: '', phrase: '', exclude: '', category: '', lo: 0, hi: 0, skus: [] };
        await appendRows(TAB, tab.headers, [{ brand_id: id, type_id: t.id, status: 'Planned', updated_at: nowIso(), type: J(t) }]);
        tab.rows.push({ brand_id: id, type_id: t.id, status: 'Planned', type: J(t) });
        return out();
      }
      case 'delete_type': {
        if (!row) return res.status(404).json({ error: 'Product type not found' });
        await deleteRows(TAB, [row._row]);
        tab.rows = tab.rows.filter(r => r !== row);
        return out();
      }
      case 'save_type': {
        if (!row) return res.status(404).json({ error: 'Product type not found' });
        const prev = P(row.type) || {}, t = b.type || {};
        const type = { ...prev, ...['name', 'form', 'phrase', 'exclude', 'category'].reduce((o, k) => (t[k] !== undefined ? { ...o, [k]: String(t[k]).trim() } : o), {}),
          ...(t.lo !== undefined ? { lo: Number(t.lo) || 0 } : {}), ...(t.hi !== undefined ? { hi: Number(t.hi) || 0 } : {}),
          ...(t.reviews !== undefined ? { reviews: String(t.reviews).trim() === '' ? '' : Math.max(0, Math.round(Number(t.reviews) || 0)) } : {}),
          ...(t.asin !== undefined ? { asin: (String(t.asin).toUpperCase().match(/\b[A-Z0-9]{10}\b/) || [''])[0] } : {}),
          ...(Array.isArray(t.skus) ? { skus: t.skus.map(s => ({ title: String(s.title || '').trim(), price: Number(s.price) || 0 })).filter(s => s.title) } : {}), id: row.type_id };
        const picks = P(row.picks);
        await save(row, { type: J(type), ...(picks ? { projection: J(projectType(type, picks)) } : {}) });
        return out();
      }
      case 'add_product': {
        if (!row) return res.status(404).json({ error: 'Product type not found' });
        const type = P(row.type) || {};
        let add = [];
        const url = String(b.url || '').trim();
        if (url) {
          if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Paste the full product page link' });
          const clean = url.split(/[?#]/)[0].replace(/\/$/, '');
          const r = await fetch(`${clean}.json`, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MedaltusBot/1.0)', Accept: 'application/json' } }).catch(() => null);
          const prod = r && r.ok ? (await r.json().catch(() => null))?.product : null;
          if (!prod) return res.status(422).json({ error: 'Could not read that page. Add the product by name and price instead.' });
          const vs = (prod.variants || []).filter(v => Number(v.price) > 0);
          add = (vs.length ? vs : [{ title: '', price: 0 }]).map(v => ({
            title: [prod.title, v.title && !/default/i.test(v.title) ? v.title : ''].filter(Boolean).join(' · '), price: Number(v.price) || 0 }));
        } else if (String(b.title || '').trim()) {
          add = [{ title: String(b.title).trim().slice(0, 160), price: Number(b.price) || 0 }];
        } else return res.status(400).json({ error: 'Paste a product link, or a name and price' });
        const have = new Set((type.skus || []).map(x => x.title.toLowerCase()));
        type.skus = [...(type.skus || []), ...add.filter(x => !have.has(x.title.toLowerCase()))];
        const prices = type.skus.map(x => x.price).filter(x => x > 0);
        if (!type.lo && prices.length) type.lo = Math.floor(Math.min(...prices) * 0.75);
        if (!type.hi && prices.length) type.hi = Math.ceil(Math.max(...prices) * 1.25);
        const picks = P(row.picks);
        await save(row, { type: J(type), ...(picks ? { projection: J(projectType(type, picks)) } : {}) });
        return out();
      }
      case 'run': {
        if (!row) return res.status(404).json({ error: 'Product type not found' });
        if (!await helium10Ready()) return res.status(409).json({ error: 'Helium 10 is not connected. Open /api/h10-connect to connect it.' });
        const type = P(row.type);
        if (!type?.phrase) return res.status(400).json({ error: 'Add the Amazon search phrase for this product type first.' });
        const r = await researchType(brand, type, b.depth);
        await save(row, { status: 'Done', picks: J(r.picks), keywords: J(r.keywords), projection: J(projectType(type, r.picks)) });
        return out();
      }
      case 'drop': {
        const picks = row && P(row.picks);
        if (!picks) return res.status(404).json({ error: 'Run this product type first' });
        const next = dropPick(picks, b.list === 'leaders' ? 'leaders' : 'comps', String(b.asin || ''));
        await save(row, { picks: J(next) });
        return out();
      }
      case 'bench': {
        const picks = row && P(row.picks);
        if (!picks) return res.status(404).json({ error: 'Run this product type first' });
        const v = String(b.bench ?? '').trim();
        const next = { ...picks, bench: v === '' ? picks.bench_auto : Math.max(0, Math.round(Number(v) || 0)), bench_manual: v !== '' };
        await save(row, { picks: J(next), projection: J(projectType(P(row.type), next)) });
        return out();
      }
      case 'workbook': {
        const done = mine().filter(r => r.status === 'Done').map(view);
        if (!done.length) return res.status(400).json({ error: 'Run at least one product type first' });
        const root = await rootFolder();
        if (!root) return res.status(409).json({ error: `Share the "${ROOT_FOLDER_NAME}" folder with ${serviceEmail()} first.` });
        const buf = await buildWorkbook(brand, done);
        const name = workbookName(brand.brand_name);
        const folder = await brandFolder(root.id, id, brand.brand_name, true);
        for (const f of await folderFiles(folder.id)) if (f.name === name) await trashFile(folder.id, f.id);
        const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        const url = await startUpload(folder.id, name, mime, buf.length, '', 'medaltus');
        const put = await fetch(url, { method: 'PUT', headers: { 'Content-Type': mime }, body: buf });
        if (!put.ok) throw new Error(`Drive upload failed (${put.status})`);
        return res.status(200).json({ ok: true, name });
      }
      default: return res.status(400).json({ error: 'Unknown action' });
    }
  } catch (err) {
    console.error('research error:', err);
    res.status(500).json({ error: err.message });
  }
}

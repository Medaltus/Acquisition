/**
 * api/_lib/research-workbook.js
 *
 * Builds the "YYYY-MM Medaltus + [Brand] Amazon Competitor Research.xlsx" workbook from a brand's Research rows:
 * a Sales Projections tab (live formulas) and one tab per product type with category leaders, current competitors,
 * the benchmark and the three keyword lists. Internal working file: it names Helium 10 as the source.
 */
import ExcelJS from 'exceljs';

const NAVY = 'FF0B1F5C', GREEN = 'FF2EE59D', SAND = 'FFF3EDE4', GRID = 'FFDDE3EE';
const FONT = 'Arial';

export function shortBrand(name) {
  return String(name || '').replace(/\s*(\+|&)\s*co\.?$/i, '').replace(/,?\s*(inc|llc|ltd|co)\.?$/i, '').trim() || String(name || '');
}
export function workbookName(brandName, d = new Date()) {
  return `${d.toISOString().slice(0, 7)} Medaltus + ${shortBrand(brandName)} Amazon Competitor Research.xlsx`;
}
function abbr(name) {
  const w = shortBrand(name).split(/\s+/).filter(Boolean);
  return (w.length > 1 ? w.map(x => x[0]).join('') : w[0].slice(0, 3)).toUpperCase().slice(0, 4);
}
const tabName = (brand, type, used) => {
  let base = `${abbr(brand)} - ${type}`.replace(/[\\/?*[\]:]/g, '').slice(0, 31), t = base, i = 2;
  while (used.has(t.toLowerCase())) t = `${base.slice(0, 28)} ${i++}`;
  used.add(t.toLowerCase()); return t;
};

function head(ws, row, cols) {
  const r = ws.getRow(row);
  cols.forEach((c, i) => { const cell = r.getCell(i + 1); cell.value = c; cell.font = { name: FONT, bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } }; cell.alignment = { vertical: 'middle', wrapText: true }; });
  r.height = 28;
}
function band(ws, row, text, n) {
  ws.mergeCells(row, 1, row, n);
  const c = ws.getCell(row, 1); c.value = text;
  c.font = { name: FONT, bold: true, size: 11, color: { argb: NAVY } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: SAND } };
}
function body(ws, from, to, n) {
  for (let r = from; r <= to; r++) for (let c = 1; c <= n; c++) {
    const cell = ws.getCell(r, c); cell.font = { name: FONT, size: 10, ...(cell.font || {}), name: FONT };
    cell.border = { bottom: { style: 'thin', color: { argb: GRID } } }; cell.alignment = { vertical: 'top', wrapText: c === 3 };
  }
}

export async function buildWorkbook(brand, rows) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Medaltus';
  const used = new Set(['sales projections']);
  const sum = wb.addWorksheet('Sales Projections');
  sum.columns = [{ width: 26 }, { width: 52 }, { width: 11 }, { width: 13 }, { width: 13 }, { width: 14 }, { width: 13 }, { width: 14 }];
  sum.getCell('A1').value = `${brand.brand_name}: Amazon sales projections`;
  sum.getCell('A1').font = { name: FONT, bold: true, size: 14, color: { argb: NAVY } };
  sum.getCell('A2').value = 'Year 1 units = 75% of the benchmark’s monthly units, taken as the whole year (blue cell on each row). Year 2 = year 1 x 1.5. Prices are the brand’s website prices. Edit a benchmark or price and the totals update.';
  sum.getCell('A2').font = { name: FONT, size: 9, italic: true, color: { argb: 'FF5B6475' } };
  sum.mergeCells('A2:H2'); sum.getRow(2).height = 30; sum.getCell('A2').alignment = { wrapText: true, vertical: 'top' };
  head(sum, 4, ['Product type', 'Product', 'MSRP', 'Benchmark units / mo', 'Year 1 units', 'Year 1 sales', 'Year 2 units', 'Year 2 sales']);
  let r = 5;
  const first = r;
  for (const row of rows) {
    const type = row.type, picks = row.picks || {};
    for (const s of type.skus || []) {
      sum.getCell(r, 1).value = type.name; sum.getCell(r, 2).value = s.title;
      sum.getCell(r, 3).value = Number(s.price) || 0; sum.getCell(r, 3).numFmt = '$#,##0.00';
      sum.getCell(r, 4).value = Number(picks.bench) || 0; sum.getCell(r, 4).font = { name: FONT, size: 10, color: { argb: 'FF0000FF' } };
      sum.getCell(r, 5).value = { formula: `ROUND(D${r}*0.75,0)` };
      sum.getCell(r, 6).value = { formula: `E${r}*C${r}` }; sum.getCell(r, 6).numFmt = '$#,##0';
      sum.getCell(r, 7).value = { formula: `ROUND(E${r}*1.5,0)` };
      sum.getCell(r, 8).value = { formula: `G${r}*C${r}` }; sum.getCell(r, 8).numFmt = '$#,##0';
      r++;
    }
  }
  body(sum, first, r - 1, 8);
  sum.getCell(r, 1).value = 'Total';
  for (const [c, L] of [[5, 'E'], [6, 'F'], [7, 'G'], [8, 'H']]) {
    sum.getCell(r, c).value = { formula: `SUM(${L}${first}:${L}${r - 1})` };
    sum.getCell(r, c).numFmt = c % 2 ? '#,##0' : '$#,##0';
  }
  for (let c = 1; c <= 8; c++) { const cell = sum.getCell(r, c); cell.font = { name: FONT, bold: true, size: 10 }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: GREEN } }; }
  sum.views = [{ state: 'frozen', ySplit: 4 }];

  for (const row of rows) {
    const type = row.type, p = row.picks || {}, kw = row.keywords || {};
    const ws = wb.addWorksheet(tabName(brand.brand_name, type.name, used));
    ws.columns = [{ width: 13 }, { width: 22 }, { width: 58 }, { width: 10 }, { width: 10 }, { width: 8 }, { width: 14 }, { width: 13 }];
    ws.getCell('A1').value = `${type.name}: ${type.form}`; ws.getCell('A1').font = { name: FONT, bold: true, size: 14, color: { argb: NAVY } };
    ws.getCell('A2').value = `Searched “${type.phrase}”, $${type.lo}–$${type.hi}${type.exclude ? `, excluding ${type.exclude}` : ''}. ${p.pool_n || 0} same-form listings, ${p.launch_n || 0} at launch level (under 300 reviews). Source: Helium 10, ${String(p.ran_at || '').slice(0, 10)}.`;
    ws.getCell('A2').font = { name: FONT, size: 9, italic: true, color: { argb: 'FF5B6475' } }; ws.mergeCells('A2:H2');
    ws.getCell('A3').value = 'Benchmark (median units / mo of launch-level listings)'; ws.getCell('A3').font = { name: FONT, bold: true, size: 10 }; ws.mergeCells('A3:C3');
    ws.getCell('D3').value = Number(p.bench) || 0; ws.getCell('D3').font = { name: FONT, bold: true, size: 10, color: { argb: 'FF0000FF' } };
    const cols = ['ASIN', 'Brand', 'Product', 'Price', 'Reviews', 'Rating', 'Units sold / mo', 'Amazon link'];
    let at = 5;
    for (const [label, list] of [['Category leaders (top sellers in this price range, one per brand)', p.leaders || []], ['Current competitors (launch level, under 300 reviews, one per brand)', p.comps || []]]) {
      band(ws, at, label, 8); head(ws, at + 1, cols);
      list.forEach((x, i) => {
        const rr = at + 2 + i;
        [x.asin, x.brand, x.title, x.price, x.reviews, x.rating || '', x.units_mo].forEach((v, c) => { ws.getCell(rr, c + 1).value = v; });
        ws.getCell(rr, 4).numFmt = '$#,##0.00'; ws.getCell(rr, 5).numFmt = '#,##0'; ws.getCell(rr, 7).numFmt = '#,##0';
        ws.getCell(rr, 8).value = { text: 'Open', hyperlink: `https://www.amazon.com/dp/${x.asin}` };
      });
      body(ws, at + 2, at + 1 + Math.max(list.length, 1), 8);
      list.forEach((_, i) => { ws.getCell(at + 2 + i, 8).font = { name: FONT, size: 10, color: { argb: 'FF1155CC' }, underline: true }; });
      at += 3 + Math.max(list.length, 1);
    }
    for (const [label, list] of [['Top 20 keywords', kw.top || []], ['Opportunity keywords (lowest competition, 300+ searches)', kw.opp || []], ['Reach for the stars keywords (5,000+ searches and competing products)', kw.reach || []]]) {
      band(ws, at, label, 8); head(ws, at + 1, ['#', '', 'Keyword', 'Searches / mo', 'Competing products']);
      list.forEach((k, j) => {
        const rr = at + 2 + j;
        ws.getCell(rr, 1).value = j + 1; ws.getCell(rr, 3).value = k.p; ws.getCell(rr, 4).value = k.sv; ws.getCell(rr, 5).value = k.cp;
        ws.getCell(rr, 4).numFmt = '#,##0'; ws.getCell(rr, 5).numFmt = '#,##0';
      });
      body(ws, at + 2, at + 1 + Math.max(list.length, 1), 5);
      at += 3 + Math.max(list.length, 1);
    }
    ws.views = [{ state: 'frozen', ySplit: 3 }];
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

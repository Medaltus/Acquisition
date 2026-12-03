/**
 * apps-script/email-log.gs
 *
 * Logs every email between you and a brand in the Brand Scanner sheet to its "Email Log" tab,
 * so the dashboard shows when you emailed a brand and whether they replied.
 *
 * Runs in YOUR Gmail account (Apps Script runs as whoever installs it), every 15 minutes.
 * Anyone else who emails brands (e.g. your CRO) can install the same script in their account:
 * messages are logged once, by Gmail message ID, so a thread you're both on isn't doubled.
 *
 * A message is logged when someone outside medaltus.com on it matches a brand by:
 *   - email domain = the brand's website domain (e.g. victoire@mantleskin.com -> mantleskin.com), or
 *   - the exact address in the brand's contact_email / role_emails, or the Contacts tab
 *     (needed for people writing from gmail.com, outlook.com and similar).
 * Only who, when and the subject line are logged. Email bodies are never copied.
 *
 * Setup, once:
 *   1. script.google.com > New project > paste this file over the default code > Save.
 *   2. Choose installTrigger in the function menu > Run > allow access to Gmail and Sheets.
 *   3. Choose backfill > Run, to log the last 60 days.
 */
const SHEET_ID = '1E-8rKqGNJO6qkUnYj4TxFMRQEqPzR-3Mj9zs2IJwXFk';
const LOG_TAB = 'Email Log';
const HEADERS = ['message_id', 'thread_id', 'brand_id', 'brand_name', 'direction', 'sent_at', 'from', 'to', 'cc',
  'subject', 'gmail_url', 'logged_by', 'logged_at'];
const OUR_DOMAINS = ['medaltus.com'];
const FREE_MAIL = ['gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com', 'icloud.com',
  'me.com', 'aol.com', 'msn.com', 'proton.me', 'protonmail.com'];
const SEARCH = '-in:spam -in:trash -category:promotions -category:social -category:forums';

function installTrigger() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'logRecent').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('logRecent').timeBased().everyMinutes(15).create();
  logRecent();
}

function logRecent() { run_('newer_than:2d ' + SEARCH, 300); }
function backfill() { run_('newer_than:60d ' + SEARCH, 2000); }

function run_(query, maxThreads) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    const ss = SpreadsheetApp.openById(SHEET_ID);
    const log = logSheet_(ss);
    const brands = brandIndex_(ss);
    const seen = new Set(log.getLastRow() > 1 ? log.getRange(2, 1, log.getLastRow() - 1, 1).getValues().map(r => String(r[0])) : []);
    const me = Session.getEffectiveUser().getEmail();
    const now = new Date().toISOString();
    const rows = [];
    for (let start = 0; start < maxThreads; start += 100) {
      const threads = GmailApp.search(query, start, 100);
      if (!threads.length) break;
      GmailApp.getMessagesForThreads(threads).forEach((msgs, i) => msgs.forEach(m => {
        const id = m.getId();
        if (seen.has(id) || m.isDraft()) return;
        const from = addresses_(m.getFrom()), to = addresses_(m.getTo()), cc = addresses_(m.getCc());
        const outside = from.concat(to, cc).filter(a => !OUR_DOMAINS.includes(domain_(a)));
        if (!outside.length) return;                       // internal email only
        const brand = outside.map(a => brands.byEmail[a] || (!FREE_MAIL.includes(domain_(a)) && brands.byDomain[domain_(a)])).find(Boolean);
        if (!brand) return;
        const sent = from.some(a => OUR_DOMAINS.includes(domain_(a)));
        seen.add(id);
        rows.push([id, threads[i].getId(), brand.id, brand.name, sent ? 'Sent' : 'Received', m.getDate().toISOString(),
          from.join(', '), to.join(', '), cc.join(', '), m.getSubject(),
          'https://mail.google.com/mail/u/0/#all/' + threads[i].getId(), me, now]);
      }));
      if (threads.length < 100) break;
    }
    if (rows.length) log.getRange(log.getLastRow() + 1, 1, rows.length, HEADERS.length).setValues(rows);
    console.log('Logged ' + rows.length + ' messages');
  } finally {
    lock.releaseLock();
  }
}

function logSheet_(ss) {
  let sh = ss.getSheetByName(LOG_TAB);
  if (!sh) {
    sh = ss.insertSheet(LOG_TAB);
    // Only the columns we use: a sheet counts every cell toward its 10 million cell limit, empty or not
    if (sh.getMaxColumns() > HEADERS.length) sh.deleteColumns(HEADERS.length + 1, sh.getMaxColumns() - HEADERS.length);
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

/** Brands tab + Contacts tab -> lookups by website domain and by exact email address. */
function brandIndex_(ss) {
  const byDomain = {}, byEmail = {};
  const read = name => {
    const sh = ss.getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return [];
    const v = sh.getDataRange().getValues(), h = v[0].map(String);
    return v.slice(1).map(r => Object.fromEntries(h.map((k, i) => [k, r[i]])));
  };
  const names = {};
  read('Brands').forEach(b => {
    if (!b.brand_id || b.discovery_status === 'Duplicate') return;
    const brand = { id: String(b.brand_id), name: String(b.brand_name) };
    names[brand.id] = brand.name;
    const d = siteDomain_(b.website_url);
    if (d && !FREE_MAIL.includes(d) && !byDomain[d]) byDomain[d] = brand;
    [b.contact_email, b.role_emails].join(',').split(/[,;\s]+/).map(e => e.trim().toLowerCase()).filter(e => e.includes('@'))
      .forEach(e => { byEmail[e] = byEmail[e] || brand; });
  });
  read('Contacts').forEach(c => {
    const e = String(c.email || '').trim().toLowerCase();
    if (e.includes('@') && c.brand_id && !byEmail[e]) byEmail[e] = { id: String(c.brand_id), name: names[c.brand_id] || String(c.brand_name) };
  });
  return { byDomain, byEmail };
}

function addresses_(s) { return (String(s || '').match(/[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || []).map(a => a.toLowerCase()); }
function domain_(a) { return a.split('@')[1].replace(/^(www|mail|email|m)\./, ''); }
function siteDomain_(u) {
  const m = String(u || '').toLowerCase().match(/^(?:https?:\/\/)?(?:www\.)?([^\/?#:]+)/);
  return m ? m[1] : '';
}

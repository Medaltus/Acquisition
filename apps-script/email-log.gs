/**
 * apps-script/email-log.gs
 *
 * Logs every email between you and an inbound lead to the "Email Log" tab of the Jaclyn Email Log sheet,
 * so the dashboard shows when you emailed a lead and whether they replied. Inbound leads (and their contacts)
 * are read from the Brand Scanner sheet; nothing is written there.
 *
 * Runs in YOUR Gmail account (Apps Script runs as whoever installs it), every 15 minutes.
 * Anyone else who emails brands (e.g. your CRO) can install the same script in their account:
 * messages are logged once, by Gmail message ID, so a thread you're both on isn't doubled.
 *
 * A message is logged when someone outside medaltus.com on it matches an inbound lead by:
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
const SCANNER_SHEET_ID = '1E-8rKqGNJO6qkUnYj4TxFMRQEqPzR-3Mj9zs2IJwXFk';   // Brand Scanner: read only
const LOG_SHEET_ID = '1XY5fAKDoTyIe-9ZCg2n4CnncZGzJmySnF9THx7vpRSw';       // Jaclyn Email Log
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
    const log = logSheet_(SpreadsheetApp.openById(LOG_SHEET_ID));
    const brands = brandIndex_(SpreadsheetApp.openById(SCANNER_SHEET_ID));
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
    // A brand-new sheet has one empty "Sheet1": use it rather than adding a second tab
    const blank = ss.getSheets().length === 1 && ss.getSheets()[0].getLastRow() === 0 ? ss.getSheets()[0] : null;
    sh = blank ? blank.setName(LOG_TAB) : ss.insertSheet(LOG_TAB);
    // Only the columns we use: a sheet counts every cell toward its 10 million cell limit, empty or not
    if (sh.getMaxColumns() > HEADERS.length) sh.deleteColumns(HEADERS.length + 1, sh.getMaxColumns() - HEADERS.length);
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

/** Inbound leads in the Brands tab, plus their people in the Contacts tab -> lookups by website domain and exact email. */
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
    if (!b.brand_id || !b.inbound_at || b.discovery_status === 'Duplicate') return;   // inbound leads only
    const brand = { id: String(b.brand_id), name: String(b.brand_name) };
    names[brand.id] = brand.name;
    const d = siteDomain_(b.website_url);
    if (d && !FREE_MAIL.includes(d) && !byDomain[d]) byDomain[d] = brand;
    [b.contact_email, b.role_emails].join(',').split(/[,;\s]+/).map(e => e.trim().toLowerCase()).filter(e => e.includes('@'))
      .forEach(e => { byEmail[e] = byEmail[e] || brand; });
  });
  read('Contacts').forEach(c => {
    const e = String(c.email || '').trim().toLowerCase();
    if (e.includes('@') && names[c.brand_id] && !byEmail[e]) byEmail[e] = { id: String(c.brand_id), name: names[c.brand_id] };
  });
  return { byDomain, byEmail };
}

function addresses_(s) { return (String(s || '').match(/[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || []).map(a => a.toLowerCase()); }
function domain_(a) { return a.split('@')[1].replace(/^(www|mail|email|m)\./, ''); }
function siteDomain_(u) {
  const m = String(u || '').toLowerCase().match(/^(?:https?:\/\/)?(?:www\.)?([^\/?#:]+)/);
  return m ? m[1] : '';
}

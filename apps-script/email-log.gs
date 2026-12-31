/**
 * apps-script/email-log.gs
 *
 * Logs every email between you and a lead (inbound, or an outbound prospect we've started on) to the Jaclyn Email Log sheet: what you send goes on the
 * "Sent" tab, what they send back goes on the "Replies" tab (with how many hours they took to answer),
 * so the dashboard shows when you emailed a lead and whether they replied. Leads (and their contacts)
 * are read from the Brand Scanner sheet; nothing is written there.
 *
 * Runs in YOUR Gmail account (Apps Script runs as whoever installs it), every 15 minutes.
 * Anyone else who emails brands (e.g. your CRO) can install the same script in their account:
 * messages are logged once, by Gmail message ID, so a thread you're both on isn't doubled.
 *
 * Which brands count: every inbound lead, plus outbound prospects with an outreach status past "Not Contacted" or an
 * outbound flow set up on the dashboard. Current partners are left out on purpose (day-to-day mail would fill the log).
 * Mail you're cc'd or bcc'd on counts the same as mail you send or receive (e.g. your CRO replying to a lead).
 * A message is logged when someone outside medaltus.com on it matches one of those brands by:
 *   - email domain = the brand's website domain (e.g. victoire@mantleskin.com -> mantleskin.com), or
 *   - the exact address in the brand's contact_email / role_emails, or the Contacts tab, or
 *   - for someone writing from a personal address (gmail.com, outlook.com and similar) that isn't saved: their name on the
 *     email matching a lead's contact, or the lead's brand name in the subject ("Medaltus X Photogenics"), or
 *   - the thread: once any message in a thread matches a lead, the rest of that thread is logged for it too.
 * Only mail in YOUR mailbox can be logged: emails in a thread from before you were added aren't there. Whoever else
 * emails leads should install this script in their own Gmail to fill those in.
 * Each row keeps a short preview of the message itself (quoted earlier emails are cut off) and a Gmail link.
 * Outreach is sent by hand from Gmail, so this log is also how the dashboard's Outbound Leads tracks each brand: emails you
 * send fill in Email 1-4, their replies stop the sequence, and Gmail's "message not delivered" notices are logged on the
 * Replies tab (from mailer-daemon) so a bounced address shows as Bounced. The contact address saved on a brand's outreach
 * flow counts too, even if it isn't on the Brands tab.
 *
 * It also logs calls on your Google Calendar with a lead to the "Calls" tab (the last 60 days and the next 90),
 * so the dashboard knows when a call is booked, moved or cancelled without you entering it. An event counts when a guest
 * matches a lead the same way as email, or when the name in a booking-page title ("30 min with Jaclyn (Kassandra Ollivierre)")
 * or a guest's name matches a lead's contact name (people often book from a personal Gmail).
 *
 * Attachment names are logged too, so a partner opportunity (or proposal) attached to an email to a lead moves that lead to
 * "Proposal sent" on the dashboard by itself.
 *
 * Setup, once (and again after pasting a new version):
 *   1. script.google.com > New project > paste this file over the default code > Save.
 *   2. Choose installTrigger in the function menu > Run > allow access to Gmail, Calendar and Sheets.
 *   3. Choose backfill > Run, to log the last 60 days.
 *   4. (Once, after updating to the version with attachments) choose fillAttachments > Run.
 */
const SCANNER_SHEET_ID = '1E-8rKqGNJO6qkUnYj4TxFMRQEqPzR-3Mj9zs2IJwXFk';   // Brand Scanner: read only
const LOG_SHEET_ID = '1XY5fAKDoTyIe-9ZCg2n4CnncZGzJmySnF9THx7vpRSw';       // Jaclyn Email Log
const TABS = {
  Sent: { name: 'Sent', headers: ['message_id', 'thread_id', 'brand_id', 'brand_name', 'sent_at', 'from', 'to', 'cc',
    'subject', 'preview', 'gmail_url', 'logged_by', 'logged_at', 'attachments'] },
  Replies: { name: 'Replies', headers: ['message_id', 'thread_id', 'brand_id', 'brand_name', 'received_at', 'from', 'to', 'cc',
    'subject', 'preview', 'replying_to', 'hours_to_reply', 'gmail_url', 'logged_by', 'logged_at', 'attachments'] },
  Calls: { name: 'Calls', headers: ['event_id', 'brand_id', 'brand_name', 'start', 'end', 'title', 'guests', 'matched_by',
    'calendar_of', 'logged_at'] },
};
const CALL_DAYS_BACK = 60, CALL_DAYS_AHEAD = 90;
const OUR_DOMAINS = ['medaltus.com'];
// Team members who also email leads from another company's address (Josh Carter, CRO, writes from ozleebrands.com)
const OUR_ADDRESSES = ['jcarter@ozleebrands.com'];
function isOurs_(a) { a = String(a || '').toLowerCase(); return OUR_DOMAINS.includes(domain_(a)) || OUR_ADDRESSES.includes(a); }
const FREE_MAIL = ['gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com', 'icloud.com',
  'me.com', 'aol.com', 'msn.com', 'proton.me', 'protonmail.com'];
const SEARCH = '-in:spam -in:trash -category:promotions -category:social -category:forums';
const PREVIEW_CHARS = 600;

function installTrigger() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'logRecent').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('logRecent').timeBased().everyMinutes(15).create();
  logRecent();
}

function logRecent() { run_('newer_than:2d ' + SEARCH, 300); logCalls(); }
function backfill() { run_('newer_than:60d ' + SEARCH, 2000); logCalls(); }

/** Calls with leads on your calendar. The window is rewritten each run, so a moved or cancelled call updates too. */
function logCalls() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    const book = SpreadsheetApp.openById(LOG_SHEET_ID);
    const sh = tab_(book, TABS.Calls);
    const brands = brandIndex_(SpreadsheetApp.openById(SCANNER_SHEET_ID));
    const me = Session.getEffectiveUser().getEmail();
    const now = new Date(), from = new Date(now.getTime() - CALL_DAYS_BACK * 864e5), to = new Date(now.getTime() + CALL_DAYS_AHEAD * 864e5);
    const rows = [];
    CalendarApp.getDefaultCalendar().getEvents(from, to).forEach(ev => {
      if (ev.isAllDayEvent()) return;
      const guests = ev.getGuestList().map(g => ({ email: String(g.getEmail() || '').toLowerCase(), name: String(g.getName() || '') }))
        .filter(g => g.email && !isOurs_(g.email));
      const title = ev.getTitle();
      let brand = null, how = '';
      for (const g of guests) {
        brand = brands.byEmail[g.email] || (!FREE_MAIL.includes(domain_(g.email)) && brands.byDomain[domain_(g.email)]);
        if (brand) { how = 'guest email'; break; }
      }
      if (!brand) {
        const inTitle = (String(title).match(/\(([^)]+)\)\s*$/) || [])[1];
        const names = [inTitle].concat(guests.map(g => g.name)).map(norm_).filter(Boolean);
        brand = names.map(n => brands.byName[n]).find(Boolean) || null;
        if (brand) how = 'contact name';
      }
      if (!brand) return;
      rows.push([ev.getId() + '|' + ev.getStartTime().getTime(), brand.id, brand.name, ev.getStartTime().toISOString(), ev.getEndTime().toISOString(),
        title, guests.map(g => g.email).join(', '), how, me, now.toISOString()]);
    });
    // Keep rows from other people's calendars and from before the window; replace this calendar's window
    const old = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, TABS.Calls.headers.length).getValues() : [];
    const keep = old.filter(r => String(r[8]) !== me || new Date(r[3]) < from);
    if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, TABS.Calls.headers.length).clearContent();
    append_(sh, keep.concat(rows));
    console.log('Logged ' + rows.length + ' calls');
  } finally {
    lock.releaseLock();
  }
}
function norm_(s) { return String(s || '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim(); }

function run_(query, maxThreads) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    const book = SpreadsheetApp.openById(LOG_SHEET_ID);
    const sentTab = tab_(book, TABS.Sent), replyTab = tab_(book, TABS.Replies);
    const brands = brandIndex_(SpreadsheetApp.openById(SCANNER_SHEET_ID));
    const seen = new Set(ids_(sentTab).concat(ids_(replyTab)));
    const me = Session.getEffectiveUser().getEmail();
    const now = new Date().toISOString();
    const sentRows = [], replyRows = [];
    for (let start = 0; start < maxThreads; start += 100) {
      const threads = GmailApp.search(query, start, 100);
      if (!threads.length) break;
      GmailApp.getMessagesForThreads(threads).forEach((msgs, i) => {
        const threadId = threads[i].getId();
        // First pass: which lead each message belongs to. A thread that matches a lead anywhere counts for the whole thread,
        // so a reply from a personal address (or one we've never saved) in that thread is still logged.
        const info = msgs.filter(m => !m.isDraft()).map(m => {
          const from = addresses_(m.getFrom()), to = addresses_(m.getTo()), cc = addresses_(m.getCc());
          const ours = from.some(a => isOurs_(a));
          const bounce = !ours && from.some(a => /^(mailer-daemon|postmaster)@/.test(a));
          // A bounce notice names the address that failed in its text, not its headers
          const outside = (bounce ? addresses_(m.getPlainBody().slice(0, 3000)) : from.concat(to, cc)).filter(a => !isOurs_(a) && !/^(mailer-daemon|postmaster)@/.test(a));
          let brand = outside.map(a => brands.byEmail[a] || (!FREE_MAIL.includes(domain_(a)) && brands.byDomain[domain_(a)])).find(Boolean) || null;
          if (!brand && outside.length) {
            // Someone outside writing from a personal address: match the name on the email to a lead's contact,
            // or the lead's brand name in the subject (e.g. "Medaltus X Photogenics")
            brand = displayNames_([m.getFrom(), m.getTo(), m.getCc()].join(',')).map(n => brands.byName[n]).find(Boolean)
              || brandInSubject_(m.getSubject(), brands.bySubject) || null;
          }
          return { m, from, to, cc, ours, outside, brand };
        });
        const threadBrand = (info.find(x => x.brand) || {}).brand || null;
        let lastOurs = null;                               // our latest email earlier in this thread
        info.forEach(({ m, from, to, cc, ours, outside, brand }) => {
          const prevOurs = lastOurs;
          if (ours) lastOurs = m;
          const id = m.getId();
          if (seen.has(id)) return;
          if (!outside.length) return;                     // internal email only
          brand = brand || threadBrand;
          if (!brand) return;
          seen.add(id);
          const url = 'https://mail.google.com/mail/u/0/#all/' + threadId;
          const base = [id, threadId, brand.id, brand.name, m.getDate().toISOString(), from.join(', '), to.join(', '), cc.join(', '),
            m.getSubject(), preview_(m.getPlainBody())];
          const files = attachmentNames_(m);
          if (ours) sentRows.push(base.concat([url, me, now, files]));
          else replyRows.push(base.concat([
            prevOurs ? prevOurs.getSubject() + ' (' + prevOurs.getDate().toISOString().slice(0, 10) + ')' : '',
            prevOurs ? Math.round((m.getDate() - prevOurs.getDate()) / 36e5 * 10) / 10 : '',
            url, me, now, files]));
        });
      });
      if (threads.length < 100) break;
    }
    append_(sentTab, sentRows);
    append_(replyTab, replyRows);
    console.log('Logged ' + sentRows.length + ' sent, ' + replyRows.length + ' replies');
  } finally {
    lock.releaseLock();
  }
}

/** File names attached to a message ("2026-12 Medaltus + QualityStar Partnership Opportunity.pdf | ..."), inline images left out.
 *  The dashboard reads these: a partner opportunity or proposal attached to an email you send marks the lead "Proposal sent". */
function attachmentNames_(m) {
  try { return m.getAttachments({ includeInlineImages: false }).map(a => a.getName()).join(' | ').slice(0, 500); }
  catch (e) { return ''; }
}

/** Run once after pasting this version: fills in the attachments column for emails logged before it existed (last 60 days). */
function fillAttachments() {
  const book = SpreadsheetApp.openById(LOG_SHEET_ID);
  [TABS.Sent, TABS.Replies].forEach(def => {
    const sh = tab_(book, def);
    if (sh.getLastRow() < 2) return;
    const h = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
    const idCol = h.indexOf('message_id'), atCol = h.indexOf('attachments'), dateCol = h.indexOf(def === TABS.Sent ? 'sent_at' : 'received_at');
    const v = sh.getRange(2, 1, sh.getLastRow() - 1, h.length).getValues();
    const since = Date.now() - 60 * 864e5;
    let n = 0;
    v.forEach((r, i) => {
      if (String(r[atCol]) || new Date(r[dateCol]).getTime() < since) return;
      let m = null; try { m = GmailApp.getMessageById(String(r[idCol])); } catch (e) {}
      if (!m) return;
      const names = attachmentNames_(m);
      if (names) { sh.getRange(i + 2, atCol + 1).setValue(names); n++; }
    });
    console.log(def.name + ': filled attachments on ' + n + ' emails');
  });
}

/** The message's own words: quoted earlier emails and signatures' reply chains cut off. */
function preview_(body) {
  const lines = String(body || '').replace(/\r/g, '').split('\n');
  const out = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) break;
    if (/^On .+wrote:\s*$/.test(line) || /^-{2,}\s*Original Message/i.test(line) || /^From:\s.+/.test(line) || /^_{5,}/.test(line)) break;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, PREVIEW_CHARS);
}

function tab_(book, def) {
  let sh = book.getSheetByName(def.name);
  if (!sh) {
    // A brand-new sheet has one empty "Sheet1": use it for the first tab rather than leaving it empty
    const all = book.getSheets();
    const blank = all.length === 1 && all[0].getLastRow() === 0 ? all[0] : null;
    sh = blank ? blank.setName(def.name) : book.insertSheet(def.name);
    sh.getRange(1, 1, 1, def.headers.length).setValues([def.headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
    // Only the columns we use: a sheet counts every cell toward its 10 million cell limit, empty or not
    if (sh.getMaxColumns() > def.headers.length) sh.deleteColumns(def.headers.length + 1, sh.getMaxColumns() - def.headers.length);
  } else if (sh.getLastColumn() < def.headers.length) {
    // A column added in a newer version of this script (e.g. attachments): add its header to the existing tab
    const have = sh.getLastColumn();
    if (sh.getMaxColumns() < def.headers.length) sh.insertColumnsAfter(sh.getMaxColumns(), def.headers.length - sh.getMaxColumns());
    sh.getRange(1, have + 1, 1, def.headers.length - have).setValues([def.headers.slice(have)]).setFontWeight('bold');
  }
  return sh;
}
function ids_(sh) { return sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().map(r => String(r[0])) : []; }
function append_(sh, rows) { if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows); }

/** Leads in the Brands tab (inbound, or outbound we've started on), plus their people in the Contacts tab -> lookups by website domain and exact email. */
function brandIndex_(ss) {
  const byDomain = {}, byEmail = {}, byName = {}, bySubject = {};
  const read = name => {
    const sh = ss.getSheetByName(name);
    if (!sh || sh.getLastRow() < 2) return [];
    const v = sh.getDataRange().getValues(), h = v[0].map(String);
    return v.slice(1).map(r => Object.fromEntries(h.map((k, i) => [k, r[i]])));
  };
  const names = {};
  const flowRows = read('Outbound Flows');
  const flowIds = new Set(flowRows.map(f => String(f.brand_id)));
  const started = b => b.inbound_at || flowIds.has(String(b.brand_id)) || !['', 'Not Contacted'].includes(String(b.outreach_status || '').trim());
  read('Brands').forEach(b => {
    if (!b.brand_id || !started(b) || b.discovery_status === 'Duplicate') return;   // leads we're talking to only
    const brand = { id: String(b.brand_id), name: String(b.brand_name) };
    names[brand.id] = brand.name;
    // Brand name for subject matching: "Photogenics + Co" -> "photogenics"; short or common names are skipped
    const key = norm_(String(b.brand_name).replace(/\s*(\+|&|and)?\s*(co|inc|llc|ltd|company|brand|beauty|skincare|cosmetics)\.?\s*$/i, ''));
    if (key.length >= 6 && !/^(medaltus|amazon|walmart|target|tiktok|shopify)$/.test(key) && !bySubject[key]) bySubject[key] = brand;
    const d = siteDomain_(b.website_url);
    if (d && !FREE_MAIL.includes(d) && !byDomain[d]) byDomain[d] = brand;
    const cn = norm_(b.contact_name);
    if (cn.includes(' ') && !byName[cn]) byName[cn] = brand;          // full names only, so "Josh" alone never matches
    [b.contact_email, b.role_emails].join(',').split(/[,;\s]+/).map(e => e.trim().toLowerCase()).filter(e => e.includes('@'))
      .forEach(e => { byEmail[e] = byEmail[e] || brand; });
  });
  flowRows.forEach(f => {                                           // the address each outreach flow is sent to
    let e = ''; try { e = String(JSON.parse(f.flow || '{}').contact_email || '').trim().toLowerCase(); } catch (err) {}
    if (e.includes('@') && names[f.brand_id] && !byEmail[e]) byEmail[e] = { id: String(f.brand_id), name: names[f.brand_id] };
  });
  read('Contacts').forEach(c => {
    const e = String(c.email || '').trim().toLowerCase();
    if (e.includes('@') && names[c.brand_id] && !byEmail[e]) byEmail[e] = { id: String(c.brand_id), name: names[c.brand_id] };
    const n = norm_(c.name || [c.first_name, c.last_name].join(' '));
    if (n.includes(' ') && names[c.brand_id] && !byName[n]) byName[n] = { id: String(c.brand_id), name: names[c.brand_id] };
  });
  return { byDomain, byEmail, byName, bySubject };
}

/** "Nicole Bordeaux <nb@gmail.com>, ..." -> ['nicole bordeaux']: names on outside addresses only, full names only. */
function displayNames_(s) {
  const out = [];
  String(s || '').replace(/"?([^"<>,]+?)"?\s*<([^>]+)>/g, (all, name, addr) => {
    const n = norm_(name);
    if (n.includes(' ') && !isOurs_(addr)) out.push(n);
    return all;
  });
  return out;
}
/** A lead's brand name as whole words in the subject ("Re: Medaltus X Photogenics" -> Photogenics + Co). */
function brandInSubject_(subject, bySubject) {
  const s = ' ' + norm_(subject) + ' ';
  const hit = Object.keys(bySubject).filter(k => s.includes(' ' + k + ' ')).sort((a, b) => b.length - a.length)[0];
  return hit ? bySubject[hit] : null;
}

function addresses_(s) { return (String(s || '').match(/[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || []).map(a => a.toLowerCase()); }
function domain_(a) { return a.split('@')[1].replace(/^(www|mail|email|m)\./, ''); }
function siteDomain_(u) {
  const m = String(u || '').toLowerCase().match(/^(?:https?:\/\/)?(?:www\.)?([^\/?#:]+)/);
  return m ? m[1] : '';
}

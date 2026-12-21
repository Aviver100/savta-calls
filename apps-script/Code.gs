/**
 * מי דיבר עם סבתא – צד השרת (Google Apps Script)
 * @OnlyCurrentDoc
 * ההערה למעלה מגבילה את הסקריפט לגיליון הזה בלבד.
 * התקנה: ראו README. מריצים setup פעם אחת, ואז פורסים כ-Web app.
 */

const PAGE_URL = 'https://aviver100.github.io/savta-calls/';
const LOG_SHEET = 'יומן';
const SETTINGS_SHEET = 'הגדרות';
const LOG_HEADERS = ['מזהה', 'נרשם ב', 'תאריך', 'סוג', 'מי', 'הערה'];
const TYPE_TO_HE = { call: 'שיחה', visit: 'ביקור' };
const HE_TO_TYPE = { 'שיחה': 'call', 'ביקור': 'visit' };

/** מריצים פעם אחת מהעורך: יוצר את הגיליונות, קוד משפחה וקישור לשיתוף. */
function setup() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('FAMILY_KEY')) props.setProperty('FAMILY_KEY', Utilities.getUuid().replace(/-/g, ''));
  logSheet_();
  settingsSheet_().getRange('A3:B3').setValues([['קישור למשפחה (כולל הקוד)', PAGE_URL + '#k=' + props.getProperty('FAMILY_KEY')]]);
}

// ---------- Web API ----------

function doGet() { return json_({ ok: true }); }

function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents) || {}; } catch (err) { return json_({ ok: false, code: 'bad_request' }); }
  const key = PropertiesService.getScriptProperties().getProperty('FAMILY_KEY');
  if (!key || body.key !== key) return json_({ ok: false, code: 'auth' });

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    switch (body.action) {
      case 'all': return json_({ ok: true, settings: getSettings_(), log: getLog_() });
      case 'add': addEntry_(body.entry); return json_({ ok: true });
      case 'delete': deleteEntry_(body.id); return json_({ ok: true });
      case 'saveSettings': return json_(saveSettings_(body.settings));
      default: throw new Error('פעולה לא מוכרת');
    }
  } catch (err) {
    return json_({ ok: false, code: 'error', error: String(err && err.message || err) });
  } finally {
    SpreadsheetApp.flush();
    lock.releaseLock();
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- גיליונות ----------

function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }

function logSheet_() {
  let sh = ss_().getSheetByName(LOG_SHEET);
  if (!sh) {
    sh = ss_().insertSheet(LOG_SHEET);
    sh.getRange('A:F').setNumberFormat('@'); // טקסט, כדי שגוגל לא ימיר תאריכים ומספרים
    sh.getRange('B:B').setNumberFormat('dd/MM/yyyy HH:mm');
    sh.getRange(1, 1, 1, LOG_HEADERS.length).setValues([LOG_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.setRightToLeft(true);
    sh.setColumnWidth(6, 320);
  }
  return sh;
}

function settingsSheet_() {
  let sh = ss_().getSheetByName(SETTINGS_SHEET);
  if (!sh) {
    sh = ss_().insertSheet(SETTINGS_SHEET);
    sh.setRightToLeft(true);
    sh.setColumnWidth(1, 220);
    sh.setColumnWidth(2, 600);
    sh.getRange('A1:B1').setValues([['הגדרות (נערך מתוך האפליקציה, לא לשנות ידנית)', '{}']]);
  }
  return sh;
}

function getSettings_() {
  // שגיאת פענוח נזרקת בכוונה: עדיף שגיאה מאשר להציג הגדרות ריקות ולדרוס את הקיימות
  return JSON.parse(settingsSheet_().getRange('B1').getValue() || '{}');
}

function saveSettings_(s) {
  if (!s || typeof s !== 'object') throw new Error('הגדרות לא תקינות');
  const rev = Number(getSettings_().rev) || 0;
  if ((Number(s.rev) || 0) !== rev) return { ok: false, code: 'conflict' };
  s.rev = rev + 1;
  const str = JSON.stringify(s);
  if (str.length > 45000) throw new Error('הגדרות גדולות מדי');
  settingsSheet_().getRange('B1').setValue(str);
  return { ok: true, rev: s.rev };
}

function getLog_() {
  const sh = logSheet_();
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  const tz = ss_().getSpreadsheetTimeZone();
  return sh.getRange(2, 1, n, LOG_HEADERS.length).getValues()
    .filter(r => r[0])
    .map(r => ({
      id: String(r[0]),
      ts: r[1] instanceof Date ? r[1].toISOString() : String(r[1] || ''),
      date: r[2] instanceof Date ? Utilities.formatDate(r[2], tz, 'yyyy-MM-dd') : String(r[2] || ''),
      type: HE_TO_TYPE[r[3]] || 'call',
      name: unsafeText_(r[4]),
      note: unsafeText_(r[5])
    }));
}

// גרש בהתחלה מונע מטקסט של משתמש להפוך לנוסחה
function safeText_(s, max) {
  s = String(s == null ? '' : s).slice(0, max).trim();
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}
function unsafeText_(v) { return String(v == null ? '' : v).replace(/^'(?=[=+\-@])/, ''); }

function addEntry_(e) {
  if (!e || !/^[a-z0-9]{6,40}$/.test(e.id) || !e.name) throw new Error('רישום חסר');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date)) throw new Error('תאריך לא תקין');
  if (!TYPE_TO_HE[e.type]) throw new Error('סוג לא תקין');
  const sh = logSheet_();
  if (findRow_(sh, e.id)) return; // כבר קיים (ניסיון חוזר)
  const ts = new Date(e.ts);
  sh.appendRow([e.id, isNaN(ts) ? new Date() : ts, e.date, TYPE_TO_HE[e.type], safeText_(e.name, 60), safeText_(e.note, 500)]);
}

function deleteEntry_(id) {
  const sh = logSheet_();
  const row = findRow_(sh, String(id));
  if (row) sh.deleteRow(row);
}

function findRow_(sh, id) {
  const n = sh.getLastRow() - 1;
  if (n < 1) return 0;
  const ids = sh.getRange(2, 1, n, 1).getValues();
  for (let i = 0; i < ids.length; i++) if (String(ids[i][0]) === id) return i + 2;
  return 0;
}

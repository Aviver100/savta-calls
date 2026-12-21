/**
 * מי דיבר עם סבתא – צד השרת (Google Apps Script)
 * מדביקים את הקובץ הזה ב: Google Sheets ← תוספים (Extensions) ← Apps Script
 * ואז: פריסה (Deploy) ← פריסה חדשה ← Web app ← Execute as: Me ← Who has access: Anyone
 */

const TZ = 'Asia/Jerusalem';
const LOG_SHEET = 'יומן';
const SETTINGS_SHEET = 'הגדרות';
const LOG_HEADERS = ['מזהה', 'נרשם ב', 'תאריך', 'סוג', 'מי', 'הערה'];
const TYPE_TO_HE = { call: 'שיחה', visit: 'ביקור' };
const HE_TO_TYPE = { 'שיחה': 'call', 'ביקור': 'visit' };

const DEFAULT_SETTINGS = {
  grandmaName: 'סבתא',
  people: [],
  schedule: { 0: { call: '', visit: '' }, 1: { call: '', visit: '' }, 2: { call: '', visit: '' }, 3: { call: '', visit: '' }, 4: { call: '', visit: '' }, 5: { call: '', visit: '' }, 6: { call: '', visit: '' } },
  visitsPerWeek: 2,
  reminders: false,
  reminderHour: 19
};

// ---------- Web API ----------

function doGet(e) {
  try {
    return json_({ ok: true, settings: getSettings_(), log: getLog_() });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    switch (body.action) {
      case 'add': addEntry_(body.entry); break;
      case 'delete': deleteEntry_(body.id); break;
      case 'saveSettings': saveSettings_(body.settings); break;
      default: throw new Error('פעולה לא מוכרת');
    }
    return json_({ ok: true });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  } finally {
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
    sh.appendRow(LOG_HEADERS);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, LOG_HEADERS.length).setFontWeight('bold');
    sh.setRightToLeft(true);
    sh.getRange('C:C').setNumberFormat('@'); // תאריך נשמר כטקסט yyyy-MM-dd
    sh.getRange('B:B').setNumberFormat('dd/MM/yyyy HH:mm');
    sh.setColumnWidth(6, 320);
  }
  return sh;
}

function settingsSheet_() {
  let sh = ss_().getSheetByName(SETTINGS_SHEET);
  if (!sh) {
    sh = ss_().insertSheet(SETTINGS_SHEET);
    sh.getRange('A1').setValue('settings (נערך מתוך האפליקציה – לא לשנות ידנית)');
    sh.getRange('B1').setValue(JSON.stringify(DEFAULT_SETTINGS));
  }
  return sh;
}

function getSettings_() {
  const raw = settingsSheet_().getRange('B1').getValue();
  try { return Object.assign({}, DEFAULT_SETTINGS, JSON.parse(raw)); } catch (e) { return DEFAULT_SETTINGS; }
}

function saveSettings_(s) {
  if (!s || typeof s !== 'object') throw new Error('הגדרות לא תקינות');
  const str = JSON.stringify(s);
  if (str.length > 45000) throw new Error('הגדרות גדולות מדי');
  settingsSheet_().getRange('B1').setValue(str);
  try { syncReminderTrigger_(s); } catch (e) { console.warn('trigger sync failed: ' + e); }
}

function toDateStr_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  return String(v || '').replace(/^'/, '');
}

function getLog_() {
  const sh = logSheet_();
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  return sh.getRange(2, 1, n, LOG_HEADERS.length).getValues()
    .filter(r => r[0])
    .map(r => ({
      id: String(r[0]),
      ts: r[1] instanceof Date ? r[1].toISOString() : String(r[1] || ''),
      date: toDateStr_(r[2]),
      type: HE_TO_TYPE[r[3]] || (r[3] === 'visit' ? 'visit' : 'call'),
      name: String(r[4] || ''),
      note: String(r[5] || '')
    }));
}

function safeText_(s, max) {
  s = String(s == null ? '' : s).slice(0, max).trim();
  return /^[=+\-@]/.test(s) ? "'" + s : s; // מניעת נוסחאות בגיליון
}

function addEntry_(e) {
  if (!e || !e.id || !e.name) throw new Error('רישום חסר');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(e.date)) throw new Error('תאריך לא תקין');
  if (!TYPE_TO_HE[e.type]) throw new Error('סוג לא תקין');
  const sh = logSheet_();
  const id = String(e.id).slice(0, 40);
  if (findRow_(sh, id)) return; // כבר קיים
  const ts = new Date(e.ts);
  sh.appendRow([id, isNaN(ts) ? new Date() : ts, e.date, TYPE_TO_HE[e.type], safeText_(e.name, 60), safeText_(e.note, 500)]);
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

// ---------- תזכורות ----------

function syncReminderTrigger_(s) {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'dailyReminder')
    .forEach(t => ScriptApp.deleteTrigger(t));
  if (s.reminders) {
    ScriptApp.newTrigger('dailyReminder').timeBased().everyDays(1)
      .atHour(Number(s.reminderHour) || 19).inTimezone(TZ).create();
  }
}

/** מופעל אוטומטית פעם ביום (אם התזכורות פעילות בהגדרות). */
function dailyReminder() {
  const s = getSettings_();
  if (!s.reminders) return;
  const now = new Date();
  const today = Utilities.formatDate(now, TZ, 'yyyy-MM-dd');
  const dow = Number(Utilities.formatDate(now, TZ, 'u')) % 7; // 0 = ראשון
  const log = getLog_();
  const people = (s.people || []).filter(p => p.email);
  if (!people.length) return;
  const name = s.grandmaName || 'סבתא';
  const link = s.pageUrl ? '\n\nלסימון: ' + s.pageUrl : '';

  // שיחה יומית
  if (!log.some(e => e.date === today)) {
    const duty = (s.schedule && s.schedule[dow] && s.schedule[dow].call) || '';
    const dutyPerson = people.find(p => p.id === duty);
    const to = dutyPerson ? [dutyPerson.email] : people.map(p => p.email);
    MailApp.sendEmail({
      to: to.join(','),
      subject: '📞 עוד לא דיברו עם ' + name + ' היום',
      body: (dutyPerson ? 'היי ' + dutyPerson.name + ', היום התור שלך 💛\n' : 'היי, היום אף אחד עוד לא דיבר עם ' + name + '.\n') +
        'אחרי השיחה – לסמן באפליקציה.' + link
    });
  }

  // ביקורים – מיום חמישי והלאה
  if (dow >= 4) {
    const weekStart = Utilities.formatDate(new Date(now.getTime() - dow * 86400000), TZ, 'yyyy-MM-dd');
    const visits = log.filter(e => e.type === 'visit' && e.date >= weekStart && e.date <= today).length;
    const missing = (Number(s.visitsPerWeek) || 0) - visits;
    if (missing > 0) {
      MailApp.sendEmail({
        to: people.map(p => p.email).join(','),
        subject: '🏠 חסר' + (missing > 1 ? 'ים ' + missing + ' ביקורים' : ' ביקור') + ' אצל ' + name + ' השבוע',
        body: 'השבוע היו ' + visits + ' ביקורים מתוך ' + s.visitsPerWeek + '. מי יכול/ה לקפוץ? 💛' + link
      });
    }
  }
}

/** אופציונלי: הרצה ידנית מהעורך כדי לבדוק שמיילים נשלחים. */
function testReminder() { dailyReminder(); }

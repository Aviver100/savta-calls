/* מי דיבר עם סבתא – אפליקציית מעקב שיחות וביקורים */
(function () {
  'use strict';

  // ---------- קבועים ----------
  const DAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
  const DAYS_SHORT = ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'];
  const MONTHS = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
  const TYPE_LABEL = { call: 'שיחה', visit: 'ביקור' };
  const TYPE_ICON = { call: '📞', visit: '🏠' };

  const LS = { me: 'savta.meId', myName: 'savta.myName', local: 'savta.local.v1', cache: 'savta.cache.v1' };
  const API = (window.SAVTA_CONFIG && window.SAVTA_CONFIG.apiUrl) || ''; // Google Apps Script
  let db = null;       // מסד הנתונים המשותף של Claude, כשרצים כ-Artifact
  let mode = 'local';  // 'db' = Claude, 'api' = Google Sheets, 'local' = רק במכשיר הזה
  let live = false;    // true כשהנתונים משותפים (db או api)
  let pending = 0, mutSeq = 0; // שמירות בדרך, כדי שרענון לא ידרוס אותן

  function emptySchedule() {
    const s = {};
    for (let i = 0; i < 7; i++) s[i] = { call: '', visit: '' };
    return s;
  }
  const DEFAULT_SETTINGS = {
    grandmaName: 'סבתא',
    grandmaPhone: '', // נשמר רק בגיליון: הקוד הזה ציבורי
    people: [],
    schedule: emptySchedule(),
    visitsPerWeek: 2,
    plans: [], // ביקורים מתוכננים: {id, date, time, note, by, going: [{id, name}], alts: הצעות ליום אחר}, מי שתכנן ראשון ב-going
  };

  // ---------- מצב ----------
  const state = {
    settings: clone(DEFAULT_SETTINGS),
    log: [],
    view: 'home',
    weekOffset: 0,
    period: 'month', // בעמוד הנתונים: 'month' או 'all'
    loaded: false,
    syncing: true,
    readOnly: false,
    fresh: false,    // ההגדרות הגיעו מהשרת, ומותר לערוך אותן
    error: ''
  };

  // ---------- עזרים ----------
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function parseYmd(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
  function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
  function startOfWeek(d) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - x.getDay()); return x; }
  function todayStr() { return ymd(new Date()); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function firstName(n) { return String(n || '').trim().split(/\s+/)[0] || ''; }
  function timeOf(ts) { const d = new Date(ts); return isNaN(d) ? '' : pad(d.getHours()) + ':' + pad(d.getMinutes()); }

  function relDay(dateStr) {
    const diff = Math.round((parseYmd(todayStr()) - parseYmd(dateStr)) / 86400000);
    if (diff === 0) return 'היום';
    if (diff === 1) return 'אתמול';
    if (diff === 2) return 'שלשום';
    if (diff > 0 && diff < 7) return 'יום ' + DAYS[parseYmd(dateStr).getDay()];
    const d = parseYmd(dateStr);
    return d.getDate() + ' ב' + MONTHS[d.getMonth()];
  }

  function normalizeSettings(s) {
    const out = Object.assign(clone(DEFAULT_SETTINGS), s || {});
    out.people = Array.isArray(out.people) ? out.people.filter(p => p && p.name) : [];
    out.people.forEach(p => { if (!p.id) p.id = uid(); });
    const sch = emptySchedule();
    for (let i = 0; i < 7; i++) {
      const v = (out.schedule && out.schedule[i]) || {};
      sch[i] = { call: v.call || '', visit: v.visit || '' };
    }
    out.schedule = sch;
    out.plans = (Array.isArray(out.plans) ? out.plans : [])
      .filter(p => p && p.id && /^\d{4}-\d{2}-\d{2}$/.test(p.date) && Array.isArray(p.going))
      .map(p => ({
        id: String(p.id), date: p.date, time: /^\d{2}:\d{2}$/.test(p.time) ? p.time : '', note: String(p.note || '').slice(0, 200),
        by: { id: String((p.by && p.by.id) || ''), name: String((p.by && p.by.name) || '') },
        going: p.going.filter(g => g && g.name).map(g => ({ id: String(g.id || ''), name: String(g.name) })),
        alts: (Array.isArray(p.alts) ? p.alts : [])
          .filter(a => a && a.id && a.by && a.by.name && /^\d{4}-\d{2}-\d{2}$/.test(a.date))
          .map(a => ({ id: String(a.id), date: a.date, time: /^\d{2}:\d{2}$/.test(a.time) ? a.time : '', by: { id: String(a.by.id || ''), name: String(a.by.name) } }))
      }));
    out.grandmaPhone = String(out.grandmaPhone || '').trim().slice(0, 20);
    out.visitsPerWeek = Math.max(0, Math.min(7, Number(out.visitsPerWeek) || 0));
    return out;
  }

  function personById(id) { return state.settings.people.find(p => p.id === id); }
  function personName(id) { const p = personById(id); return p ? p.name : ''; }

  // ---------- שמירה / סנכרון ----------
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }

  function cleanEntry(d, id) {
    return {
      id: String(id || d.id || ''),
      ts: String(d.ts || ''),
      date: String(d.date || ''),
      type: d.type === 'visit' ? 'visit' : 'call',
      name: String(d.name || ''),
      note: String(d.note || '')
    };
  }

  function rerender() {
    if (state.view !== 'settings') { render(); maybeAskName(); } else renderSyncDot();
    syncMe();
  }

  // ---------- מי אני ----------
  // השם נשמר בדפדפן מיד, לפני השרת. שואלים רק כשאין שם שמור.
  let myId = lsGet(LS.me) || '', myName = lsGet(LS.myName) || '';
  function nameKey(n) { return String(n || '').trim().replace(/\s+/g, ' ').toLowerCase(); }
  function remember(name, id) {
    myName = String(name).trim().replace(/\s+/g, ' ');
    myId = id || '';
    lsSet(LS.myName, myName);
    lsSet(LS.me, myId);
  }
  function me() {
    const p = (myId && personById(myId)) || (myName && state.settings.people.find(x => nameKey(x.name) === nameKey(myName)));
    if (p) {
      if (p.id !== myId || p.name !== myName) remember(p.name, p.id); // למשל אחרי שינוי שם בהגדרות
      return p;
    }
    return myName ? { id: myId, name: myName } : null;
  }

  let askedName = false;
  function maybeAskName() {
    if (askedName || !state.loaded || state.readOnly || me() || $sheetRoot.classList.contains('open')) return;
    askedName = true;
    openNameSheet();
  }

  // מוסיף אותי לרשימה המשותפת ברקע. אם נכשל, הרענון הבא ינסה שוב.
  // למי שכבר היה ברשימה (יש לו מזהה) והוסר ממנה בהגדרות לא עושים כלום.
  let syncingMe = false;
  async function syncMe() {
    if (syncingMe || !state.fresh || state.readOnly || !me() || myId) return;
    syncingMe = true;
    const name = myName;
    try {
      const p = await joinAs(name);
      if (myName === name) remember(p.name, p.id);
      rerender();
    } catch (e) { /* ננסה שוב ברענון הבא */ }
    syncingMe = false;
    if (myName !== name) syncMe();
  }

  /** מקשר לאדם קיים עם אותו שם, או מוסיף אדם חדש לרשימה המשותפת. */
  async function joinAs(name) {
    pending++; mutSeq++;
    const prev = state.settings;
    let cur;
    try {
      for (let attempt = 0; ; attempt++) {
        // קוראים את הרשימה העדכנית, כדי לא ליצור כפילות אם השם נוסף ממכשיר אחר
        cur = mode === 'api' ? normalizeSettings((await api('all')).settings) : clone(state.settings);
        const found = cur.people.find(p => nameKey(p.name) === nameKey(name));
        const person = found || { id: uid(), name: name.trim().replace(/\s+/g, ' ') };
        if (!found) cur.people.push(person);
        state.settings = cur;
        try {
          if (!found) await send('saveSettings', { settings: cur });
        } catch (e) {
          if (e && e.code === 'conflict' && attempt < 4) continue;
          throw e;
        }
        return person;
      }
    } catch (e) {
      if (state.settings === cur) state.settings = prev;
      throw e;
    } finally { pending--; }
  }

  async function connect() {
    try { db = window.claude && window.claude.use ? await window.claude.use('db') : null; } catch (e) { db = null; }
    if (!db && API) return connectApi();
    if (!db) { // מצב מקומי
      try {
        const d = JSON.parse(lsGet(LS.local) || 'null');
        if (d) { state.settings = normalizeSettings(d.settings); state.log = (d.log || []).map(e => cleanEntry(e)); }
      } catch (e) { /* ignore */ }
      state.syncing = false; state.loaded = true; state.fresh = true;
      return rerender();
    }
    live = true; mode = 'db';
    try {
      const user = await window.claude.use('user');
      if (user && user.can) { const w = await user.can('data.write'); if (w === false) state.readOnly = true; }
    } catch (e) { /* ignore */ }

    let gotSettings = false, gotLog = false;
    const timer = setTimeout(() => { state.error = 'לא מצליח להגיע לנתונים כרגע – מה שמוצג אולי לא מעודכן'; state.syncing = false; rerender(); }, 10000);
    const done = () => { if (gotSettings && gotLog) { clearTimeout(timer); state.error = ''; state.syncing = false; } };
    const fail = () => { clearTimeout(timer); state.syncing = false; state.error = 'החיבור לנתונים נותק – רעננו את הדף'; rerender(); };

    db.doc('config/settings').onSnapshot(snap => {
      state.settings = normalizeSettings(snap.exists ? snap.data() : null);
      if (!snap.metadata.fromCache) { gotSettings = true; state.fresh = true; }
      state.loaded = true; done(); rerender();
    }, fail);
    db.collection('entries').orderBy('date', 'desc').limit(1000).onSnapshot(q => {
      state.log = q.docs.map(d => cleanEntry(d.data(), d.id));
      if (!q.metadata.fromCache) gotLog = true;
      state.loaded = true; done(); rerender();
    }, fail);
  }

  // ---------- Google Sheets ----------
  function connectApi() {
    live = true; mode = 'api';
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
    setInterval(() => { if (!document.hidden) refresh(); }, 60000);
    try {
      const c = JSON.parse(lsGet(LS.cache) || 'null');
      if (c) { state.settings = normalizeSettings(c.settings); state.log = c.log.map(e => cleanEntry(e)); state.loaded = true; rerender(); }
    } catch (e) { /* ignore */ }
    return refresh();
  }

  async function api(action, data) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30000);
    try {
      // גוף טקסט רגיל: Apps Script לא תומך בבקשות CORS מקדימות
      const r = await fetch(API, { method: 'POST', body: JSON.stringify(Object.assign({ action }, data)), signal: ctl.signal });
      const j = await r.json();
      if (!j.ok) { const err = new Error(j.error || j.code); err.code = j.code; throw err; }
      return j;
    } finally { clearTimeout(timer); }
  }

  let refreshing = false;
  async function refresh() {
    if (refreshing || pending) return;
    refreshing = true;
    const seq = mutSeq;
    state.syncing = true; renderSyncDot();
    try {
      const j = await api('all');
      if (seq === mutSeq) { // לא היו שמירות בזמן הטעינה
        state.settings = normalizeSettings(j.settings);
        state.log = (j.log || []).map(e => cleanEntry(e));
        state.fresh = true;
        lsSet(LS.cache, JSON.stringify({ settings: state.settings, log: state.log }));
      }
      state.error = ''; state.loaded = true;
    } catch (e) {
      state.loaded = true;
      state.error = 'אין חיבור לגיליון – מה שמוצג אולי לא מעודכן';
      if (!state.fresh) setTimeout(refresh, 5000); // הטעינה הראשונה נכשלה, מנסים שוב
    }
    refreshing = false; state.syncing = false;
    rerender();
  }

  async function send(action, data) {
    if (mode === 'api') {
      if (action !== 'saveSettings') { await api(action, data); return; }
      let j;
      try { j = await api(action, { settings: data.settings }); } catch (e) {
        if (!e || e.code !== 'conflict' || !data.base) throw e;
        // אם בינתיים רק הצטרפו אנשים חדשים, מצרפים אותם ושומרים שוב
        const cur = normalizeSettings((await api('all')).settings);
        const known = new Set(data.base.people.map(p => p.id));
        const joined = cur.people.filter(p => !known.has(p.id));
        const core = x => JSON.stringify([x.people.filter(p => known.has(p.id)).map(p => [p.id, p.name]), x.schedule, x.visitsPerWeek, x.grandmaPhone]);
        if (core(cur) !== core(data.base)) throw e;
        data.settings.people.push(...joined);
        data.settings.plans = cur.plans; // תכנונים לא נערכים במסך ההגדרות
        data.settings.rev = cur.rev;
        j = await api(action, { settings: data.settings });
      }
      state.settings.rev = j.rev;
      return;
    }
    if (!live) {
      lsSet(LS.local, JSON.stringify({ settings: state.settings, log: state.log }));
      return;
    }
    if (action === 'add') await db.collection('entries').doc(data.entry.id).set(data.entry);
    else if (action === 'delete') await db.collection('entries').doc(data.id).delete();
    else if (action === 'saveSettings') await db.doc('config/settings').set(data.settings);
  }

  // מחזיר true רק אם השמירה הצליחה
  async function mutate(action, data, applyLocal, rollback, okMsg) {
    let ok = false;
    if (state.readOnly) { toast('אין לך הרשאת עריכה – בקשו מבעל הדף להזמין אתכם כעורכים'); return false; }
    applyLocal();
    render();
    pending++; mutSeq++;
    try {
      await send(action, data);
      ok = true;
      if (okMsg) toast(okMsg);
    } catch (e) {
      rollback();
      render();
      toast(e && e.code === 'invalid_argument' ? 'אין לך הרשאת עריכה בדף הזה'
        : e && e.code === 'conflict' ? 'מישהו אחר שינה את ההגדרות בינתיים – פתחו אותן שוב ונסו שנית'
        : 'השמירה נכשלה – בדקו חיבור ונסו שוב');
    } finally {
      pending--;
    }
    if (mode === 'api') refresh();
    return ok;
  }

  // ---------- חישובים ----------
  function entriesOn(dateStr) { return state.log.filter(e => e.date === dateStr); }

  function dayInfo(d) {
    const ds = ymd(d);
    const today = todayStr();
    const es = entriesOn(ds);
    const calls = es; // ביקור נחשב גם כשיחה
    const visits = es.filter(e => e.type === 'visit');
    const sch = state.settings.schedule[d.getDay()] || {};
    let callStatus;
    if (calls.length) callStatus = 'done';
    else if (ds < today) callStatus = 'missed';
    else if (ds === today) callStatus = 'pending';
    else callStatus = 'future';
    return {
      date: d, ds, isToday: ds === today, isPast: ds < today,
      calls, visits, callStatus,
      plannedCaller: personName(sch.call), plannedVisitor: goingOn(ds) || personName(sch.visit)
    };
  }

  function weekInfo(offset) {
    const start = addDays(startOfWeek(new Date()), offset * 7);
    const days = [];
    for (let i = 0; i < 7; i++) days.push(dayInfo(addDays(start, i)));
    const today = todayStr();
    const elapsed = days.filter(d => d.ds <= today);
    const covered = elapsed.filter(d => d.calls.length).length;
    const missed = elapsed.filter(d => d.callStatus === 'missed').length;
    const visits = days.reduce((n, d) => n + d.visits.length, 0);
    const daysLeft = days.filter(d => d.ds > today).length + (days.some(d => d.isToday) ? 1 : 0);
    return { start, end: addDays(start, 6), days, covered, missed, visits, daysLeft, target: state.settings.visitsPerWeek, isCurrent: offset === 0 };
  }

  function visitsText(w) {
    const when = w.isCurrent ? 'השבוע' : 'בשבוע הזה';
    if (!w.visits) return when + ' לא ביקרו בכלל';
    return when + ' ביקרו ' + (w.visits === 1 ? 'פעם אחת' : w.visits === 2 ? 'פעמיים' : w.visits + ' פעמים');
  }

  function weekStatus(w) {
    const items = [];
    const today = w.days.find(d => d.isToday);
    const needVisits = Math.max(0, w.target - w.visits);
    if (today && today.callStatus === 'pending') {
      items.push({ level: 'warn', text: 'עוד לא דיברו עם ' + esc(state.settings.grandmaName) + ' היום' + (today.plannedCaller ? ' · בתור: ' + esc(today.plannedCaller) : '') });
    }
    if (w.missed > 0) items.push({ level: 'bad', text: (w.missed === 1 ? 'יום אחד' : w.missed + ' ימים') + ' השבוע בלי שיחה' });
    if (needVisits > 0) {
      const lvl = w.isCurrent && needVisits > w.daysLeft ? 'bad' : (w.isCurrent ? 'warn' : 'bad');
      items.push({ level: lvl, text: needVisits === 1 ? 'חסר ביקור אחד השבוע' : 'חסרים ' + needVisits + ' ביקורים השבוע' });
    }
    let level = 'good';
    if (items.some(i => i.level === 'bad')) level = 'bad';
    else if (items.length) level = 'warn';
    let headline;
    if (level === 'good') headline = 'כיסוי מלא השבוע';
    else if (level === 'warn') headline = 'כמעט – חסר עוד קצת';
    else headline = 'יש חורים בכיסוי';
    return { level, headline, items };
  }

  // ---------- רינדור ----------
  const $app = document.getElementById('app');

  function render() {
    if (state.view === 'settings') return renderSettings();
    if (state.view === 'stats') return renderStatsPage();
    renderHome();
  }

  function navBar() {
    const item = (view, icon, label) => `<button data-act="go" data-view="${view}" ${state.view === view ? 'aria-current="page"' : ''}><span aria-hidden="true">${icon}</span>${label}</button>`;
    return `<nav class="tabs" aria-label="ניווט">${item('home', '🏠', 'בית')}${item('stats', '📊', 'נתונים')}${item('settings', '⚙️', 'הגדרות')}</nav>`;
  }

  function go(view) {
    const leave = () => { draft = null; state.view = view; render(); window.scrollTo(0, 0); };
    if (view === state.view) return;
    // בלי זה אפשר לשמור טופס ריק ולדרוס את ההגדרות של כולם
    if (view === 'settings' && !state.fresh) { toast('ההגדרות עוד לא נטענו – נסו שוב בעוד רגע'); return; }
    if (state.view === 'settings') {
      readDraftInputs();
      if (JSON.stringify(draft) !== JSON.stringify(draftBase)) {
        askConfirm('לצאת בלי לשמור את השינויים?', 'יציאה בלי שמירה').then(ok => ok && leave());
        return;
      }
    }
    leave();
  }

  function header(title, right) {
    return `
      <header class="top">
        <div class="top-title">
          <span class="heart" aria-hidden="true">💛</span>
          <h1>${title}</h1>
          <span id="sync-dot" class="sync-dot ${state.syncing ? 'on' : ''} ${state.error ? 'err' : ''}" title="סנכרון"></span>
        </div>
        ${right}
      </header>`;
  }

  function renderSyncDot() {
    const el = document.getElementById('sync-dot');
    if (el) el.className = 'sync-dot' + (state.syncing ? ' on' : '') + (state.error ? ' err' : '');
  }

  function renderHome() {
    const s = state.settings;
    const w = weekInfo(state.weekOffset);
    const st = weekStatus(w);
    const today = dayInfo(new Date());
    const noPeople = state.loaded && !state.syncing && !s.people.length && !me();

    const last = state.log.slice().sort((a, b) => (b.date + b.ts).localeCompare(a.date + a.ts))[0];

    $app.innerHTML = `
      ${header('מי דיבר עם ' + esc(s.grandmaName), '')}
      ${me() ? `<div class="hello"><b>שלום ${esc(me().name)} 👋</b><button data-act="switch-me">לא אני?</button></div>` : ''}
      ${!live && state.loaded ? `<div class="demo">מצב מקומי: הנתונים נשמרים רק במכשיר הזה.</div>` : ''}
      ${state.readOnly ? `<div class="demo">אפשר לצפות, אבל כדי לסמן צריך הרשאת עריכה – בקשו מבעל הדף להזמין אתכם.</div>` : ''}
      ${!state.loaded ? `<div class="demo">טוען נתונים…</div>` : ''}
      ${state.error ? `<div class="demo err">${esc(state.error)}</div>` : ''}

      ${noPeople ? `
        <section class="card onboard">
          <h2>בואו נתחיל 👋</h2>
          <p>מוסיפים את בני המשפחה, ומחלקים מי מתקשר ומי מבקר בכל יום.</p>
          <button class="btn primary" data-act="go" data-view="settings">להגדרות המשפחה</button>
        </section>` : ''}

      <section class="card status ${st.level}">
        <div class="week-nav">
          <button class="nav-btn" data-act="week-prev" aria-label="שבוע קודם">‹</button>
          <div class="week-label">
            ${w.isCurrent ? 'השבוע' : (state.weekOffset === -1 ? 'שבוע שעבר' : 'שבוע')}
            <span>${w.start.getDate()}.${w.start.getMonth() + 1} – ${w.end.getDate()}.${w.end.getMonth() + 1}</span>
          </div>
          <button class="nav-btn" data-act="week-next" aria-label="שבוע הבא" ${state.weekOffset >= 0 ? 'disabled' : ''}>›</button>
        </div>

        <div class="headline">
          <span class="badge ${st.level}">${st.level === 'good' ? '✓' : st.level === 'warn' ? '!' : '✕'}</span>
          <div>
            <strong>${st.headline}</strong>
            ${st.items.length ? `<ul class="issues">${st.items.map(i => `<li class="${i.level}">${i.text}</li>`).join('')}</ul>` : `<div class="sub">שיחה בכל יום וביקורים לפי היעד 💪</div>`}
          </div>
        </div>

        <div class="meters">
          <div class="meter">
            <div class="meter-top"><span>📞 ימים עם שיחה</span><b>${w.covered}/7</b></div>
            <div class="bar"><i style="width:${Math.round(w.covered / 7 * 100)}%"></i></div>
          </div>
          <div class="meter">
            <div class="meter-top"><span>🏠 ביקורים</span><b>${w.visits}/7</b></div>
            <div class="bar visit"><i style="width:${Math.min(100, Math.round(w.visits / 7 * 100))}%"></i>${w.target ? `<span class="min-mark" style="right:${w.target / 7 * 100}%"></span>` : ''}</div>
            <div class="meter-note">${visitsText(w)}${w.target ? `<br>מינימום: ${w.target} בשבוע` : ''}</div>
          </div>
        </div>

        <div class="strip">
          ${w.days.map(d => dayCell(d)).join('')}
        </div>
        <div class="legend">
          <span><i class="dot done"></i>דיברו</span>
          <span><i class="dot pending"></i>היום</span>
          <span><i class="dot missed"></i>פספוס</span>
          <span>🏠 ביקור</span>
        </div>
      </section>

      ${!noPeople ? `
      <section class="card today">
        <div class="today-head">
          <h2>היום, יום ${DAYS[today.date.getDay()]}</h2>
          ${last ? `<span class="last">אחרון: ${esc(firstName(last.name))} · ${relDay(last.date)}${last.ts && last.date === todayStr() ? ' ' + timeOf(last.ts) : ''}</span>` : ''}
        </div>
        <div class="duty">
          <div class="duty-row">
            <span class="duty-ico">📞</span>
            <div><small>מתקשר/ת היום</small><b>${today.plannedCaller ? esc(today.plannedCaller) : '<em>לא נקבע</em>'}</b></div>
            ${today.calls.length ? `<span class="chip ok">✓ ${esc(firstName(today.calls[0].name))}</span>` : ''}
          </div>
          <div class="duty-row">
            <span class="duty-ico">🏠</span>
            <div><small>ביקור מתוכנן</small><b>${today.plannedVisitor ? esc(today.plannedVisitor) : '<em>אין היום</em>'}</b></div>
            ${today.visits.length ? `<span class="chip ok">✓ ${esc(firstName(today.visits[0].name))}</span>` : ''}
          </div>
        </div>
        <div class="big-actions">
          <button class="btn big call" data-act="log" data-type="call">📞 דיברתי איתה</button>
          <button class="btn big visit" data-act="log" data-type="visit">🏠 ביקרתי</button>
        </div>
        <a class="btn whatsapp wide ask-share" href="${askShareUrl()}" target="_blank" rel="noopener">❤️ מישהו דיבר עם ${esc(s.grandmaName)} היום? – שתפו בקבוצה</a>
      </section>` : ''}

      ${state.loaded ? renderPlans() : ''}

      ${renderHistory()}

      <footer class="foot">נבנה באהבה למשפחה 💛</footer>
      ${navBar()}
    `;
  }

  function dayCell(d) {
    const callers = [...new Set(d.calls.map(e => firstName(e.name)))];
    const visitors = [...new Set(d.visits.map(e => firstName(e.name)))];
    let who;
    if (callers.length) who = callers.join(', ');
    else who = d.plannedCaller ? firstName(d.plannedCaller) : '';
    const visitMark = d.visits.length ? '<span class="house on" title="' + esc(visitors.join(', ')) + '">🏠</span>'
      : (d.plannedVisitor ? '<span class="house plan" title="ביקור מתוכנן: ' + esc(d.plannedVisitor) + '">🏠</span>' : '<span class="house none"></span>');
    const mark = d.callStatus === 'done' ? '✓' : d.callStatus === 'missed' ? '✕' : d.callStatus === 'pending' ? '•' : '';
    return `
      <button class="day ${d.callStatus} ${d.isToday ? 'is-today' : ''}" data-act="day" data-date="${d.ds}" aria-label="יום ${DAYS[d.date.getDay()]}">
        <span class="dname">${DAYS_SHORT[d.date.getDay()]}</span>
        <span class="dnum">${d.date.getDate()}</span>
        <span class="circle">${mark}</span>
        <span class="who ${callers.length ? '' : 'planned'}">${esc(who) || '&nbsp;'}</span>
        ${visitMark}
      </button>`;
  }

  // ---------- תכנון ביקורים ----------
  function samePerson(a, b) { return !!a && !!b && ((!!a.id && a.id === b.id) || nameKey(a.name) === nameKey(b.name)); }
  function goingNames(p) { return p.going.map(g => personName(g.id) || g.name); }
  function goingOn(ds) {
    return [...new Set(state.settings.plans.filter(p => p.date === ds).flatMap(goingNames))].join(', ');
  }
  function upcomingPlans() {
    return state.settings.plans.filter(p => p.date >= todayStr())
      .sort((a, b) => (a.date + (a.time || '99')).localeCompare(b.date + (b.time || '99')));
  }
  function planWhen(p) {
    const d = parseYmd(p.date);
    return 'יום ' + DAYS[d.getDay()] + ', ' + d.getDate() + ' ב' + MONTHS[d.getMonth()] + (p.time ? ' בשעה ' + p.time : '');
  }
  function altBy(a) { return personName(a.by.id) || a.by.name; }
  function openAlts(p) { return p.alts.filter(a => a.date >= todayStr()); }
  function planShareUrl(p) {
    const text = '🏠 מתכננים ביקור אצל ' + state.settings.grandmaName + '\n' + planWhen(p)
      + (p.note ? '\n' + p.note : '')
      + '\nמגיעים: ' + goingNames(p).join(', ')
      + openAlts(p).map(a => '\nהוצע גם: ' + planWhen(a) + ' (' + altBy(a) + ')').join('')
      + '\nמי מצטרף?\n\n' + location.origin + location.pathname;
    return 'https://wa.me/?text=' + encodeURIComponent(text);
  }

  let planBusy = '';
  function renderPlans() {
    const plans = upcomingPlans();
    return `
      <section class="card">
        <h2>ביקורים מתוכננים</h2>
        ${plans.length ? `<ul class="plans">${plans.map(p => {
          const joined = p.going.some(g => samePerson(g, me()));
          const mine = samePerson(p.by, me());
          const busy = planBusy ? 'disabled' : '';
          return `
          <li>
            <div class="plan-top">
              <b>${esc(planWhen(p))}</b>
              ${mine && !state.readOnly ? `<button class="del" data-act="plan-del" data-id="${esc(p.id)}" aria-label="ביטול הביקור שתכננתי" ${busy}>×</button>` : ''}
            </div>
            ${p.note ? `<div class="h-note">${esc(p.note)}</div>` : ''}
            <div class="plan-going">מגיעים (${p.going.length}): <b>${esc(goingNames(p).join(', '))}</b></div>
            ${openAlts(p).map(a => `
              <div class="plan-alt">
                <span>💡 ${esc(altBy(a))} מציע/ה: <b>${esc(planWhen(a))}</b></span>
                ${mine && !state.readOnly ? `<button class="btn sm primary" data-act="alt-accept" data-id="${esc(p.id)}" data-alt="${esc(a.id)}" ${busy}>לעבור ליום הזה</button>` : ''}
                ${samePerson(a.by, me()) && !state.readOnly ? `<button class="del" data-act="alt-del" data-id="${esc(p.id)}" data-alt="${esc(a.id)}" aria-label="הסרת ההצעה שלי" ${busy}>×</button>` : ''}
              </div>`).join('')}
            <div class="plan-actions">
              ${mine || state.readOnly ? '' : `<button class="btn sm ${joined ? 'ghost' : 'visit'}" data-act="${joined ? 'plan-leave' : 'plan-join'}" data-id="${esc(p.id)}" ${busy}>${planBusy === p.id ? 'שומר…' : joined ? 'ביטול הגעה' : 'אני רוצה להצטרף'}</button>`}
              <a class="btn sm whatsapp" href="${esc(planShareUrl(p))}" target="_blank" rel="noopener">שיתוף בוואטסאפ</a>
            </div>
            ${mine || state.readOnly ? '' : `<div class="plan-actions">
              <button class="btn sm ghost" data-act="plan-other" data-id="${esc(p.id)}" ${busy}>אבקר ביום אחר</button>
              <button class="btn sm ghost" data-act="plan-suggest" data-id="${esc(p.id)}" ${busy}>להציע יום אחר</button>
            </div>`}
          </li>`;
        }).join('')}</ul>` : '<p class="muted">עוד לא תוכנן ביקור. מתכננים, ומי שרוצה מצטרף.</p>'}
        ${state.readOnly ? '' : '<button class="btn primary wide" data-act="plan-new">+ תכנון ביקור</button>'}
      </section>`;
  }

  /** משנה את התכנונים על בסיס הגרסה העדכנית בגיליון. change מחזיר הודעת שגיאה אם אי אפשר. */
  async function changePlans(planId, change, okMsg) {
    if (planBusy) return false;
    if (state.readOnly) { toast('אין לך הרשאת עריכה'); return false; }
    planBusy = planId;
    pending++; mutSeq++;
    rerender();
    let ok = false;
    try {
      for (let attempt = 0; ; attempt++) {
        const cur = mode === 'api' ? normalizeSettings((await api('all')).settings) : clone(state.settings);
        const problem = change(cur.plans);
        if (problem) { state.settings = cur; toast(problem); break; }
        const old = ymd(addDays(new Date(), -30)); // תכנונים שעברו מזמן לא נשמרים
        cur.plans = cur.plans.filter(p => p.date >= old);
        const prev = state.settings;
        state.settings = cur;
        try {
          await send('saveSettings', { settings: cur });
        } catch (e) {
          if (state.settings === cur) state.settings = prev;
          if (e && e.code === 'conflict' && attempt < 4) continue;
          throw e;
        }
        ok = true;
        if (okMsg) toast(okMsg);
        break;
      }
    } catch (e) {
      toast('השמירה נכשלה – נסו שוב');
    } finally {
      planBusy = ''; pending--;
      rerender();
    }
    return ok;
  }

  const PLAN_GONE = 'הביקור הזה כבר בוטל';
  function joinPlan(id) {
    if (!me()) return openNameSheet(() => joinPlan(id));
    const m = { id: me().id, name: me().name };
    return changePlans(id, plans => {
      const p = plans.find(x => x.id === id);
      if (!p) return PLAN_GONE;
      if (!p.going.some(g => samePerson(g, m))) p.going.push(m);
    }, 'הצטרפת לביקור 💛');
  }
  function leavePlan(id) {
    const m = me();
    return changePlans(id, plans => {
      const p = plans.find(x => x.id === id);
      if (!p) return PLAN_GONE;
      p.going = p.going.filter(g => !samePerson(g, m));
    }, 'ההגעה בוטלה');
  }
  async function cancelPlan(id) {
    const p = state.settings.plans.find(x => x.id === id);
    if (!p || !samePerson(p.by, me())) return;
    if (!await askConfirm('לבטל את הביקור ב' + planWhen(p) + '?', 'ביטול הביקור')) return;
    changePlans(id, plans => {
      const i = plans.findIndex(x => x.id === id);
      if (i >= 0) plans.splice(i, 1);
    }, 'הביקור בוטל');
  }

  function removeAlt(id, altId) {
    return changePlans(id, plans => {
      const p = plans.find(x => x.id === id);
      if (p) p.alts = p.alts.filter(a => a.id !== altId);
    }, 'ההצעה הוסרה');
  }
  async function acceptAlt(id, altId) {
    const p = state.settings.plans.find(x => x.id === id);
    const alt = p && p.alts.find(a => a.id === altId);
    if (!alt || !samePerson(p.by, me())) return;
    if (!await askConfirm('להעביר את הביקור ל' + planWhen(alt) + '? כל מי שהצטרף יישאר ברשימה.', 'להעביר')) return;
    let moved = null;
    const ok = await changePlans(id, plans => {
      const x = plans.find(y => y.id === id);
      const a = x && x.alts.find(y => y.id === altId);
      if (!a) return 'ההצעה הזאת כבר לא קיימת';
      x.date = a.date; x.time = a.time || x.time;
      x.alts = x.alts.filter(y => y.id !== altId);
      if (!x.going.some(g => samePerson(g, a.by))) x.going.push(a.by);
      moved = x;
    }, '');
    if (!ok) return;
    if ($sheetRoot.classList.contains('open')) toast('הביקור עבר ליום אחר');
    else openPlanSaved(moved, 'הביקור עבר ליום אחר');
  }

  /** kind: 'new' תכנון חדש, 'other' אבקר ביום אחר, 'suggest' הצעת יום אחר לתכנון קיים (fromId) */
  function openPlanSheet(kind = 'new', fromId = '') {
    if (!me()) return openNameSheet(() => openPlanSheet(kind, fromId));
    const from = state.settings.plans.find(p => p.id === fromId);
    if (kind !== 'new' && !from) { toast(PLAN_GONE); return; }
    const suggest = kind === 'suggest';
    const title = suggest ? '💡 להציע יום אחר' : kind === 'other' ? '🏠 אבקר ביום אחר' : '🏠 תכנון ביקור';
    const firstDate = ymd(addDays(from ? parseYmd(from.date) : new Date(), 1));
    $sheetRoot.innerHTML = `
      <div class="backdrop" data-close></div>
      <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="plan-title">
        <div class="grab"></div>
        <h2 id="plan-title">${title}</h2>
        ${from ? `<p class="muted">${suggest ? 'במקום' : 'הביקור הקיים'}: ${esc(planWhen(from))}</p>` : ''}
        <form>
          <div class="plan-when">
            <label class="field"><span>תאריך</span><input type="date" id="plan-date" min="${todayStr()}" value="${firstDate}" required></label>
            <label class="field"><span>שעה (לא חובה)</span><input type="time" id="plan-time"></label>
          </div>
          ${suggest ? '' : `<label class="field"><span>הערה (לא חובה)</span><input type="text" id="plan-note" maxlength="200" placeholder="למשל: מביאים עוגה"></label>`}
          <div class="sheet-actions">
            <button type="button" class="btn ghost" data-close>ביטול</button>
            <button type="submit" class="btn primary">שמירה ✓</button>
          </div>
        </form>
      </div>`;
    revealSheet();
    $sheetRoot.onchange = null;
    $sheetRoot.onclick = (ev) => { if (ev.target.closest('[data-close]')) closeSheet(); };
    $sheetRoot.querySelector('form').onsubmit = async (ev) => {
      ev.preventDefault();
      const val = id => document.getElementById(id).value.trim();
      if (!val('plan-date') || val('plan-date') < todayStr()) { toast('בחרו תאריך מהיום והלאה'); return; }
      if (planBusy) { toast('עוד רגע, שומר שינוי קודם'); return; }
      const m = { id: me().id, name: me().name };
      const id = uid(), date = val('plan-date'), time = val('plan-time').slice(0, 5);
      if (suggest && date === from.date && (!time || time === from.time)) { toast('זה המועד הקיים. בחרו יום או שעה אחרים'); return; }
      const plan = suggest ? null : { id, date, time, note: val('plan-note'), by: m, going: [m], alts: [] };
      let saved = plan;
      const btn = $sheetRoot.querySelector('[type=submit]');
      btn.disabled = true; btn.textContent = 'שומר…';
      const ok = await changePlans(suggest ? fromId : id, plans => {
        const src = plans.find(x => x.id === fromId);
        if (suggest) {
          if (!src) return PLAN_GONE;
          if (!src.alts.some(a => a.date === date && a.time === time)) src.alts.push({ id, date, time, by: m });
          saved = src;
          return;
        }
        // מי שמבקר ביום אחר יורד מהביקור המקורי
        if (src) src.going = src.going.filter(g => !samePerson(g, m));
        plans.push(plan);
      }, '');
      const stillHere = $sheetRoot.contains(btn) && $sheetRoot.classList.contains('open');
      if (ok && stillHere) openPlanSaved(saved, suggest ? 'ההצעה נוספה' : 'הביקור נקבע');
      else if (ok) toast(suggest ? 'ההצעה נוספה 💛' : 'הביקור נקבע 💛');
      else if (stillHere) { btn.disabled = false; btn.textContent = 'שמירה ✓'; }
    };
  }

  function openPlanSaved(plan, title) {
    $sheetRoot.innerHTML = `
      <div class="backdrop" data-close></div>
      <div class="sheet thanks" role="dialog" aria-modal="true" aria-labelledby="saved-title">
        <div class="grab"></div>
        <div class="big-heart" aria-hidden="true">🏠</div>
        <h2 id="saved-title">${title}</h2>
        <p class="muted">${esc(planWhen(plan))}</p>
        <a class="btn whatsapp" href="${esc(planShareUrl(plan))}" target="_blank" rel="noopener">שיתוף בוואטסאפ</a>
        <button class="btn ghost" data-close>סגירה</button>
      </div>`;
    revealSheet();
    $sheetRoot.onclick = (ev) => { if (ev.target.closest('[data-close]')) closeSheet(); };
  }

  // מוחקים רק רישומים שנרשמו בשם שלי
  function isMine(e) {
    const m = me();
    return !!m && nameKey(e.name) === nameKey(m.name);
  }
  function delButton(e) {
    if (!isMine(e) || state.readOnly) return '';
    return `<button class="del" data-act="delete" data-id="${esc(e.id)}" aria-label="מחיקת ${e.type === 'visit' ? 'הביקור' : 'השיחה'} שלי">×</button>`;
  }
  async function deleteEntry(id) {
    const e = state.log.find(x => x.id === id);
    if (!e || !isMine(e)) return;
    const what = (e.type === 'visit' ? 'הביקור' : 'השיחה') + ' שלך (' + relDay(e.date) + ')';
    if (!await askConfirm('למחוק את ' + what + '?', 'מחיקה')) return;
    mutate('delete', { id: e.id },
      () => { state.log = state.log.filter(x => x.id !== e.id); },
      () => { state.log.push(e); },
      'נמחק');
  }

  function renderHistory() {
    const items = state.log.slice().sort((a, b) => (b.date + (b.ts || '')).localeCompare(a.date + (a.ts || ''))).slice(0, 8);
    if (!items.length) return `
      <section class="card">
        <h2>יומן</h2>
        <p class="muted">עוד אין רישומים. אחרי שיחה עם ${esc(state.settings.grandmaName)} לוחצים על הכפתור למעלה.</p>
      </section>`;
    return `
      <section class="card">
        <h2>יומן אחרון</h2>
        <ul class="history">
          ${items.map(e => `
            <li>
              <span class="h-ico ${e.type}">${TYPE_ICON[e.type] || '•'}</span>
              <div class="h-body">
                <div class="h-top"><b>${esc(e.name)}</b> <span>${TYPE_LABEL[e.type] || ''} · ${relDay(e.date)}${e.ts && e.date === ymd(new Date(e.ts)) ? ' ' + timeOf(e.ts) : ''}</span></div>
                ${e.note ? `<div class="h-note">${esc(e.note)}</div>` : ''}
              </div>
              ${delButton(e)}
            </li>`).join('')}
        </ul>
      </section>`;
  }

  // ---------- עמוד נתונים ----------
  function monthPrefix(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1); }
  function daysText(n) { return n === 1 ? 'יום אחד' : n === 2 ? 'יומיים' : n + ' ימים'; }

  /** דירוג לפי סך השיחות והביקורים. מי שהגיעו לאותו מספר חולקים את אותו מקום. */
  function ranking(entries) {
    const map = new Map();
    state.settings.people.forEach(p => map.set(p.name, { name: p.name, call: 0, visit: 0 }));
    entries.forEach(e => {
      if (!map.has(e.name)) map.set(e.name, { name: e.name, call: 0, visit: 0 });
      map.get(e.name)[e.type]++;
    });
    const rows = [...map.values()].map(x => Object.assign(x, { total: x.call + x.visit }))
      .sort((a, b) => b.total - a.total || b.visit - a.visit || a.name.localeCompare(b.name, 'he'));
    rows.forEach((x, i) => { x.place = i && rows[i - 1].total === x.total ? rows[i - 1].place : i + 1; });
    return rows;
  }

  function streaks() {
    const has = new Set(state.log.map(e => e.date).filter(Boolean));
    let longest = 0, run = 0, prev = '';
    [...has].sort().forEach(d => {
      run = prev && ymd(addDays(parseYmd(prev), 1)) === d ? run + 1 : 1;
      longest = Math.max(longest, run);
      prev = d;
    });
    // היום עוד לא נגמר, ולכן יום בלי שיחה עד עכשיו לא שובר את הרצף
    let d = new Date(), current = 0;
    if (!has.has(ymd(d))) d = addDays(d, -1);
    while (has.has(ymd(d))) { current++; d = addDays(d, -1); }
    return { current, longest };
  }

  /** הרצף האישי הארוך ביותר: כמה ימים רצופים כל אחד רשם שיחה או ביקור. */
  function personStreaks(entries) {
    const by = new Map();
    entries.forEach(e => {
      if (!e.date || !e.name) return;
      if (!by.has(e.name)) by.set(e.name, new Set());
      by.get(e.name).add(e.date);
    });
    return [...by].map(([name, dates]) => {
      let best = 0, run = 0, prev = '';
      [...dates].sort().forEach(d => {
        run = prev && ymd(addDays(parseYmd(prev), 1)) === d ? run + 1 : 1;
        best = Math.max(best, run);
        prev = d;
      });
      return { name, n: best };
    });
  }

  function joinNames(names) {
    const n = names.map(esc);
    return n.length < 2 ? n.join('') : n.slice(0, -1).join(', ') + ' ו' + n[n.length - 1];
  }

  /** כרטיס השיאנים: מי הכי מתקשר, מי הכי מבקר, ומי מחזיק את הרצף האישי הארוך. תיקו מציג את כולם. */
  function renderRecords(rows, entries, title) {
    const rec = (icon, label, list, unit) => {
      const top = Math.max(0, ...list.map(x => x.n));
      const names = top ? list.filter(x => x.n === top).map(x => x.name) : [];
      return `
        <li class="rec">
          <span class="rec-ico" aria-hidden="true">${icon}</span>
          <div class="rec-body"><small>${label}</small><b>${names.length ? joinNames(names) : 'עוד אין'}</b></div>
          ${top ? `<span class="rec-num"><b>${top}</b><small>${unit(top)}</small></span>` : ''}
        </li>`;
    };
    return `
      <section class="card">
        <h2>🏆 ${title}</h2>
        <ul class="recs">
          ${rec('📞', 'הכי הרבה שיחות', rows.map(x => ({ name: x.name, n: x.call })), n => n === 1 ? 'שיחה' : 'שיחות')}
          ${rec('🏠', 'הכי הרבה ביקורים', rows.map(x => ({ name: x.name, n: x.visit })), n => n === 1 ? 'ביקור' : 'ביקורים')}
          ${rec('🔥', 'הרצף האישי הארוך', personStreaks(entries), n => n === 1 ? 'יום' : 'ימים ברצף')}
        </ul>
      </section>`;
  }

  function renderStatsPage() {
    const now = new Date();
    const month = monthPrefix(now);
    const inMonth = state.log.filter(e => e.date.startsWith(month));
    const isMonth = state.period === 'month';
    const entries = isMonth ? inMonth : state.log;
    const rows = ranking(entries);
    const max = Math.max(1, ...rows.map(x => x.total));
    const medal = ['🥇', '🥈', '🥉'];

    const podium = `
      <section class="card">
        <h2>הדירוג המשפחתי</h2>
        <div class="seg">
          <button data-act="period" data-period="month" class="${isMonth ? 'on' : ''}" aria-pressed="${isMonth}">${MONTHS[now.getMonth()]}</button>
          <button data-act="period" data-period="all" class="${isMonth ? '' : 'on'}" aria-pressed="${!isMonth}">כל הזמן</button>
        </div>
        ${entries.length ? `
        <ol class="rank">
          ${rows.map(x => `
            <li>
              <span class="r-place">${!x.total ? '–' : medal[x.place - 1] ? `<span role="img" aria-label="מקום ${x.place}">${medal[x.place - 1]}</span>` : x.place}</span>
              <div class="r-body">
                <div class="r-top"><b>${esc(x.name)}</b><span>📞 ${x.call} · 🏠 ${x.visit}</span></div>
                <div class="r-bar"><i class="c" style="width:${x.call / max * 100}%"></i><i class="v" style="width:${x.visit / max * 100}%"></i></div>
              </div>
              <b class="r-total">${x.total}</b>
            </li>`).join('')}
        </ol>
        <div class="legend"><span><i class="dot call"></i>שיחות</span><span><i class="dot visit"></i>ביקורים</span></div>`
        : `<p class="muted">${isMonth ? 'עוד אין רישומים החודש. מי ראשון?' : 'עוד אין רישומים. מי ראשון?'}</p>`}
      </section>`;

    let facts = '';
    if (state.log.length) {
      const st = streaks();
      const lastVisit = state.log.filter(e => e.type === 'visit').sort((a, b) => (b.date + b.ts).localeCompare(a.date + a.ts))[0];
      const prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const prevPrefix = monthPrefix(prevStart);
      const cutoff = prevPrefix + '-' + pad(now.getDate());
      const prevCount = state.log.filter(e => e.date.startsWith(prevPrefix) && e.date <= cutoff).length;
      const covered = new Set(inMonth.map(e => e.date)).size;

      const byDay = [0, 0, 0, 0, 0, 0, 0];
      state.log.forEach(e => { if (e.date) byDay[parseYmd(e.date).getDay()]++; });
      const top = Math.max(...byDay);
      const best = DAYS.filter((_, i) => byDay[i] === top);

      const tile = (label, value, note) => `<div class="tile"><span>${label}</span><b>${value}</b><small>${note}</small></div>`;
      facts = `
      <section class="card">
        <h2>מידע מעניין</h2>
        <div class="tiles">
          ${tile('🔥 הרצף הנוכחי', st.current ? daysText(st.current) : 'אין רצף', st.current ? 'עם שיחה או ביקור כל יום' : 'שיחה אחת היום ומתחילים')}
          ${tile('🏆 הרצף הארוך ביותר', daysText(st.longest), 'השיא המשפחתי')}
          ${tile('🏠 הביקור האחרון', lastVisit ? relDay(lastVisit.date) : 'עוד לא היה', lastVisit ? esc(lastVisit.name) : 'מי קופץ אליה?')}
          ${tile('📅 ימים עם קשר החודש', covered + '/' + now.getDate(), 'מתחילת ' + MONTHS[now.getMonth()])}
          ${tile('📈 רישומים החודש', inMonth.length, prevCount + ' עד אותו תאריך ב' + MONTHS[prevStart.getMonth()])}
          ${tile('💛 סך הכול', state.log.length, 'שיחות וביקורים')}
        </div>
      </section>
      <section class="card">
        <h2>באילו ימים היא הכי שומעת מכם</h2>
        ${best.length <= 2 ? `<p class="muted">הכי הרבה: יום ${best.join(' ויום ')}</p>` : ''}
        <div class="cols">
          ${byDay.map((n, i) => `<div class="col"><b>${n}</b><div class="col-track"><i style="height:${top ? n / top * 100 : 0}%"></i></div><span aria-label="יום ${DAYS[i]}">${DAYS_SHORT[i]}</span></div>`).join('')}
        </div>
      </section>`;
    }

    $app.innerHTML = `
      ${header('נתונים', '')}
      ${state.error ? `<div class="demo err">${esc(state.error)}</div>` : ''}
      ${state.loaded ? podium + (entries.length ? renderRecords(rows, entries, isMonth ? 'השיאנים של ' + MONTHS[now.getMonth()] : 'שיאני כל הזמן') : '') + facts : '<div class="demo">טוען נתונים…</div>'}
      ${navBar()}`;
  }

  // ---------- חלון רישום ----------
  const $sheetRoot = document.getElementById('sheet-root');

  // מיידי ולא ב-requestAnimationFrame, שעלול לרוץ אחרי closeSheet ולהשאיר חלון ריק "פתוח"
  function revealSheet() { void $sheetRoot.offsetWidth; $sheetRoot.classList.add('open'); }

  function openLogSheet(type, dateStr) {
    if (!me()) {
      openNameSheet(() => openLogSheet(type, dateStr));
      return;
    }
    const sheet = { type, date: dateStr || todayStr(), name: me().name, note: '' };

    function draw() {
      const yest = ymd(addDays(new Date(), -1));
      const isOther = sheet.date !== todayStr() && sheet.date !== yest;
      $sheetRoot.innerHTML = `
        <div class="backdrop" data-close></div>
        <div class="sheet" role="dialog" aria-modal="true" aria-label="רישום">
          <div class="grab"></div>
          <h2>${sheet.type === 'visit' ? '🏠 רישום ביקור' : '📞 רישום שיחה'}</h2>

          <div class="seg">
            <button class="${sheet.type === 'call' ? 'on' : ''}" data-type="call">📞 שיחה</button>
            <button class="${sheet.type === 'visit' ? 'on' : ''}" data-type="visit">🏠 ביקור</button>
          </div>

          <p class="muted">נרשם בשם <b>${esc(sheet.name)}</b></p>

          <label class="lbl">מתי?</label>
          <div class="chips">
            <button class="pchip ${sheet.date === todayStr() ? 'on' : ''}" data-date="${todayStr()}">היום</button>
            <button class="pchip ${sheet.date === yest ? 'on' : ''}" data-date="${yest}">אתמול</button>
            <label class="pchip date-pick ${isOther ? 'on' : ''}">
              ${isOther ? relDay(sheet.date) : 'תאריך אחר'}
              <input type="date" max="${todayStr()}" value="${sheet.date}">
            </label>
          </div>

          <label class="lbl" for="note">הערה (לא חובה)</label>
          <textarea id="note" rows="2" maxlength="500" placeholder="איך היא? צריכה משהו?">${esc(sheet.note)}</textarea>

          <div class="sheet-actions">
            <button class="btn ghost" data-close>ביטול</button>
            <button class="btn primary" data-save>שמירה ✓</button>
          </div>
        </div>`;
      revealSheet();
    }

    $sheetRoot.onclick = (ev) => {
      const t = ev.target.closest('button, [data-close]');
      if (!t) return;
      if (t.hasAttribute('data-close')) return closeSheet();
      if (t.dataset.type) { sheet.type = t.dataset.type; keepNote(); draw(); return; }
      if (t.dataset.date) { sheet.date = t.dataset.date; keepNote(); draw(); return; }
      if (t.hasAttribute('data-save')) {
        keepNote();
        const entry = { id: uid(), ts: new Date().toISOString(), date: sheet.date, type: sheet.type, name: sheet.name, note: sheet.note.trim() };
        closeSheet();
        mutate('add', { entry },
          () => { state.log.push(entry); },
          () => { state.log = state.log.filter(e => e.id !== entry.id); },
          '')
          .then(ok => {
            if (!ok) return;
            // אם כבר נפתח חלון אחר בזמן השמירה, לא מחליפים אותו
            if ($sheetRoot.classList.contains('open')) toast(entry.type === 'visit' ? 'הביקור נרשם 💛' : 'השיחה נרשמה 💛');
            else openThanks(entry.type);
          });
      }
    };
    $sheetRoot.onchange = (ev) => {
      if (ev.target.type === 'date' && ev.target.value) { keepNote(); sheet.date = ev.target.value > todayStr() ? todayStr() : ev.target.value; draw(); }
    };
    function keepNote() { const n = document.getElementById('note'); if (n) sheet.note = n.value; }
    draw();
  }

  function openNameSheet(then) {
    const people = state.settings.people;
    const cur = me();
    $sheetRoot.innerHTML = `
      <div class="backdrop" ${cur ? 'data-close' : ''}></div>
      <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="name-title">
        <div class="grab"></div>
        <h2 id="name-title">איך קוראים לך?</h2>
        ${people.length ? `<p class="lbl">אם השם שלך כבר כאן, לוחצים עליו:</p>
        <div class="chips">${people.map(p => `<button class="pchip ${cur && cur.id === p.id ? 'on' : ''}" data-name="${esc(p.name)}">${esc(p.name)}</button>`).join('')}</div>` : ''}
        <form class="add-person">
          <input type="text" id="my-name" maxlength="40" autocomplete="name" enterkeyhint="done" aria-label="השם שלך" placeholder="השם שלך">
          <button class="btn primary sm" type="submit">שמירה</button>
        </form>
        <p class="muted name-hint">במכשיר אחר כותבים את אותו שם. אם יש במשפחה עוד מישהו עם אותו שם, מוסיפים שם משפחה.</p>
      </div>`;
    revealSheet();
    const join = (name) => {
      if (!name.trim()) { document.getElementById('my-name').focus(); return; }
      if (!cur || nameKey(name) !== nameKey(cur.name)) remember(name);
      closeSheet();
      render();
      syncMe();
      if (then) then();
    };
    $sheetRoot.onchange = null;
    $sheetRoot.onclick = (ev) => {
      const chip = ev.target.closest('[data-name]');
      if (chip) join(chip.dataset.name);
      else if (ev.target.closest('[data-close]')) closeSheet();
    };
    $sheetRoot.querySelector('form').onsubmit = (ev) => { ev.preventDefault(); join(document.getElementById('my-name').value); };
  }

  function shareText(type) {
    const { grandmaName: g, grandmaPhone: phone } = state.settings;
    return (type === 'visit' ? 'ביקרתי את ' : 'דיברתי עם ') + g + ', ומה איתכם?'
      + (phone ? '\nאולי תחייגו גם?\n' + phone : '')
      + '\n\n' + location.origin + location.pathname;
  }

  // כפתור "מישהו דיבר היום?" – הקישור לדף ask/ כדי שבוואטסאפ תופיע התצוגה המקדימה עם הלב
  function askShareUrl() {
    const { grandmaName: g, grandmaPhone: phone } = state.settings;
    const text = '❤️ מישהו דיבר עם ' + g + ' היום?'
      + (phone ? '\nאם לא – זה הזמן להתקשר:\n' + phone : '')
      + '\n\n' + location.origin + location.pathname.replace(/[^/]*$/, '') + 'ask/';
    return 'https://wa.me/?text=' + encodeURIComponent(text);
  }

  function openThanks(type) {
    const g = state.settings.grandmaName;
    const text = shareText(type);
    $sheetRoot.innerHTML = `
      <div class="backdrop" data-close></div>
      <div class="sheet thanks" role="dialog" aria-modal="true" aria-labelledby="thanks-title">
        <div class="grab"></div>
        <div class="big-heart" aria-hidden="true">❤️</div>
        <h2 id="thanks-title">שימחת את ${esc(g)}</h2>
        <a class="btn whatsapp" href="https://wa.me/?text=${encodeURIComponent(text)}" target="_blank" rel="noopener">שיתוף בוואטסאפ</a>
        <button class="btn ghost" data-close>סגירה</button>
      </div>`;
    revealSheet();
    $sheetRoot.onchange = null;
    $sheetRoot.onclick = (ev) => { if (ev.target.closest('[data-close]')) closeSheet(); };
  }

  function closeSheet() {
    $sheetRoot.classList.remove('open');
    setTimeout(() => { if (!$sheetRoot.classList.contains('open')) $sheetRoot.innerHTML = ''; }, 250);
  }

  function openDaySheet(dateStr) {
    const d = dayInfo(parseYmd(dateStr));
    $sheetRoot.innerHTML = `
      <div class="backdrop" data-close></div>
      <div class="sheet" role="dialog" aria-modal="true">
        <div class="grab"></div>
        <h2>יום ${DAYS[d.date.getDay()]} · ${d.date.getDate()} ב${MONTHS[d.date.getMonth()]}</h2>
        <div class="day-plan">
          <div>📞 בתור: <b>${esc(d.plannedCaller) || '—'}</b></div>
          <div>🏠 ביקור מתוכנן: <b>${esc(d.plannedVisitor) || '—'}</b></div>
        </div>
        ${d.calls.length ? `<ul class="history">${d.calls.map(e => `
          <li><span class="h-ico ${e.type}">${TYPE_ICON[e.type]}</span>
            <div class="h-body"><div class="h-top"><b>${esc(e.name)}</b> <span>${TYPE_LABEL[e.type]}${e.ts ? ' · ' + timeOf(e.ts) : ''}</span></div>
            ${e.note ? `<div class="h-note">${esc(e.note)}</div>` : ''}</div>${delButton(e)}</li>`).join('')}</ul>`
        : `<p class="muted">${d.ds > todayStr() ? 'היום הזה עוד לא הגיע.' : 'לא נרשמו שיחות ביום הזה.'}</p>`}
        <div class="sheet-actions">
          <button class="btn ghost" data-close>סגירה</button>
          ${d.ds <= todayStr() ? `<button class="btn primary" data-add>+ הוספת רישום</button>` : ''}
        </div>
      </div>`;
    revealSheet();
    $sheetRoot.onchange = null;
    $sheetRoot.onclick = (ev) => {
      const t = ev.target.closest('button, [data-close]');
      if (!t) return;
      if (t.hasAttribute('data-close')) return closeSheet();
      if (t.dataset.act === 'delete') return deleteEntry(t.dataset.id);
      if (t.hasAttribute('data-add')) openLogSheet('call', dateStr);
    };
  }

  // ---------- הגדרות ----------
  let draft = null, draftBase = null;

  function renderSettings() {
    if (!draft) { draft = clone(state.settings); draftBase = clone(state.settings); }
    const opts = (sel, emptyLabel) => `<option value="">${emptyLabel}</option>` +
      draft.people.map(p => `<option value="${esc(p.id)}" ${p.id === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
    const plannedVisits = Object.values(draft.schedule).filter(v => v.visit).length;

    $app.innerHTML = `
      ${header('הגדרות', '')}

      <section class="card">
        <h2>כללי</h2>
        <label class="field">
          <span>הטלפון של ${esc(draft.grandmaName)} (מופיע בשיתוף בוואטסאפ)</span>
          <input type="tel" id="g-phone" dir="ltr" value="${esc(draft.grandmaPhone)}" maxlength="20" autocomplete="off">
        </label>
        <div class="field row">
          <span>יעד ביקורים בשבוע</span>
          <div class="stepper">
            <button data-act="vpw" data-d="-1" aria-label="פחות">−</button>
            <b>${draft.visitsPerWeek}</b>
            <button data-act="vpw" data-d="1" aria-label="יותר">+</button>
          </div>
        </div>
      </section>

      <section class="card">
        <h2>בני המשפחה</h2>
        <ul class="people">
          ${draft.people.map((p, i) => `
            <li>
              <input type="text" class="p-name" data-i="${i}" value="${esc(p.name)}" placeholder="שם" maxlength="40">
              <button class="del" data-act="del-person" data-i="${i}" aria-label="הסרה">×</button>
            </li>`).join('')}
        </ul>
        <form class="add-person" data-form="add-person">
          <input type="text" id="new-person" placeholder="שם חדש…" maxlength="40" enterkeyhint="done">
          <button class="btn primary sm" type="submit">הוספה</button>
        </form>
      </section>

      <section class="card">
        <h2>לוח שבועי</h2>
        <p class="muted">מי מתקשר בכל יום, ומי מבקר. ${plannedVisits < draft.visitsPerWeek ? `<b class="warn-t">מתוכננים ${plannedVisits} ביקורים מתוך ${draft.visitsPerWeek}</b>` : `<b class="ok-t">✓ ${plannedVisits} ביקורים מתוכננים</b>`}</p>
        <div class="sched">
          <div class="sched-h"><span></span><span>📞 שיחה</span><span>🏠 ביקור</span></div>
          ${DAYS.map((d, i) => `
            <div class="sched-row">
              <span class="sd">${d}</span>
              <select data-day="${i}" data-kind="call" class="${draft.schedule[i].call ? '' : 'empty'}">${opts(draft.schedule[i].call, '— בחירה —')}</select>
              <select data-day="${i}" data-kind="visit" class="${draft.schedule[i].visit ? '' : 'empty'}">${opts(draft.schedule[i].visit, 'ללא')}</select>
            </div>`).join('')}
        </div>
        <button class="btn ghost sm" data-act="auto-rotate" ${draft.people.length ? '' : 'disabled'}>🔄 חלוקת שיחות אוטומטית בסבב</button>
      </section>

      <section class="card">
        <h2>שיתוף עם המשפחה</h2>
        ${mode === 'api' ? `<p class="muted">הדף פתוח: כל מי שמגיע לקישור יכול לראות ולסמן, בלי להתחבר.</p>
        <button class="btn ghost sm" data-act="copy-link">🔗 העתקת הקישור</button>` : `<p class="muted">${live ? 'הנתונים משותפים ומתעדכנים אצל כולם בזמן אמת.' : 'כרגע הנתונים נשמרים רק במכשיר הזה.'}
        כדי שכל אחד יוכל לסמן, בעל הדף לוחץ על <b>Share</b> ומזמין את בני המשפחה במייל עם הרשאת עריכה (Editor). צפייה בלבד לא מאפשרת לסמן.</p>`}
      </section>

      <div class="save-bar">
        <button class="btn ghost" data-act="back">ביטול</button>
        <button class="btn primary" data-act="save-settings">שמירת הגדרות</button>
      </div>
      ${navBar()}
    `;
  }

  function readDraftInputs() {
    if (!draft) return;
    const phone = document.getElementById('g-phone');
    if (phone) draft.grandmaPhone = phone.value.trim();
    document.querySelectorAll('.p-name').forEach(el => { draft.people[+el.dataset.i].name = el.value; });
    document.querySelectorAll('select[data-day]').forEach(el => { draft.schedule[el.dataset.day][el.dataset.kind] = el.value; });
  }

  function saveSettings() {
    readDraftInputs();
    draft.people = draft.people.map(p => ({ id: p.id, name: p.name.trim() })).filter(p => p.name);
    const ids = new Set(draft.people.map(p => p.id));
    for (let i = 0; i < 7; i++) {
      if (!ids.has(draft.schedule[i].call)) draft.schedule[i].call = '';
      if (!ids.has(draft.schedule[i].visit)) draft.schedule[i].visit = '';
    }
    const next = normalizeSettings(draft);
    const prev = state.settings;
    draft = null;
    state.view = 'home';
    window.scrollTo(0, 0);
    mutate('saveSettings', { settings: next, base: draftBase },
      () => { state.settings = next; },
      () => { state.settings = prev; },
      'ההגדרות נשמרו');
  }

  // ---------- אירועים ----------
  $app.addEventListener('click', (ev) => {
    const t = ev.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    if (t.tagName === 'A') ev.preventDefault();
    switch (act) {
      case 'copy-link':
        navigator.clipboard.writeText(location.origin + location.pathname)
          .then(() => toast('הקישור הועתק'), () => toast('ההעתקה נכשלה'));
        break;
      case 'go': go(t.dataset.view); break;
      case 'period': state.period = t.dataset.period; render(); break;
      case 'back': draft = null; state.view = 'home'; render(); window.scrollTo(0, 0); break;
      case 'week-prev': state.weekOffset--; render(); break;
      case 'week-next': if (state.weekOffset < 0) { state.weekOffset++; render(); } break;
      case 'switch-me': openNameSheet(); break;
      case 'log': openLogSheet(t.dataset.type); break;
      case 'day': openDaySheet(t.dataset.date); break;
      case 'delete': deleteEntry(t.dataset.id); break;
      case 'plan-new': openPlanSheet(); break;
      case 'plan-other': openPlanSheet('other', t.dataset.id); break;
      case 'plan-suggest': openPlanSheet('suggest', t.dataset.id); break;
      case 'alt-accept': acceptAlt(t.dataset.id, t.dataset.alt); break;
      case 'alt-del': removeAlt(t.dataset.id, t.dataset.alt); break;
      case 'plan-join': joinPlan(t.dataset.id); break;
      case 'plan-leave': leavePlan(t.dataset.id); break;
      case 'plan-del': cancelPlan(t.dataset.id); break;
      case 'vpw': readDraftInputs(); draft.visitsPerWeek = Math.max(0, Math.min(7, draft.visitsPerWeek + Number(t.dataset.d))); renderSettings(); break;
      case 'del-person': {
        readDraftInputs();
        const p = draft.people[+t.dataset.i];
        const go = () => { draft.people.splice(draft.people.indexOf(p), 1); renderSettings(); };
        if (p && p.name) askConfirm('להסיר את ' + p.name + '? הרישומים הקודמים יישארו.', 'הסרה').then(ok => ok && go());
        else go();
        break;
      }
      case 'auto-rotate': {
        readDraftInputs();
        const ps = draft.people.filter(p => p.name.trim());
        if (!ps.length) return;
        for (let i = 0; i < 7; i++) draft.schedule[i].call = ps[i % ps.length].id;
        renderSettings();
        toast('השיחות חולקו בסבב – אפשר לשנות ידנית');
        break;
      }
      case 'save-settings': saveSettings(); break;
    }
  });

  $app.addEventListener('submit', (ev) => {
    const f = ev.target.closest('[data-form="add-person"]');
    if (!f) return;
    ev.preventDefault();
    readDraftInputs();
    const inp = document.getElementById('new-person');
    const name = inp.value.trim();
    if (!name) return;
    if (draft.people.some(p => p.name.trim() === name)) { toast('השם כבר ברשימה'); return; }
    draft.people.push({ id: uid(), name });
    renderSettings();
    const ni = document.getElementById('new-person'); if (ni) ni.focus();
  });

  $app.addEventListener('change', (ev) => {
    if (ev.target.matches('select[data-day]')) ev.target.classList.toggle('empty', !ev.target.value);
  });

  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeSheet(); });

  // ---------- toast ----------
  let toastTimer;
  function toast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  // ---------- חלון אישור (confirm לא זמין בתוך Claude) ----------
  function askConfirm(text, okLabel) {
    return new Promise(resolve => {
      $sheetRoot.innerHTML = `
        <div class="backdrop" data-close></div>
        <div class="sheet" role="alertdialog" aria-modal="true">
          <div class="grab"></div>
          <h2>${esc(text)}</h2>
          <div class="sheet-actions">
            <button class="btn ghost" data-close>ביטול</button>
            <button class="btn danger" data-ok>${esc(okLabel)}</button>
          </div>
        </div>`;
      revealSheet();
      $sheetRoot.onchange = null;
      $sheetRoot.onclick = (ev) => {
        const t = ev.target.closest('button, [data-close]');
        if (!t) return;
        closeSheet();
        resolve(t.hasAttribute('data-ok'));
      };
    });
  }

  // ---------- שמירת מצב בזמן עדכון גרסה ----------
  const hot = window.claude && window.claude.hot;
  if (hot && hot.snapshot) hot.snapshot(() => {
    if (state.view === 'settings') readDraftInputs();
    return { view: state.view, draft: draft, weekOffset: state.weekOffset };
  });

  // ---------- התחלה ----------
  function start(saved) {
    if (saved && saved.view === 'settings' && saved.draft) { state.view = 'settings'; draft = saved.draft; }
    if (saved && saved.view === 'stats') state.view = 'stats';
    if (saved && typeof saved.weekOffset === 'number') state.weekOffset = saved.weekOffset;
    render();
    connect();
  }
  if (hot && hot.ready) hot.ready(start); else start((hot && hot.data) || {});
})();

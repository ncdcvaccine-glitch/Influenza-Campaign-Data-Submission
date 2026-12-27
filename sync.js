/* الحفظ في الهاتف والإرسال إلى Firebase. يعمل في الصفحة وفي sw.js، لذلك يستمر الإرسال بعد إغلاق التطبيق على أندرويد. */
const Sync = (() => {
  const C = self.FIREBASE || {}, H = C.hosts || {};
  const ready = !!(C.apiKey && C.projectId);
  const AUTH = H.auth || 'https://identitytoolkit.googleapis.com/v1/accounts:signUp';
  const TOKEN = H.token || 'https://securetoken.googleapis.com/v1/token';
  const ROOT = 'projects/' + C.projectId + '/databases/(default)/documents';
  const STORE = (H.store || 'https://firestore.googleapis.com/v1/') + ROOT;

  let dbp;
  const open = () => dbp || (dbp = new Promise((ok, no) => {
    const r = indexedDB.open('flu-stats', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('reports', { keyPath: 'key' }); r.result.createObjectStore('kv'); r.result.createObjectStore('cache', { keyPath: 'id' }); };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => { dbp = null; no(r.error); };
  }));
  const tx = async (store, mode, fn) => {
    const db = await open();
    return new Promise((ok, no) => {
      const t = db.transaction(store, mode), q = fn(t.objectStore(store));
      t.oncomplete = () => ok(q && q.result);
      t.onerror = t.onabort = () => no(t.error);
    });
  };
  const get = (s, k) => tx(s, 'readonly', o => o.get(k));
  const all = s => tx(s, 'readonly', o => o.getAll());
  const put = (s, v, k) => tx(s, 'readwrite', o => k === undefined ? o.put(v) : o.put(v, k));

  const call = async (url, opt) => {
    const c = new AbortController(), timer = setTimeout(() => c.abort(), 25000);
    try {
      const r = await fetch(url, { ...opt, signal: c.signal });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error((j.error && j.error.message) || (Array.isArray(j) && j[0] && j[0].error && j[0].error.message) || 'HTTP ' + r.status); e.status = r.status; throw e; }
      return j;
    } finally { clearTimeout(timer); }
  };
  const json = (body, token) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) });

  // دخول مجهول الهوية: لكل هاتف معرّف ثابت، دون حساب أو كلمة مرور
  const auth = async (who, fresh) => {
    let a = await get('kv', who);
    if (a && !fresh && a.exp > Date.now() + 120000) return a;
    if (a) {
      try {
        const j = await call(TOKEN + '?key=' + C.apiKey, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(a.refresh) });
        a = { uid: j.user_id, id: j.id_token, refresh: j.refresh_token, exp: Date.now() + j.expires_in * 1000 };
        await put('kv', a, who); return a;
      } catch (e) { if (!/TOKEN_EXPIRED|USER_NOT_FOUND|USER_DISABLED|INVALID_REFRESH_TOKEN/.test(e.message)) throw e; }
    }
    const j = await call(AUTH + '?key=' + C.apiKey, json({ returnSecureToken: true }));
    a = { uid: j.localId, id: j.idToken, refresh: j.refreshToken, exp: Date.now() + j.expiresIn * 1000 };
    await put('kv', a, who); return a;
  };
  const authed = async (who, fn) => {
    const a = await auth(who);
    try { return await fn(a); } catch (e) { if (e.status !== 401) throw e; return fn(await auth(who, true)); }
  };
  const commit = (who, make) => authed(who, a => call(STORE + ':commit', json({ writes: make(a) }, a.id)));

  const int = v => ({ integerValue: String(v) });
  const stamp = [{ fieldPath: 'receivedAt', setToServerValue: 'REQUEST_TIME' }];
  const push = r => commit('user', a => [{
    update: { name: ROOT + '/reports/' + r.date + '_' + r.muni + '_' + a.uid, fields: {
      date: { stringValue: r.date }, muni: int(r.muni), name: { stringValue: r.name },
      n: { arrayValue: { values: r.n.map(int) } }, total: int(r.total), savedAt: int(r.savedAt), uid: { stringValue: a.uid } } },
    updateTransforms: stamp }]);

  let busy = null;
  const run = async () => {
    const left = (await all('reports')).filter(r => !r.sent).sort((a, b) => a.savedAt - b.savedAt);
    let failed = null;
    for (const r of left) {
      let err = '';
      try { await push(r); } catch (e) { err = e.status ? (e.status === 403 ? 'denied' : 'server') : 'net'; failed = e; }
      const now = await get('reports', r.key);
      if (now && now.savedAt === r.savedAt) await put('reports', { ...now, sent: !err, sentAt: err ? 0 : Date.now(), err });
      if (err === 'net') break;
    }
    return { count: left.length, failed };
  };
  const flush = () => {
    if (!ready) return Promise.resolve({ count: 0, failed: new Error('config') });
    if (busy) return busy.then(flush);
    const job = navigator.locks ? navigator.locks.request('flu-flush', run) : run();
    busy = Promise.resolve(job).finally(() => { busy = null; });
    return busy;
  };

  const plain = d => { const f = d.fields, v = x => Number((x && x.integerValue) || 0); return { id: d.name.split('/').pop(), date: f.date.stringValue, muni: v(f.muni), n: f.n.arrayValue.values.map(v), total: v(f.total), at: f.receivedAt.timestampValue, uid: f.uid.stringValue, deleted: !!(f.deleted && f.deleted.booleanValue) }; };
  // الإدارة: دخول بالرقم السري، ثم جلب الجديد فقط في كل تحديث
  const login = pin => commit('admin', a => [{ update: { name: ROOT + '/admins/' + a.uid, fields: { pin: { stringValue: pin } } } }]);
  const pull = async () => {
    const rows = new Map((await all('cache')).map(r => [r.id, r]));
    let last = [...rows.values()].reduce((m, r) => r.at > m ? r.at : m, '');
    let from = last ? new Date(Date.parse(last) - 120000).toISOString() : '1970-01-01T00:00:00Z';
    for (;;) {
      const res = await authed('admin', a => call(STORE + ':runQuery', json({ structuredQuery: { from: [{ collectionId: 'reports' }],
        where: { fieldFilter: { field: { fieldPath: 'receivedAt' }, op: 'GREATER_THAN_OR_EQUAL', value: { timestampValue: from } } },
        orderBy: [{ field: { fieldPath: 'receivedAt' } }], limit: 1000 } }, a.id)));
      const got = res.filter(x => x.document).map(x => plain(x.document));
      await tx('cache', 'readwrite', o => { got.forEach(r => o.put(r)); });
      got.forEach(r => rows.set(r.id, r));
      if (got.length < 1000 || got[got.length - 1].at === from) break;
      from = got[got.length - 1].at;
    }
    return [...rows.values()];
  };
  // حذف واستعادة مجموعة تقارير، على دفعات
  const each = async (ids, make, done) => { for (let i = 0; i < ids.length; i += 100) { const part = ids.slice(i, i + 100); await commit('admin', () => part.map(make)); if (done) await done(part); } };
  const markMany = (ids, deleted) => each(ids, id => ({ update: { name: ROOT + '/reports/' + id, fields: { deleted: { booleanValue: deleted } } }, updateMask: { fieldPaths: ['deleted'] }, updateTransforms: stamp, currentDocument: { exists: true } }));
  const purge = ids => each(ids, id => ({ delete: ROOT + '/reports/' + id }), part => tx('cache', 'readwrite', o => { part.forEach(id => o.delete(id)); }));
  // حالة الاتصال الفعلية بـ Firebase، وليس بالشبكة فقط
  const ping = async who => {
    if (!ready) return 'config';
    if (!navigator.onLine) return 'off';
    try { await auth(who); } catch (e) { return e.status ? 'config' : 'off'; }
    const c = new AbortController(), timer = setTimeout(() => c.abort(), 10000);
    try { await fetch(new URL(STORE).origin + '/', { mode: 'no-cors', cache: 'no-store', signal: c.signal }); return 'on'; } catch { return 'off'; } finally { clearTimeout(timer); }
  };
  const LINK = { on: 'متصل', off: 'غير متصل', config: 'خطأ في الربط بـ Firebase', wait: 'جارٍ الاتصال' };
  const watch = (who, els) => {
    const show = s => els.forEach(e => { e.className = 'link ' + s; e.textContent = LINK[s]; });
    const go = async () => { if (!document.hidden) show(await ping(who)); };
    show('wait'); go(); addEventListener('online', go); addEventListener('offline', () => show('off')); document.addEventListener('visibilitychange', go); setInterval(go, 30000); return go;
  };
  const forget = () => tx('cache', 'readwrite', o => { o.clear(); });

  return { ready, get, all, put, flush, login, pull, markMany, purge, watch, forget };
})();

/* 저장소: 기기(IndexedDB)에 먼저 저장하고, 구글 드라이브의 data.json·photos와 합칩니다.
   항목마다 고친 시각(u)이 있어, 폰 두 대에서 각각 적어도 항목별로 최신 것이 남습니다. */
const Store = (() => {
  const CFG = window.RN_CONFIG || {}, KINDS = ['recipes', 'meals', 'ings'], DAY = 864e5, KEEP = 30 * DAY;
  const blank = () => ({ app: 'recipe-note', v: 1, recipes: [], meals: [], ings: [], cats: null, files: {} });
  const ls = { get(k) { try { return JSON.parse(localStorage.getItem('rn.' + k)); } catch (e) { return null; } }, set(k, v) { try { v == null ? localStorage.removeItem('rn.' + k) : localStorage.setItem('rn.' + k, JSON.stringify(v)); } catch (e) {} } };
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  let D = blank(), gen = 0, onChange = () => {}, onStatus = () => {}, syncing = null, timer = 0, lastErr = '', canLeave = () => true;

  /* ----- 기기 저장 ----- */
  let dbp;
  const idb = () => dbp || (dbp = new Promise((a, b) => { const r = indexedDB.open('recipe-note', 1); r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('photos'); }; r.onsuccess = () => a(r.result); r.onerror = () => b(r.error); }));
  const run = async (s, mode, f) => { const d = await idb(); return new Promise((a, b) => { const t = d.transaction(s, mode), q = f(t.objectStore(s)); t.oncomplete = () => a(q.result); t.onerror = t.onabort = () => b(t.error); }); };
  const kvGet = k => run('kv', 'readonly', s => s.get(k));
  const phGet = id => run('photos', 'readonly', s => s.get(id)), phPut = (id, b) => run('photos', 'readwrite', s => s.put(b, id)), phKeys = () => run('photos', 'readonly', s => s.getAllKeys()), phDel = id => run('photos', 'readwrite', s => s.delete(id));

  /* ----- 합치기 ----- */
  function merge(a, b) {
    const o = blank();
    for (const k of KINDS) {
      const m = new Map((a[k] || []).map(x => [x.id, x]));
      for (const x of b[k] || []) { const y = m.get(x.id); if (!y || x.u > y.u || (x.u === y.u && x.del && !y.del)) m.set(x.id, x); }
      o[k] = [...m.values()].sort((x, y) => (x.id < y.id ? -1 : 1));
    }
    o.cats = (b.cats?.u || 0) > (a.cats?.u || 0) ? b.cats : a.cats || b.cats || null;
    const f = { ...(b.files || {}), ...(a.files || {}) };
    for (const id in f) if (a.files?.[id] === null || b.files?.[id] === null) f[id] = null;
    for (const id of Object.keys(f).sort()) o.files[id] = f[id];
    return o;
  }
  /* 지운 지 30일이 지나면 내용은 비우고 '지웠다'는 표시만 남깁니다. */
  const purge = d => { for (const k of KINDS) d[k] = d[k].map(x => x.del && !x.gone && Date.now() - x.del > KEEP ? { id: x.id, u: x.u + 1, del: x.del, gone: 1 } : x); return d; };
  const refs = d => { const s = new Set(); for (const r of d.recipes) { if (r.photo) s.add(r.photo); for (const c of [...(r.cards || []), ...(r.steps || [])]) if (c.img) s.add(c.img); } return s; };

  async function persist(dirty) {
    // 다른 창에서 저장한 것이 있으면 합쳐서 넣습니다.
    const d = await idb();
    await new Promise((a, b) => { const t = d.transaction('kv', 'readwrite'), s = t.objectStore('kv'), g = s.get('data'); g.onsuccess = () => { if (g.result) D = merge(D, g.result); s.put(D, 'data'); }; t.oncomplete = a; t.onerror = t.onabort = () => b(t.error); });
    if (dirty) { gen++; ls.set('dirty', Date.now()); }
  }
  async function put(kind, rec) { return putAll(kind, [rec]); }
  async function putAll(kind, recs) {
    const before = D, now = Date.now(), m = new Map(D[kind].map(x => [x.id, x]));
    for (const r of recs) m.set(r.id, { ...r, u: Math.max(now, (m.get(r.id)?.u || 0) + 1) });
    D = { ...D, [kind]: [...m.values()] };
    try { await persist(true); } catch (e) { D = before; throw e; }
    onChange(); schedule();
  }
  async function putCats(list) { const before = D; D = { ...D, cats: { list, u: Date.now() } }; try { await persist(true); } catch (e) { D = before; throw e; } onChange(); schedule(); }

  /* ----- 사진 ----- */
  const urls = new Map(), wait = new Map();
  async function shrink(f) {
    const u = URL.createObjectURL(f);
    try { const im = new Image(); im.src = u; await im.decode(); const k = Math.min(1, 1800 / Math.max(im.naturalWidth, im.naturalHeight)), c = document.createElement('canvas'); c.width = Math.round(im.naturalWidth * k); c.height = Math.round(im.naturalHeight * k); const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height); return await new Promise((a, b) => c.toBlob(x => x ? a(x) : b(Error('blob')), 'image/jpeg', .87)); }
    finally { URL.revokeObjectURL(u); }
  }
  async function addPhoto(file) { const b = await shrink(file), id = 'p' + uid(); await phPut(id, b); urls.set(id, URL.createObjectURL(b)); return id; }
  function photo(id) {
    if (urls.has(id)) return Promise.resolve(urls.get(id));
    if (!wait.has(id)) wait.set(id, (async () => {
      let b = await phGet(id);
      if (!b && D.files[id] && valid()) { b = await (await g(API + '/' + D.files[id] + '?alt=media')).blob(); await phPut(id, b).catch(() => {}); }
      if (!b) return ''; urls.set(id, URL.createObjectURL(b)); return urls.get(id);
    })().catch(() => '').finally(() => wait.delete(id)));
    return wait.get(id);
  }

  /* ----- 구글 로그인 (페이지 이동 방식) ----- */
  const REDIR = location.origin + location.pathname.replace(/index\.html$/, '');
  let tok = ls.get('tok');
  const valid = () => !!(tok && tok.exp > Date.now() + 30000);
  function login(silent) {
    const st = uid(); ls.set('auth', { st, silent: !!silent, hash: location.hash, at: Date.now() });
    const p = new URLSearchParams({ client_id: CFG.clientId, redirect_uri: REDIR, response_type: 'token', scope: 'openid email https://www.googleapis.com/auth/drive.file', state: st, prompt: silent ? 'none' : ls.get('email') ? '' : 'select_account' });
    if (!p.get('prompt')) p.delete('prompt');
    if (ls.get('email')) p.set('login_hint', ls.get('email'));
    location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + p);
  }
  function takeReturn() {
    if (!/(^|[#&])(access_token|error)=/.test(location.hash)) return;
    const h = new URLSearchParams(location.hash.slice(1)), a = ls.get('auth'); ls.set('auth', null);
    history.replaceState(null, '', REDIR + (a?.hash || ''));
    if (!a || a.st !== h.get('state')) return;
    if (h.get('access_token')) {
      if (!(h.get('scope') || '').includes('drive.file')) { lastErr = 'scope'; return; }
      tok = { v: h.get('access_token'), exp: Date.now() + (Number(h.get('expires_in')) || 3600) * 1000 }; ls.set('tok', tok); ls.set('linked', 1); ls.set('quiet', null);
    } else if (a.silent) ls.set('quiet', Date.now()); else lastErr = 'cancel';
  }
  /* 로그인이 만료됐으면 화면을 잠깐 넘겨 조용히 다시 받습니다. 구글에 닿지 않거나 방금 실패했으면 하지 않습니다. */
  async function trySilent() {
    if (!ls.get('linked') || valid() || !navigator.onLine || !canLeave()) return;
    if (Date.now() - (ls.get('quiet') || 0) < 6 * 36e5) return;
    const a = ls.get('auth'); if (a?.silent && Date.now() - a.at < 60000) return;
    try { await fetch('https://accounts.google.com/generate_204', { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(4000) }); } catch (e) { return; }
    if (canLeave()) login(true);
  }

  /* ----- 드라이브 ----- */
  const API = 'https://www.googleapis.com/drive/v3/files', UP = 'https://www.googleapis.com/upload/drive/v3/files', FOLDER = 'application/vnd.google-apps.folder', JH = { 'Content-Type': 'application/json' };
  async function g(url, o = {}) {
    const r = await fetch(url, { ...o, headers: { ...(o.headers || {}), Authorization: 'Bearer ' + tok.v } });
    if (r.status === 401) { tok = null; ls.set('tok', null); throw Error('login'); }
    if (!r.ok) { const t = await r.text().catch(() => ''), e = Error(/storageQuota/.test(t) ? 'quota' : 'drive ' + r.status); e.status = r.status; throw e; }
    return r;
  }
  const list = async (q, order = 'createdTime') => { let out = [], pt = ''; do { const j = await (await g(API + '?' + new URLSearchParams({ q, spaces: 'drive', orderBy: order, pageSize: '200', fields: 'nextPageToken,files(id,name,createdTime)', ...(pt ? { pageToken: pt } : {}) }))).json(); out = out.concat(j.files || []); pt = j.nextPageToken; } while (pt); return out; };
  async function dir(name, parent) {
    const f = await list(`name='${name}' and mimeType='${FOLDER}' and trashed=false` + (parent ? ` and '${parent}' in parents` : ''));
    return f[0]?.id || (await (await g(API + '?fields=id', { method: 'POST', headers: JH, body: JSON.stringify({ name, mimeType: FOLDER, ...(parent ? { parents: [parent] } : {}) }) })).json()).id;
  }
  async function upload(meta, blob, id) {
    const b = 'rn' + uid(), body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${blob.type}\r\n\r\n`, blob, `\r\n--${b}--`]);
    return (await (await g((id ? UP + '/' + id : UP) + '?uploadType=multipart&fields=id', { method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body })).json()).id;
  }
  const dirty = () => !!ls.get('dirty');
  const schedule = () => { onStatus(); clearTimeout(timer); timer = setTimeout(() => sync(), 1200); };
  function sync() {
    if (syncing) return syncing.then(() => dirty() && !lastErr ? sync() : null);
    if (!ls.get('linked') || !navigator.onLine) { onStatus(); return Promise.resolve(); }
    if (!valid()) { onStatus(); return trySilent(); }
    lastErr = '';
    syncing = work().catch(e => { lastErr = e.message || 'net'; }).finally(() => { syncing = null; onStatus(); });
    onStatus(); return syncing;
  }
  async function work() {
    if (!ls.get('email')) try { const i = await (await g('https://www.googleapis.com/oauth2/v3/userinfo')).json(); ls.set('email', i.email || null); } catch (e) { if (e.message === 'login') throw e; }
    const root = await dir('레시피노트'), photos = await dir('photos', root), files = await list(`name='data.json' and '${root}' in parents and trashed=false`);
    const start = gen; let remote = null, first = '';
    for (const f of files) {
      const t = await (await g(API + '/' + f.id + '?alt=media', { cache: 'no-store' })).text(); let j;
      try { j = JSON.parse(t); } catch (e) {}
      if (j?.app !== 'recipe-note' || !Array.isArray(j.recipes)) throw Error('format'); // 읽지 못한 파일은 덮어쓰지 않습니다
      if (!remote) first = t; remote = remote ? merge(remote, j) : j;
    }
    if (remote) { D = purge(merge(D, remote)); await persist(false); onChange(); }
    const need = refs(D);
    for (const id of need) if (!D.files[id]) { const b = await phGet(id); if (b) { const fid = await upload({ name: id + '.jpg', parents: [photos] }, b); D = { ...D, files: { ...D.files, [id]: fid } }; await persist(false); onStatus(); } }
    const live = refs(D);
    for (const id of Object.keys(D.files)) if (D.files[id] && !live.has(id)) { try { await g(API + '/' + D.files[id] + '?fields=id', { method: 'PATCH', headers: JH, body: '{"trashed":true}' }); } catch (e) { if (e.status !== 404) throw e; } D = { ...D, files: { ...D.files, [id]: null } }; }
    D = merge(D, blank()); const out = JSON.stringify(D);
    if (out !== first || files.length > 1) {
      const id = await upload(files[0] ? {} : { name: 'data.json', parents: [root] }, new Blob([out], { type: 'application/json' }), files[0]?.id);
      for (const f of files.slice(1)) await g(API + '/' + f.id + '?fields=id', { method: 'PATCH', headers: JH, body: '{"trashed":true}' });
      await weekly(root, id);
    }
    await persist(false);
    if (gen === start) ls.set('dirty', null); else schedule();
    ls.set('synced', Date.now()); fetchMissing();
  }
  async function weekly(root, id) {
    if (Date.now() - (ls.get('weekly') || 0) < 7 * DAY) return;
    try { const bk = await dir('backup', root), old = await list(`'${bk}' in parents and trashed=false`, 'createdTime desc');
      if (!old[0] || Date.now() - Date.parse(old[0].createdTime) > 6.5 * DAY) { await g(API + '/' + id + '/copy?fields=id', { method: 'POST', headers: JH, body: JSON.stringify({ name: 'data_' + new Date().toISOString().slice(0, 10) + '.json', parents: [bk] }) }); for (const f of old.slice(7)) await g(API + '/' + f.id + '?fields=id', { method: 'PATCH', headers: JH, body: '{"trashed":true}' }); }
      ls.set('weekly', Date.now()); } catch (e) {}
  }
  /* 다른 폰에서 올린 사진을 미리 받아 두면 인터넷 없이도 보입니다. */
  async function fetchMissing() { try { const have = new Set(await phKeys()); let n = 0; for (const id of refs(D)) if (!have.has(id) && D.files[id] && valid()) { if (await photo(id)) n++; } if (n) onChange(); } catch (e) {} }
  async function tidy(keep) { try { const live = refs(D); for (const id of await phKeys()) if (!live.has(id) && !keep.has(id) && Date.now() - parseInt(id.slice(1, 9), 36) > KEEP) await phDel(id); } catch (e) {} }

  return {
    ls, uid, put, putAll, putCats, addPhoto, photo, sync, login, merge, valid, trySilent, tidy,
    get data() { return D; }, get dirty() { return dirty(); }, get syncing() { return !!syncing; }, get error() { return lastErr; }, token: () => tok?.v,
    unlink() { tok = null; ['tok', 'linked', 'email', 'synced', 'quiet', 'weekly'].forEach(k => ls.set(k, null)); onStatus(); },
    async init(o) { onChange = o.change; onStatus = o.status; canLeave = o.canLeave; takeReturn(); D = merge(blank(), (await kvGet('data')) || {}); D = purge(D); navigator.storage?.persist?.(); onChange(); onStatus(); sync();
      addEventListener('online', () => sync()); document.addEventListener('visibilitychange', () => { if (!document.hidden && (dirty() || valid() && Date.now() - (ls.get('synced') || 0) > 3e5)) sync(); }); }
  };
})();

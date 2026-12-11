'use strict';
/**
 * Taggram server — без зависимостей, только Node.js >= 18.
 * Регистрация/вход, поиск людей, личные сообщения и подарки в реальном времени (SSE),
 * прочтение, «печатает…», онлайн-статус, редактирование/удаление/реакции, профиль.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC = path.join(__dirname, 'public');
const ADMINS = (process.env.ADMINS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
const ORIGIN = process.env.CORS_ORIGIN || '*';
const MAX_MSGS = +process.env.MAX_MSGS || 200000;

/* ---------------- хранилище ---------------- */
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'db.json');
let db = { users: {}, tokens: {}, msgs: [] };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) { if (e.code !== 'ENOENT') console.error('db read error', e.message); }
const byName = new Map(Object.values(db.users).map(u => [u.user.toLowerCase(), u.id]));
const byId = new Map(); db.msgs.forEach(m => byId.set(m.id, m));
const contacts = new Map(); // userId -> Set(userId)
function addContact(a, b) { (contacts.get(a) || contacts.set(a, new Set()).get(a)).add(b); (contacts.get(b) || contacts.set(b, new Set()).get(b)).add(a); }
db.msgs.forEach(m => addContact(m.from, m.to));

let saveT = null, dirty = false;
function save() { dirty = true; if (saveT) return; saveT = setTimeout(flush, 400); }
function flush() {
  saveT = null; if (!dirty) return; dirty = false;
  const tmp = DB_FILE + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, DB_FILE); } catch (e) { console.error('db write error', e.message); }
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { flush(); process.exit(0); });

/* ---------------- утилиты ---------------- */
const rid = (n = 9) => crypto.randomBytes(n).toString('base64url');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const now = () => Date.now();
const RESERVED = new Set(['taggram', 'admin', 'support', 'taggram_help', 'helper_bot', 'root', 'system', 'saved']);
function hashPass(p, salt) { return crypto.scryptSync(p, salt, 32).toString('hex'); }
const clip = (s, n) => String(s == null ? '' : s).slice(0, n);

const buckets = new Map();
function limit(key, max, ms) {
  const t = now(), b = buckets.get(key);
  if (!b || t - b.t > ms) { buckets.set(key, { t, n: 1 }); return true; }
  return ++b.n <= max;
}
setInterval(() => { const t = now(); for (const [k, b] of buckets) if (t - b.t > 3600e3) buckets.delete(k); }, 600e3).unref();

/* ---------------- онлайн (SSE) ---------------- */
const conns = new Map(); // userId -> Set(res)
const hidden = new Set(); // userId, скрывающие статус
const isOn = id => !hidden.has(id) && conns.has(id) && conns.get(id).size > 0;
function emit(userId, type, data) {
  const set = conns.get(userId); if (!set) return;
  const payload = 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const res of set) { try { res.write(payload); } catch (e) {} }
}
function pub(u) { return u ? { id: u.id, name: u.name, user: u.user, bio: u.bio || '', photo: u.photo || '', on: isOn(u.id), seen: u.seen || 0 } : null; }
function presence(id) {
  const u = db.users[id]; if (!u) return;
  const p = { id, on: isOn(id), seen: u.seen || 0 };
  for (const c of contacts.get(id) || []) emit(c, 'presence', p);
}
function pubMsg(m) {
  const o = { id: m.id, from: m.from, to: m.to, ts: m.ts, rd: !!m.rd };
  for (const k of ['t', 'g', 'gn', 'rep', 'fwd', 'ph', 'vo', 'ed']) if (m[k] !== undefined) o[k] = m[k];
  o.r = m.r || [];
  return o;
}

/* ---------------- HTTP ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
const gzCache = new Map();
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', ORIGIN);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}
function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(b);
}
const fail = (res, code, error) => json(res, code, { error });
function body(req, max = 700e3) {
  return new Promise((resolve, reject) => {
    let n = 0; const ch = [];
    req.on('data', c => { n += c.length; if (n > max) { reject({ code: 413, msg: 'too_large' }); req.destroy(); } else ch.push(c); });
    req.on('end', () => { try { resolve(ch.length ? JSON.parse(Buffer.concat(ch).toString('utf8')) : {}); } catch (e) { reject({ code: 400, msg: 'bad_json' }); } });
    req.on('error', () => reject({ code: 400, msg: 'bad_request' }));
  });
}
function auth(req, urlObj) {
  let t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || urlObj.searchParams.get('token') || '';
  if (!t) return null;
  const id = db.tokens[sha(t)];
  return id && db.users[id] ? db.users[id] : null;
}
function ip(req) { return (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim(); }

function serveStatic(req, res, p) {
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      if (path.extname(p)) { res.writeHead(404); return res.end('Not found'); }
      return serveStatic(req, res, '/index.html');
    }
    const ext = path.extname(file).toLowerCase(), type = MIME[ext] || 'application/octet-stream';
    const h = { 'Content-Type': type, 'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    const textual = /html|javascript|css|json|svg/.test(type);
    if (textual && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      const key = file + st.mtimeMs, hit = gzCache.get(key);
      const send = buf => { h['Content-Encoding'] = 'gzip'; h['Content-Length'] = buf.length; res.writeHead(200, h); res.end(buf); };
      if (hit) return send(hit);
      return fs.readFile(file, (e, data) => { if (e) { res.writeHead(500); return res.end(); } const z = zlib.gzipSync(data, { level: 6 }); gzCache.set(key, z); send(z); });
    }
    h['Content-Length'] = st.size; res.writeHead(200, h);
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------------- API ---------------- */
const USER_RE = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
function newSession(u) {
  const token = rid(32);
  db.tokens[sha(token)] = u.id; save();
  return token;
}
function meOf(u) { return Object.assign(pub(u), { on: true, admin: ADMINS.includes(u.user.toLowerCase()), created: u.created }); }

const routes = {
  'POST /api/register': async (req, res, u, q, b) => {
    if (!limit('reg:' + ip(req), 12, 3600e3)) return fail(res, 429, 'too_many');
    const user = clip(b.username, 40).replace(/^@/, ''), name = clip(b.name, 32).trim(), pass = String(b.password || '');
    if (!name) return fail(res, 400, 'name_required');
    if (!USER_RE.test(user)) return fail(res, 400, 'username_invalid');
    if (RESERVED.has(user.toLowerCase())) return fail(res, 409, 'username_taken');
    if (pass.length < 6 || pass.length > 128) return fail(res, 400, 'password_short');
    if (byName.has(user.toLowerCase())) return fail(res, 409, 'username_taken');
    const id = rid(6), salt = rid(12);
    const nu = { id, user, name, bio: '', photo: '', salt, hash: hashPass(pass, salt), created: now(), seen: now() };
    db.users[id] = nu; byName.set(user.toLowerCase(), id);
    const token = newSession(nu); save();
    json(res, 200, { token, me: meOf(nu) });
  },
  'POST /api/login': async (req, res, u, q, b) => {
    if (!limit('login:' + ip(req), 30, 600e3)) return fail(res, 429, 'too_many');
    const id = byName.get(clip(b.username, 40).replace(/^@/, '').toLowerCase()), nu = id && db.users[id];
    if (!nu) return fail(res, 401, 'bad_credentials');
    const h = hashPass(String(b.password || ''), nu.salt);
    if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(nu.hash))) return fail(res, 401, 'bad_credentials');
    json(res, 200, { token: newSession(nu), me: meOf(nu) });
  },
  'POST /api/logout': async (req, res, u) => {
    const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    delete db.tokens[sha(t)]; save(); json(res, 200, { ok: 1 });
  },
  'GET /api/me': async (req, res, u) => json(res, 200, { me: meOf(u) }),
  'GET /api/sync': async (req, res, u) => {
    const mine = []; const peers = new Set();
    for (let i = db.msgs.length - 1; i >= 0 && mine.length < 4000; i--) {
      const m = db.msgs[i];
      if (m.from === u.id || m.to === u.id) { mine.push(pubMsg(m)); peers.add(m.from === u.id ? m.to : m.from); }
    }
    mine.reverse();
    json(res, 200, { me: meOf(u), peers: [...peers].map(id => pub(db.users[id])).filter(Boolean), msgs: mine });
  },
  'GET /api/search': async (req, res, u, q) => {
    if (!limit('s:' + u.id, 40, 10e3)) return fail(res, 429, 'too_many');
    const s = clip(q.get('q'), 40).replace(/^@/, '').toLowerCase().trim();
    if (s.length < 2) return json(res, 200, { users: [] });
    const out = [];
    for (const x of Object.values(db.users)) {
      if (x.id === u.id) continue;
      const un = x.user.toLowerCase(), nm = x.name.toLowerCase();
      const score = un === s ? 0 : un.startsWith(s) ? 1 : nm.startsWith(s) ? 2 : (un.includes(s) || nm.includes(s)) ? 3 : 9;
      if (score < 9) out.push([score, x]);
    }
    out.sort((a, b) => a[0] - b[0] || a[1].user.localeCompare(b[1].user));
    json(res, 200, { users: out.slice(0, 20).map(a => pub(a[1])) });
  },
  'POST /api/send': async (req, res, u, q, b) => {
    if (!limit('m:' + u.id, 40, 10e3)) return fail(res, 429, 'too_many');
    const to = db.users[b.to]; if (!to || to.id === u.id) return fail(res, 404, 'no_user');
    let id = typeof b.id === 'string' && /^[\w-]{4,40}$/.test(b.id) ? b.id : rid(9);
    const ex = byId.get(id);
    if (ex) return json(res, 200, { ok: 1, msg: pubMsg(ex) });
    const m = { id, from: u.id, to: to.id, ts: now(), rd: false, r: [] };
    if (b.t != null) m.t = clip(b.t, 4096);
    for (const k of ['g']) if (b[k]) m[k] = clip(b[k], 60);
    for (const k of ['gn', 'rep', 'fwd', 'vo']) if (b[k] != null) { const j = JSON.stringify(b[k]); if (j.length <= 2500) m[k] = b[k]; }
    if (typeof b.ph === 'string' && b.ph.startsWith('data:image/') && b.ph.length <= 450e3) m.ph = b.ph;
    if (m.t === undefined && !m.g && !m.ph && m.vo === undefined) return fail(res, 400, 'empty');
    db.msgs.push(m); byId.set(id, m); addContact(u.id, to.id);
    if (db.msgs.length > MAX_MSGS) { const cut = db.msgs.splice(0, db.msgs.length - MAX_MSGS); cut.forEach(x => byId.delete(x.id)); }
    save();
    const pm = pubMsg(m);
    emit(to.id, 'msg', { msg: pm, peer: pub(u) });
    emit(u.id, 'msg', { msg: pm, peer: pub(to) }); // остальные устройства отправителя
    json(res, 200, { ok: 1, msg: pm });
  },
  'POST /api/read': async (req, res, u, q, b) => {
    const peer = db.users[b.peer]; if (!peer) return fail(res, 404, 'no_user');
    let ch = 0; const upTo = now();
    for (let i = db.msgs.length - 1; i >= 0 && i > db.msgs.length - 3000; i--) {
      const m = db.msgs[i]; if (m.from === peer.id && m.to === u.id && !m.rd) { m.rd = true; ch++; }
    }
    if (ch) { save(); emit(peer.id, 'read', { by: u.id, upTo }); emit(u.id, 'readme', { peer: peer.id }); }
    json(res, 200, { ok: 1 });
  },
  'POST /api/typing': async (req, res, u, q, b) => {
    if (limit('t:' + u.id, 1, 1500) && db.users[b.to]) emit(b.to, 'typing', { from: u.id });
    json(res, 200, { ok: 1 });
  },
  'POST /api/edit': async (req, res, u, q, b) => {
    const m = byId.get(b.id); if (!m || m.from !== u.id || m.t === undefined) return fail(res, 404, 'no_msg');
    m.t = clip(b.t, 4096); m.ed = 1; save();
    const d = { id: m.id, t: m.t }; emit(m.to, 'edit', d); emit(u.id, 'edit', d); json(res, 200, { ok: 1 });
  },
  'POST /api/delete': async (req, res, u, q, b) => {
    const m = byId.get(b.id); if (!m || m.from !== u.id) return fail(res, 404, 'no_msg');
    byId.delete(m.id); const i = db.msgs.indexOf(m); if (i >= 0) db.msgs.splice(i, 1); save();
    const d = { id: m.id }; emit(m.to, 'delete', d); emit(u.id, 'delete', d); json(res, 200, { ok: 1 });
  },
  'POST /api/react': async (req, res, u, q, b) => {
    const m = byId.get(b.id); if (!m || (m.from !== u.id && m.to !== u.id)) return fail(res, 404, 'no_msg');
    m.r = (m.r || []).filter(x => x.u !== u.id);
    const e = clip(b.e, 8); if (e) m.r.push({ e, u: u.id });
    save();
    const d = { id: m.id, r: m.r }; emit(m.from, 'react', d); emit(m.to, 'react', d); json(res, 200, { ok: 1 });
  },
  'POST /api/profile': async (req, res, u, q, b) => {
    if (b.name !== undefined) { const n = clip(b.name, 32).trim(); if (!n) return fail(res, 400, 'name_required'); u.name = n; }
    if (b.bio !== undefined) u.bio = clip(b.bio, 140);
    if (b.user !== undefined && String(b.user).replace(/^@/, '') !== u.user) {
      const nn = clip(b.user, 40).replace(/^@/, '');
      if (!USER_RE.test(nn)) return fail(res, 400, 'username_invalid');
      const ex = byName.get(nn.toLowerCase());
      if ((ex && ex !== u.id) || RESERVED.has(nn.toLowerCase())) return fail(res, 409, 'username_taken');
      byName.delete(u.user.toLowerCase()); u.user = nn; byName.set(nn.toLowerCase(), u.id);
    }
    if (b.photo !== undefined) {
      if (b.photo === '') u.photo = '';
      else if (typeof b.photo === 'string' && b.photo.startsWith('data:image/') && b.photo.length <= 90e3) u.photo = b.photo;
      else return fail(res, 413, 'photo_too_large');
    }
    save();
    const p = pub(u); for (const c of contacts.get(u.id) || []) emit(c, 'profile', p);
    json(res, 200, { me: meOf(u) });
  },
  'GET /api/health': async (req, res) => json(res, 200, { ok: 1, users: Object.keys(db.users).length, online: conns.size, t: now() }),
  'GET /api/events': null // обрабатывается отдельно
};
const PUBLIC_ROUTES = new Set(['POST /api/register', 'POST /api/login', 'GET /api/health']);

function events(req, res, u, q) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', 'Access-Control-Allow-Origin': ORIGIN });
  res.write('retry: 2500\n\n');
  if (q.get('hide') === '1') hidden.add(u.id); else hidden.delete(u.id);
  const set = conns.get(u.id) || conns.set(u.id, new Set()).get(u.id);
  set.add(res);
  u.seen = now();
  presence(u.id);
  emit(u.id, 'hello', { id: u.id });
  const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch (e) {} }, 20e3);
  req.on('close', () => {
    clearInterval(hb); set.delete(res);
    if (!set.size) { conns.delete(u.id); u.seen = now(); save(); presence(u.id); }
  });
}

const server = http.createServer(async (req, res) => {
  let urlObj; try { urlObj = new URL(req.url, 'http://x'); } catch (e) { res.writeHead(400); return res.end(); }
  const p = urlObj.pathname;
  if (!p.startsWith('/api/')) return serveStatic(req, res, decodeURIComponent(p));
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const key = req.method + ' ' + p;
  try {
    if (key === 'GET /api/events') {
      const u = auth(req, urlObj); if (!u) return fail(res, 401, 'auth');
      return events(req, res, u, urlObj.searchParams);
    }
    const h = routes[key];
    if (!h) return fail(res, 404, 'not_found');
    const u = PUBLIC_ROUTES.has(key) ? null : auth(req, urlObj);
    if (!PUBLIC_ROUTES.has(key) && !u) return fail(res, 401, 'auth');
    const b = req.method === 'POST' ? await body(req) : {};
    await h(req, res, u, urlObj.searchParams, b);
  } catch (e) {
    if (e && e.code && e.msg) return fail(res, e.code, e.msg);
    console.error('api error', key, e);
    if (!res.headersSent) fail(res, 500, 'server');
  }
});
server.keepAliveTimeout = 65e3;
server.listen(PORT, () => console.log('Taggram server: http://localhost:' + PORT + '  data: ' + DATA_DIR));

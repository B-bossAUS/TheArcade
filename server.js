// The Arcade — online server. Serves index.html and relays messages between players in rooms.
// The room HOST's browser runs the game; this server only manages rooms and passes messages along.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_ROOMS = 300, MAX_CLIENTS = 1500, MAX_MSG_PER_SEC = 200;
const GAMES = {
  tank:    { name: 'Tank Battle', teams: true,  maxPer: 3 },
  boost:   { name: 'Boost Ball',  teams: true,  maxPer: 3 },
  racer:   { name: 'Neon Racer',  teams: false, max: 6 },
  gravity: { name: 'Gravity Changer', teams: false, max: 4 },
  snake:   { name: 'Snake Battle', teams: false, max: 6 },
  defense: { name: 'Neon Defense', teams: false, max: 4 },
  brawler: { name: 'Arena Brawler', teams: false, max: 8 },
  party:   { name: 'Party Mode', teams: false, max: 8 },
  ctf:     { name: 'Capture the Flag', teams: true, maxPer: 3 },
  zombie:  { name: 'Zombie Waves', teams: false, max: 4 },
  lights:  { name: 'Lights Out', teams: false, max: 8 },
  soccer:  { name: 'Neon Soccer', teams: true, maxPer: 3 },
  paint:   { name: 'Paint Battle', teams: false, max: 6 },
  race:    { name: 'Obstacle Race', teams: false, max: 6 },
  c4:      { name: 'Neon Connect 4', teams: false, max: 2 },
};
const BAD = ['fuck', 'shit', 'bitch', 'cunt', 'dick', 'cock', 'penis', 'vagina', 'porn', 'sex', 'nigg', 'fag', 'rape', 'nazi', 'hitler', 'whore', 'slut', 'ass', 'damn', 'piss', 'boob', 'nude'];


// ───────────── Accounts: username + password, progress saved in MongoDB so it follows you to any device ─────────────
const crypto = require('crypto');
let MongoClient = null; try { ({ MongoClient } = require('mongodb')); } catch (e) {}
const MONGO_URI = process.env.MONGODB_URI || process.env.MONGO_URL || '';
const MAX_DATA = 3 * 1024 * 1024;            // biggest saved-progress blob per account
const USER_RE = /^[A-Za-z0-9_]{3,16}$/;
const NAME_BAD = BAD.filter(b => !['ass', 'sex', 'damn', 'dick', 'cock'].includes(b));
const encKey = k => String(k).replace(/%/g, '%25').replace(/\./g, '%2E').replace(/\$/g, '%24');
const decKey = k => String(k).replace(/%24/g, '$').replace(/%2E/g, '.').replace(/%25/g, '%');
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
const store = (() => {
  const mem = { users: new Map(), sessions: new Map() };
  let users = null, sessions = null, ready = Promise.resolve();
  if (MONGO_URI && MongoClient) {
    const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 10000 });
    ready = client.connect().then(async () => {
      const db = client.db(process.env.MONGODB_DB || 'arcade'); users = db.collection('users'); sessions = db.collection('sessions');
      await sessions.createIndex({ created: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 180 }); console.log('accounts: connected to MongoDB');
    }).catch(e => { console.log('accounts: MongoDB connection FAILED: ' + e.message); users = null; sessions = null; });
  } else console.log('accounts: MONGODB_URI not set, so accounts are kept in memory only (they are lost when the server restarts)');
  const memUser = id => mem.users.get(id) || null;
  return {
    ready: () => ready,
    live: () => !!users || !MONGO_URI,
    async delSessionsFor(user) { if (sessions) await sessions.deleteMany({ user }); else for (const [k, v] of mem.sessions) if (v.user === user) mem.sessions.delete(k); },
    async allUsers() {
      if (users) return await users.aggregate([{ $project: { name: 1, created: 1, updated: 1, saved: { $size: { $objectToArray: { $ifNull: ['$data', {}] } } } } }]).toArray();
      return [...mem.users.values()].map(u => ({ _id: u._id, name: u.name, created: u.created, updated: u.updated, saved: Object.keys(u.data || {}).length }));
    },
    async renameUser(oldId, doc) {
      if (users) { if (await users.findOne({ _id: doc._id })) return false; try { await users.insertOne(doc); } catch (e) { console.log('rename insert failed: ' + (e && e.message)); if (e && e.code === 11000) return { err: 'duplicate on ' + JSON.stringify((e.keyPattern || e.keyValue || e.message || '')).slice(0, 80) }; throw e; } await users.deleteOne({ _id: oldId }); await sessions.updateMany({ user: oldId }, { $set: { user: doc._id } }); return true; }
      if (mem.users.has(doc._id)) return false; mem.users.set(doc._id, doc); mem.users.delete(oldId); for (const v of mem.sessions.values()) if (v.user === oldId) v.user = doc._id; return true;
    },
    async allSummary() {
      if (users) return await users.find({}, { projection: { name: 1, created: 1, updated: 1, 'data.arcade_scores': 1 } }).toArray();
      return [...mem.users.values()].map(u => ({ _id: u._id, name: u.name, created: u.created, updated: u.updated, data: { arcade_scores: (u.data || {}).arcade_scores } }));
    },
    async getUser(id) { return users ? await users.findOne({ _id: id }) : memUser(id); },
    async createUser(doc) { if (users) { try { await users.insertOne(doc); return true; } catch (e) { if (e && e.code === 11000) return false; throw e; } } if (mem.users.has(doc._id)) return false; mem.users.set(doc._id, doc); return true; },
    async patchUser(id, set, unset) {
      if (users) { const u = {}; if (Object.keys(set).length) u.$set = set; if (unset.length) u.$unset = Object.fromEntries(unset.map(k => [k, ''])); if (!u.$set) u.$set = {}; return await users.updateOne({ _id: id }, u); }
      const d = mem.users.get(id); if (!d) return; for (const k in set) { if (k.startsWith('data.')) d.data[k.slice(5)] = set[k]; else d[k] = set[k]; } for (const k of unset) if (k.startsWith('data.')) delete d.data[k.slice(5)];
    },
    async putSession(th, user) { if (sessions) await sessions.insertOne({ _id: th, user, created: new Date() }); else mem.sessions.set(th, { user }); },
    async getSession(th) { return sessions ? await sessions.findOne({ _id: th }) : (mem.sessions.get(th) || null); },
    async delSession(th) { if (sessions) await sessions.deleteOne({ _id: th }); else mem.sessions.delete(th); },
  };
})();
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 32, (e, k) => (e ? no(e) : ok(k))));
const normA = a => String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const cleanQ = q => String(q || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80);
async function qFields(q, a) { const salt = crypto.randomBytes(16), h = await scrypt(normA(a), salt); return { q, qsalt: salt.toString('hex'), qhash: h.toString('hex'), qtries: 0, qlock: 0 }; }
const ADMINS = (process.env.ADMIN_USERS || 'emotionalfly8583,bbossaus,b_bossaus').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
const LOWG = new Set(['REACTION TEST', 'OBSTACLE RACE', 'MINESWEEPER']);
const pj = v => { try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : null; } catch (e) { return null; } };
let lbCache = { t: 0, v: null };
async function leaderboards() {
  if (lbCache.v && Date.now() - lbCache.t < 8000) return lbCache.v;
  const rows = await store.allSummary(), games = {};
  for (const u of rows) {
    const sc = pj(u.data && u.data.arcade_scores); if (!sc) continue;
    for (const g of Object.keys(sc)) {
      const L = Array.isArray(sc[g]) ? sc[g].filter(e => e && Number.isFinite(+e.v)) : []; if (!L.length || g.length > 30) continue;
      const best = L.reduce((b, e) => (LOWG.has(g) ? +e.v < +b.v : +e.v > +b.v) ? e : b);
      (games[g] || (games[g] = [])).push({ name: u.name, v: +best.v, d: String(best.d || '').slice(0, 10) });
    }
  }
  for (const g of Object.keys(games)) { games[g].sort((a, b) => LOWG.has(g) ? a.v - b.v : b.v - a.v); games[g].length = Math.min(games[g].length, 10); }
  lbCache = { t: Date.now(), v: games }; return games;
}
const tries = new Map();   // ip -> [timestamps] (login/register rate limit)
function limited(ip) { const now = Date.now(), a = (tries.get(ip) || []).filter(t => now - t < 60000); a.push(now); tries.set(ip, a); if (tries.size > 5000) tries.clear(); return a.length > 12; }
function readBody(req, max) { return new Promise((ok, no) => { let n = 0; const ch = []; req.on('data', c => { n += c.length; if (n > max) { no(new Error('too big')); req.destroy(); } else ch.push(c); }); req.on('end', () => ok(Buffer.concat(ch).toString('utf8'))); req.on('error', no); }); }
const jsend = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
function decodeData(d) { const o = {}; for (const k in (d || {})) o[decKey(k)] = d[k]; return o; }
function cleanSet(set) { const o = {}; let size = 0; if (set && typeof set === 'object') for (const k in set) { const v = set[k]; if (typeof v !== 'string' || k.length > 120) continue; size += v.length + k.length; if (size > MAX_DATA) break; o[k] = v; } return o; }
async function authed(req) { const m = /^Bearer ([a-f0-9]{48})$/.exec(req.headers.authorization || ''); if (!m) return null; const ss = await store.getSession(sha(m[1])); if (!ss) return null; const u = await store.getUser(ss.user); return u ? { u, th: sha(m[1]) } : null; }
async function api(req, res, url) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  await store.ready();
  if (!store.live()) return jsend(res, 503, { error: 'The account database is not connected right now.' });
  try {
    if (req.method === 'POST' && (url === '/api/reset/question' || url === '/api/reset/confirm')) {
      if (limited(ip)) return jsend(res, 429, { error: 'Too many tries. Wait a minute and try again.' });
      let b; try { b = JSON.parse(await readBody(req, 4096)); } catch (e) { return jsend(res, 400, { error: 'Bad request.' }); }
      const id = String(b.user || '').trim().toLowerCase(); if (!USER_RE.test(id)) return jsend(res, 400, { error: 'Type your username.' });
      const u = await store.getUser(id);
      if (!u) return jsend(res, 404, { error: 'No account with that username.' });
      if (!u.q || !u.qhash) return jsend(res, 400, { error: 'This account has no secret question. Log in on a device that is still signed in and add one in Settings.' });
      if (url === '/api/reset/question') return jsend(res, 200, { q: u.q });
      if (u.qlock && Date.now() < u.qlock) return jsend(res, 429, { error: 'Too many wrong answers. Try again in 15 minutes.' });
      const pw = String(b.pass || ''); if (pw.length < 4 || pw.length > 64) return jsend(res, 400, { error: 'Password must be 4 to 64 characters.' });
      const h = await scrypt(normA(b.a), Buffer.from(u.qsalt, 'hex'));
      if (!crypto.timingSafeEqual(h, Buffer.from(u.qhash, 'hex'))) {
        const t = (u.qtries || 0) + 1; await store.patchUser(u._id, t >= 5 ? { qtries: 0, qlock: Date.now() + 15 * 60000 } : { qtries: t }, []);
        return jsend(res, 400, { error: t >= 5 ? 'Too many wrong answers. Try again in 15 minutes.' : 'That answer is not right. (' + (5 - t) + ' tries left)' });
      }
      const salt = crypto.randomBytes(16), hash = await scrypt(pw, salt);
      await store.patchUser(u._id, { salt: salt.toString('hex'), hash: hash.toString('hex'), qtries: 0, qlock: 0, updated: Date.now() }, []);
      await store.delSessionsFor(u._id);
      const token = crypto.randomBytes(24).toString('hex'); await store.putSession(sha(token), u._id); const f = await store.getUser(u._id);
      return jsend(res, 200, { token, user: f.name, updated: f.updated, data: decodeData(f.data), empty: !Object.keys(f.data || {}).length });
    }
    if (req.method === 'POST' && (url === '/api/register' || url === '/api/login')) {
      if (limited(ip)) return jsend(res, 429, { error: 'Too many tries. Wait a minute and try again.' });
      let b; try { b = JSON.parse(await readBody(req, MAX_DATA + 4096)); } catch (e) { return jsend(res, 400, { error: 'Bad request.' }); }
      const name = String(b.user || '').trim(), pw = String(b.pass || ''), id = name.toLowerCase();
      if (!USER_RE.test(name)) return jsend(res, 400, { error: 'Username must be 3 to 16 letters, numbers or _ .' });
      if (pw.length < 4 || pw.length > 64) return jsend(res, 400, { error: 'Password must be 4 to 64 characters.' });
      if (url === '/api/register') {
        const low = id.replace(/[^a-z]/g, ''); if (NAME_BAD.some(w => low.includes(w))) return jsend(res, 400, { error: 'That username is not allowed. Try another one.' });
        const q = cleanQ(b.q); if (q.length < 3) return jsend(res, 400, { error: 'Pick a secret question.' });
        if (normA(b.a).length < 2 || String(b.a).length > 60) return jsend(res, 400, { error: 'Type an answer to your secret question.' });
        const qf = await qFields(q, b.a);
        const salt = crypto.randomBytes(16), hash = await scrypt(pw, salt), data = {}; const set = cleanSet(b.data); for (const k in set) data[encKey(k)] = set[k];
        const ok = await store.createUser(Object.assign({ _id: id, name, salt: salt.toString('hex'), hash: hash.toString('hex'), data, created: Date.now(), updated: Date.now() }, qf));
        if (!ok) return jsend(res, 409, { error: 'That username is taken. Try another one.' });
        const token = crypto.randomBytes(24).toString('hex'); await store.putSession(sha(token), id); return jsend(res, 200, { token, user: name, updated: (await store.getUser(id)).updated, data: {}, empty: true });
      }
      const u = await store.getUser(id); const hash = u ? await scrypt(pw, Buffer.from(u.salt, 'hex')) : null;
      if (!u || !crypto.timingSafeEqual(hash, Buffer.from(u.hash, 'hex'))) return jsend(res, 401, { error: 'Wrong username or password.' });
      const token = crypto.randomBytes(24).toString('hex'); await store.putSession(sha(token), id);
      return jsend(res, 200, { token, user: u.name, updated: u.updated, data: decodeData(u.data), empty: !Object.keys(u.data || {}).length });
    }
    const a = await authed(req); if (!a) return jsend(res, 401, { error: 'Please log in again.' });
    if (req.method === 'GET' && url === '/api/me') return jsend(res, 200, { user: a.u.name, updated: a.u.updated, hasQ: !!a.u.qhash, admin: ADMINS.includes(a.u._id), data: decodeData(a.u.data) });
    if (req.method === 'GET' && url === '/api/stamp') return jsend(res, 200, { user: a.u.name, updated: a.u.updated });
    if (req.method === 'PUT' && url === '/api/data') {
      let b; try { b = JSON.parse(await readBody(req, MAX_DATA + 4096)); } catch (e) { return jsend(res, 400, { error: 'Bad request.' }); }
      const set = {}, unset = [], clean = cleanSet(b.set); for (const k in clean) set['data.' + encKey(k)] = clean[k];
      if (Array.isArray(b.del)) b.del.slice(0, 500).forEach(k => { if (typeof k === 'string' && k.length < 120) unset.push('data.' + encKey(k)); });
      const updated = Date.now(); set.updated = updated; await store.patchUser(a.u._id, set, unset); return jsend(res, 200, { updated });
    }
    if (req.method === 'GET' && url === '/api/leaderboard') return jsend(res, 200, { games: await leaderboards() });
    if (req.method === 'POST' && url === '/api/profile') {
      let b; try { b = JSON.parse(await readBody(req, 2048)); } catch (e) { return jsend(res, 400, { error: 'Bad request.' }); }
      const id = String(b.user || '').trim().toLowerCase(); if (!USER_RE.test(id)) return jsend(res, 400, { error: 'Type a username (3 to 16 letters, numbers or _).' });
      const u = await store.getUser(id); if (!u) return jsend(res, 404, { error: 'No player with that username.' });
      const d = decodeData(u.data || {}), st = pj(d.arcade_stats) || {}, ach = pj(d.arcade_ach) || {}, sc = pj(d.arcade_scores) || {};
      const secs = st.secs && typeof st.secs === 'object' ? Object.entries(st.secs).filter(e => Number.isFinite(+e[1])).sort((x, y) => y[1] - x[1]).slice(0, 8).map(e => [String(e[0]).slice(0, 30), +e[1]]) : [];
      const scores = {}; for (const g of Object.keys(sc)) { const L = Array.isArray(sc[g]) ? sc[g].filter(e => e && Number.isFinite(+e.v)) : []; if (L.length && g.length <= 30) scores[g] = (LOWG.has(g) ? Math.min : Math.max)(...L.map(e => +e.v)); }
      return jsend(res, 200, { name: u.name, joined: u.created || 0, last: u.updated || 0, total: +st.total || 0, games: st.launch ? Object.keys(st.launch).length : 0, online: +st.online || 0, streak: { n: +(st.streak && st.streak.n) || 0, best: +(st.streak && st.streak.best) || 0 }, secs, ach: Object.keys(ach).slice(0, 60), scores, me: u._id === a.u._id });
    }
    if (req.method === 'GET' && url === '/api/admin/players') {
      if (!ADMINS.includes(a.u._id)) return jsend(res, 403, { error: 'Not allowed.' });
      const all = (await store.allUsers()).map(u => ({ name: u.name, created: u.created || 0, last: u.updated || 0, saved: u.saved || 0 })).sort((x, y) => y.last - x.last);
      return jsend(res, 200, { now: Date.now(), players: all });
    }
    if (req.method === 'POST' && (url === '/api/account/password' || url === '/api/account/username')) {
      if (limited(ip)) return jsend(res, 429, { error: 'Too many tries. Wait a minute and try again.' });
      let b; try { b = JSON.parse(await readBody(req, 4096)); } catch (e) { return jsend(res, 400, { error: 'Bad request.' }); }
      const cur = String(b.pass || ''); const h0 = await scrypt(cur, Buffer.from(a.u.salt, 'hex'));
      if (!crypto.timingSafeEqual(h0, Buffer.from(a.u.hash, 'hex'))) return jsend(res, 401, { error: 'Your current password is not right.' });
      if (url === '/api/account/password') {
        const np = String(b.npass || ''); if (np.length < 4 || np.length > 64) return jsend(res, 400, { error: 'New password must be 4 to 64 characters.' });
        const salt = crypto.randomBytes(16), hash = await scrypt(np, salt);
        await store.patchUser(a.u._id, { salt: salt.toString('hex'), hash: hash.toString('hex') }, []);
        await store.delSessionsFor(a.u._id); await store.putSession(a.th, a.u._id);
        return jsend(res, 200, { ok: true });
      }
      const name = String(b.user || '').trim(), id = name.toLowerCase();
      if (!USER_RE.test(name)) return jsend(res, 400, { error: 'Username must be 3 to 16 letters, numbers or _ .' });
      const low = id.replace(/[^a-z]/g, ''); if (NAME_BAD.some(w => low.includes(w))) return jsend(res, 400, { error: 'That username is not allowed. Try another one.' });
      if (id === a.u._id) { await store.patchUser(a.u._id, { name }, []); return jsend(res, 200, { user: name }); }
      const doc = Object.assign({}, a.u, { _id: id, name, updated: Date.now() });
      const rr = await store.renameUser(a.u._id, doc); if (rr && rr.err) return jsend(res, 500, { error: 'Could not rename: ' + rr.err }); if (!rr) return jsend(res, 409, { error: 'That username is taken. Try another one.' });
      return jsend(res, 200, { user: name, updated: doc.updated });
    }
    if (req.method === 'POST' && url === '/api/question') {
      let b; try { b = JSON.parse(await readBody(req, 4096)); } catch (e) { return jsend(res, 400, { error: 'Bad request.' }); }
      const q = cleanQ(b.q); if (q.length < 3) return jsend(res, 400, { error: 'Pick a secret question.' });
      if (normA(b.a).length < 2 || String(b.a).length > 60) return jsend(res, 400, { error: 'Type an answer.' });
      await store.patchUser(a.u._id, await qFields(q, b.a), []); return jsend(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url === '/api/logout') { await store.delSession(a.th); return jsend(res, 200, { ok: true }); }
    return jsend(res, 404, { error: 'not found' });
  } catch (e) { console.log('api error', e && e.message); return jsend(res, 500, { error: 'Server error. Try again.' }); }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') { res.writeHead(200); res.end('ok'); return; }
  if (url.startsWith('/api/')) { api(req, res, url); return; }
  if (url !== '/' && url !== '/index.html') { res.writeHead(404); res.end('not found'); return; }
  const full = path.join(__dirname, 'index.html');
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 32 * 1024 });
const clients = new Map();   // id -> client
const rooms = new Map();     // code -> room
let nextId = 1;

function cleanName(n) {
  n = String(n || '').replace(/[^A-Za-z0-9 _\-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 12);
  const low = n.toLowerCase().replace(/[^a-z]/g, '');
  if (!n || BAD.some(b => low.includes(b))) n = 'Player' + Math.floor(100 + Math.random() * 900);
  return n;
}

function cleanChat(t) {
  t = String(t || '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!t) return '';
  const low = t.toLowerCase().replace(/[^a-z]/g, '');
  if (BAD.some(b => low.includes(b))) return '';
  if (/https?:|www\.|\.com|\.net|\.gg|@|\d{5,}/i.test(t)) return '';   // no links, handles or phone numbers
  return t;
}
const send = (c, m) => { if (c && c.ws.readyState === 1) c.ws.send(JSON.stringify(m)); };
function newCode() {
  const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (let i = 0; i < 50; i++) { let s = ''; for (let k = 0; k < 4; k++) s += L[Math.floor(Math.random() * L.length)]; if (!rooms.has(s)) return s; }
  return null;
}
function maxPlayers(room) {
  const g = GAMES[room.game], s = room.settings || {};
  if (room.game === 'brawler') return s.mode === 'tourney' ? 8 : 2;
  if (g.teams) return Math.max(1, Math.min(3, +s.size || 1)) * 2;
  return g.max;
}
function roomInfo(room) {
  return { code: room.code, game: room.game, host: room.host, pub: room.pub, started: room.started, settings: room.settings, max: maxPlayers(room), spec: (room.spec || []).length,
    players: room.players.map(id => { const c = clients.get(id); return { id, name: c.name, team: c.team, col: c.col === undefined ? -1 : c.col, ready: id === room.host ? true : !!c.ready }; }) };
}
function broadcastRoom(room) { const info = roomInfo(room); room.players.concat(room.spec || []).forEach(id => send(clients.get(id), { t: 'room', room: info })); }
function balanceTeams(room) {
  if (!GAMES[room.game].teams) { room.players.forEach(id => clients.get(id).team = 0); return; }
  const per = Math.max(1, Math.min(3, +room.settings.size || 1));
  const cnt = [0, 0]; room.players.forEach(id => { const t = clients.get(id).team; if (t === 0 || t === 1) cnt[t]++; });
  room.players.forEach(id => {
    const c = clients.get(id);
    if (c.team !== 0 && c.team !== 1) { c.team = cnt[0] <= cnt[1] ? 0 : 1; cnt[c.team]++; }
  });
  // trim overfull teams by moving extras to the other team if room
  [0, 1].forEach(t => {
    const mine = room.players.filter(id => clients.get(id).team === t);
    while (mine.length > per) { const id = mine.pop(); if (cnt[1 - t] < per) { clients.get(id).team = 1 - t; cnt[1 - t]++; cnt[t]--; } else break; }
  });
}
function leaveRoom(c, reason) {
  const room = c.room && rooms.get(c.room);
  c.room = null; c.team = 0; c.ready = false;
  if (!room) return;
  if (c.spec) { c.spec = false; room.spec = (room.spec || []).filter(id => id !== c.id); broadcastRoom(room); return; }
  room.players = room.players.filter(id => id !== c.id);
  if (room.t && room.host !== c.id && room.t.cur && (room.t.cur.a === c.id || room.t.cur.b === c.id)) tResolve(room, room.t.cur.a === c.id ? room.t.cur.b : room.t.cur.a);
  if (room.host === c.id) {
    if (room.t) clearTimeout(room.t.timer);
    room.players.concat(room.spec || []).forEach(id => { const o = clients.get(id); o.room = null; o.spec = false; send(o, { t: 'closed', msg: 'The host left the room.' }); });
    rooms.delete(room.code);
  } else {
    if (!room.players.length) rooms.delete(room.code); else { room.players.forEach(id => send(clients.get(id), { t: 'left', id: c.id })); broadcastRoom(room); }
  }
}
// ── Tournament (Arena Brawler): single elimination for 3-8 players ──
function toLobby(room) {
  if (room.t) { clearTimeout(room.t.timer); room.t = null; }
  (room.spec || []).forEach(id => { const o = clients.get(id); if (o) { o.room = null; o.spec = false; send(o, { t: 'closed', msg: 'The match ended.' }); } }); room.spec = [];
  room.started = false; room.players.forEach(id => { clients.get(id).ready = false; }); broadcastRoom(room); room.players.forEach(id => send(clients.get(id), { t: 'lobby' }));
}
const tAll = (room, msg) => room.players.concat(room.spec || []).forEach(id => { const o = clients.get(id); if (o) send(o, msg); });
function tBrief(room) { const T = room.t; room.players.forEach(id => { const o = clients.get(id); if (o) T.names[id] = o.name; }); return { rounds: T.rounds.map(R => R.map(m => ({ a: m.a, b: m.b, w: m.w }))), names: T.names }; }
function tStart(room) {
  const ids = room.players.slice().sort(() => Math.random() - 0.5); let size = 4; while (size < ids.length) size *= 2;
  const m0 = size / 2, byes = size - ids.length, R0 = []; let k = 0;
  for (let i = 0; i < m0; i++) { if (i < byes) R0.push({ a: ids[k++], b: 0, w: 0 }); else { R0.push({ a: ids[k++], b: ids[k++], w: 0 }); } }
  const rounds = [R0]; let n = m0; while (n > 1) { n /= 2; rounds.push(Array.from({ length: n }, () => ({ a: 0, b: 0, w: 0 }))); }
  room.t = { rounds, r: 0, i: 0, cur: null, names: {}, timer: null }; tAdvance(room);
}
const tValid = (room, id) => id > 0 && room.players.includes(id);
function tPlace(T, mt) { if (T.r < T.rounds.length - 1) { const nm = T.rounds[T.r + 1][Math.floor(T.i / 2)], w = mt.w > 0 ? mt.w : 0; if (T.i % 2 === 0) nm.a = w; else nm.b = w; } }
function tNextMatch(room) {
  const T = room.t;
  for (;;) {
    const R = T.rounds[T.r]; const mt = R && R[T.i];
    if (!mt) { if (T.r >= T.rounds.length - 1) return null; T.r++; T.i = 0; continue; }
    const pa = tValid(room, mt.a), pb = tValid(room, mt.b);
    if (!pa && !pb) { mt.w = -1; tPlace(T, mt); T.i++; continue; }
    if (!pa || !pb) { mt.w = pa ? mt.a : mt.b; tPlace(T, mt); T.i++; continue; }
    return mt;
  }
}
function tAdvance(room) {
  const T = room.t; clearTimeout(T.timer); const mt = tNextMatch(room);
  if (!mt) { const ch = T.rounds[T.rounds.length - 1][0].w; tAll(room, { t: 'bracket', br: tBrief(room), champ: ch > 0 ? ch : 0 }); T.timer = setTimeout(() => { if (rooms.get(room.code) === room && room.t === T) toLobby(room); }, 10000); return; }
  tAll(room, { t: 'bracket', br: tBrief(room), next: [mt.a, mt.b], secs: 6 });
  T.timer = setTimeout(() => tGo(room, T), 6000);
}
function tGo(room, T) {
  if (rooms.get(room.code) !== room || room.t !== T) return;
  const mt = tNextMatch(room); if (!mt) { tAdvance(room); return; }
  T.cur = mt; const seed = Math.floor(Math.random() * 1e9), br = tBrief(room);
  room.players.forEach(id => send(clients.get(id), { t: 'start', room: roomInfo(room), seed, match: [mt.a, mt.b], br }));
  (room.spec || []).forEach(id => send(clients.get(id), { t: 'start', room: roomInfo(room), seed, spec: true, match: [mt.a, mt.b], br }));
}
function tResolve(room, w) { const T = room.t; if (!T || !T.cur) return; const mt = T.cur; T.cur = null; mt.w = w; tPlace(T, mt); T.i++; tAdvance(room); }

function publicList(game) {
  const out = [];
  rooms.forEach(r => { if (r.pub && (!game || r.game === game) && (r.started || r.players.length < maxPlayers(r))) { const h = clients.get(r.host); out.push({ code: r.code, game: r.game, host: h ? h.name : '?', n: r.players.length, max: maxPlayers(r), settings: r.settings, started: r.started }); } });
  return out.slice(0, 30);
}

wss.on('connection', (ws) => {
  if (clients.size >= MAX_CLIENTS) { ws.close(); return; }
  const c = { id: nextId++, ws, name: 'Player' + Math.floor(100 + Math.random() * 900), room: null, team: 0, alive: true, msgs: 0, tick: Date.now() };
  clients.set(c.id, c);
  send(c, { t: 'welcome', id: c.id, name: c.name });
  ws.on('pong', () => { c.alive = true; });
  ws.on('message', (raw) => {
    const now = Date.now(); if (now - c.tick > 1000) { c.tick = now; c.msgs = 0; } if (++c.msgs > MAX_MSG_PER_SEC) return;
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    const room = c.room ? rooms.get(c.room) : null;
    switch (m.t) {
      case 'hello': c.name = cleanName(m.name); c.col = (Number.isInteger(m.col) && m.col >= 0 && m.col < 11) ? m.col : -1; send(c, { t: 'welcome', id: c.id, name: c.name }); if (room) broadcastRoom(room); break;
      case 'list': send(c, { t: 'rooms', list: publicList(m.game) }); break;
      case 'create': {
        if (room) leaveRoom(c);
        if (!GAMES[m.game]) return;
        if (rooms.size >= MAX_ROOMS) { send(c, { t: 'err', msg: 'Server is full, try again soon.' }); return; }
        const code = newCode(); if (!code) return;
        const r = { code, game: m.game, host: c.id, pub: !!m.pub, started: false, players: [c.id], settings: sanitizeSettings(m.game, m.settings) };
        rooms.set(code, r); c.room = code; c.team = 0; balanceTeams(r); broadcastRoom(r); break;
      }
      case 'join': {
        const code = String(m.code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
        const r = rooms.get(code);
        if (!r) { send(c, { t: 'err', msg: 'No room with code ' + code + '.' }); return; }
        if (room) leaveRoom(c);
        if (r.started) {
          if (r.t && !r.t.cur) { send(c, { t: 'err', msg: 'Tournament between matches. Try again in a few seconds.' }); return; }
          r.spec = r.spec || []; if (r.spec.length >= 10) { send(c, { t: 'err', msg: 'Too many people watching.' }); return; }
          r.spec.push(c.id); c.room = code; c.spec = true; c.team = 0;
          send(c, { t: 'start', room: roomInfo(r), seed: 0, spec: true, match: r.t && r.t.cur ? [r.t.cur.a, r.t.cur.b] : undefined }); broadcastRoom(r); send(clients.get(r.host), { t: 'spec' }); return;
        }
        if (r.players.length >= maxPlayers(r)) { send(c, { t: 'err', msg: 'That room is full.' }); return; }
        r.players.push(c.id); c.room = code; c.team = -1; balanceTeams(r); broadcastRoom(r); break;
      }
      case 'leave': leaveRoom(c); send(c, { t: 'left', id: c.id, self: true }); break;
      case 'team': {
        if (!room || c.spec || room.started || !GAMES[room.game].teams) return;
        const t = m.team === 1 ? 1 : 0, per = Math.max(1, Math.min(3, +room.settings.size || 1));
        if (room.players.filter(id => clients.get(id).team === t && id !== c.id).length >= per) return;
        c.team = t; broadcastRoom(room); break;
      }
      case 'settings': {
        if (!room || room.host !== c.id || room.started) return;
        room.settings = sanitizeSettings(room.game, m.settings);
        if (room.players.length > maxPlayers(room)) { // kick extras from the end
          while (room.players.length > maxPlayers(room)) { const id = room.players[room.players.length - 1]; const o = clients.get(id); room.players.pop(); o.room = null; send(o, { t: 'kicked', msg: 'The room got smaller.' }); }
        }
        room.players.forEach(id => { if (GAMES[room.game].teams) clients.get(id).team = -1; }); balanceTeams(room); broadcastRoom(room); break;
      }
      case 'chat': {
        if (!room) return; const now2 = Date.now(); if (now2 - (c.lastChat || 0) < 900) return; c.lastChat = now2;
        const text = cleanChat(m.text); if (!text) return;
        room.players.concat(room.spec || []).forEach(id => send(clients.get(id), { t: 'chat', id: c.id, name: c.name, text })); break;
      }
      case 'emo': {
        if (!room || c.spec) return; const now3 = Date.now(); if (now3 - (c.lastEmo || 0) < 1200) return; c.lastEmo = now3;
        const e = Math.max(0, Math.min(3, m.e | 0));
        room.players.concat(room.spec || []).forEach(id => send(clients.get(id), { t: 'emo', id: c.id, name: c.name, e })); break;
      }
      case 'where': {
        const want = (Array.isArray(m.names) ? m.names : []).slice(0, 20).map(n => String(n || '').toLowerCase().slice(0, 12)); const out = [];
        for (const n of want) {
          let found = null; for (const o of clients.values()) if (o.name && o.name.toLowerCase() === n && o !== c) { found = o; break; }
          if (!found) { out.push({ name: n, on: false }); continue; }
          const fr = found.room ? rooms.get(found.room) : null;
          out.push({ name: found.name, on: true, game: fr ? fr.game : null, pub: fr ? !!fr.pub : false, code: fr && fr.pub ? fr.code : null, started: fr ? !!fr.started : false });
        }
        send(c, { t: 'where', r: out }); break;
      }
      case 'ready': if (room && !c.spec) { c.ready = !!m.v; broadcastRoom(room); } break;
      case 'pub': if (room && room.host === c.id) { room.pub = !!m.pub; broadcastRoom(room); } break;
      case 'kick': {
        if (!room || room.host !== c.id) return;
        const o = clients.get(+m.id); if (!o || o.id === c.id || o.room !== room.code) return;
        room.players = room.players.filter(id => id !== o.id); o.room = null; send(o, { t: 'kicked', msg: 'The host removed you from the room.' }); broadcastRoom(room); break;
      }
      case 'start': {
        if (!room || room.host !== c.id || room.started) return;
        const g = GAMES[room.game];
        if (room.players.length < 2) { send(c, { t: 'err', msg: 'You need at least 2 players.' }); return; }
        if (g.teams) { const a = room.players.filter(id => clients.get(id).team === 0).length, b = room.players.length - a; if (!a || !b) { send(c, { t: 'err', msg: 'Each team needs at least 1 player.' }); return; } }
        const waiting = room.players.filter(id => id !== room.host && !clients.get(id).ready);
        if (waiting.length) { send(c, { t: 'err', msg: 'Waiting for ' + clients.get(waiting[0]).name + (waiting.length > 1 ? ' and ' + (waiting.length - 1) + ' more' : '') + ' to press READY.' }); return; }
        if (room.game === 'brawler') {
          if (room.settings.mode === 'tourney' && room.players.length < 3) { send(c, { t: 'err', msg: 'A tournament needs 3 or more players (use Duel for 2).' }); return; }
          if (room.settings.mode !== 'tourney' && room.players.length !== 2) { send(c, { t: 'err', msg: 'A duel needs exactly 2 players. Switch to Tournament for more.' }); return; }
        }
        room.players.forEach(id => { clients.get(id).ready = false; });
        room.started = true; broadcastRoom(room);
        if (room.game === 'brawler' && room.settings.mode === 'tourney') { tStart(room); break; }
        room.players.forEach(id => send(clients.get(id), { t: 'start', room: roomInfo(room), seed: Math.floor(Math.random() * 1e9) }));
        break;
      }
      case 'lobby': if (room && room.host === c.id) toLobby(room); break;
      case 'tres': if (room && room.host === c.id && room.t && room.t.cur) { const w = +m.w; if (w === room.t.cur.a || w === room.t.cur.b) tResolve(room, w); } break;
      case 'again': if (room && room.host === c.id && room.started && !room.t) {
        room.players.forEach(id => { clients.get(id).ready = false; }); broadcastRoom(room);
        const seed = Math.floor(Math.random() * 1e9); room.players.forEach(id => send(clients.get(id), { t: 'start', room: roomInfo(room), seed })); (room.spec || []).forEach(id => send(clients.get(id), { t: 'start', room: roomInfo(room), seed, spec: true })); } break;
      case 'in': { if (!room || !room.started || c.spec) return; const h = clients.get(room.host); if (h && h.id !== c.id) send(h, { t: 'in', from: c.id, d: m.d }); break; }
      case 'st': { if (!room || room.host !== c.id) return; room.players.concat(room.spec || []).forEach(id => { if (id !== c.id) send(clients.get(id), { t: 'st', d: m.d }); }); break; }
      case 'ev': { if (!room || room.host !== c.id) return; room.players.concat(room.spec || []).forEach(id => { if (id !== c.id) send(clients.get(id), { t: 'ev', d: m.d }); }); break; }
    }
  });
  ws.on('close', () => { leaveRoom(c); clients.delete(c.id); });
  ws.on('error', () => {});
});

function sanitizeSettings(game, s) {
  s = s || {}; const o = {};
  if (game === 'tank') { o.size = Math.max(1, Math.min(3, +s.size || 1)); o.rounds = [3, 5, 7].includes(+s.rounds) ? +s.rounds : 5; o.map = [0, 1, 2, 3, 4].includes(+s.map) ? +s.map : 4; }
  else if (game === 'boost') { o.size = Math.max(1, Math.min(3, +s.size || 1)); o.goals = [5, 10].includes(+s.goals) ? +s.goals : 5; o.mins = [1, 2, 3].includes(+s.mins) ? +s.mins : 2; }
  else if (game === 'racer') { o.track = Math.max(0, Math.min(5, +s.track || 0)); o.laps = [2, 3, 4].includes(+s.laps) ? +s.laps : 3; }
  else if (game === 'snake') { o.speed = Math.max(1, Math.min(3, +s.speed || 2)); o.walls = s.walls === 'wrap' ? 'wrap' : 'solid'; }
  else if (game === 'brawler') { o.mode = s.mode === 'tourney' ? 'tourney' : 'duel'; }
  else if (game === 'defense') { o.diff = [0, 1, 2].includes(+s.diff) ? +s.diff : 1; }
  else if (game === 'party') { const K = ['react', 'mash', 'dodge', 'snake', 'gravity', 'racer']; let l = Array.isArray(s.list) ? s.list.filter((x, i, a) => K.includes(x) && a.indexOf(x) === i) : []; if (!l.length) l = ['react', 'mash', 'dodge', 'snake']; o.list = l; }
  else if (game === 'ctf') { o.size = Math.max(1, Math.min(3, +s.size || 1)); o.caps = [3, 5].includes(+s.caps) ? +s.caps : 3; }
  else if (game === 'soccer') { o.size = Math.max(1, Math.min(3, +s.size || 1)); o.time = [90, 120, 180].includes(+s.time) ? +s.time : 120; }
  else if (game === 'paint') { o.time = [45, 60, 90].includes(+s.time) ? +s.time : 60; }
  else if (game === 'zombie') { o.diff = [0, 1, 2].includes(+s.diff) ? +s.diff : 1; }
  else if (game === 'lights') { o.rounds = [3, 5, 8].includes(+s.rounds) ? +s.rounds : 3; o.time = [45, 60, 90].includes(+s.time) ? +s.time : 60; }
  else if (game === 'gravity') { o.mode = ['versus', 'race', 'coop'].includes(s.mode) ? s.mode : 'versus'; }
  return o;
}

setInterval(() => { wss.clients.forEach(ws => { const c = [...clients.values()].find(x => x.ws === ws); if (c && !c.alive) { ws.terminate(); return; } if (c) c.alive = false; try { ws.ping(); } catch (e) {} }); }, 25000);
server.listen(PORT, () => console.log('Arcade online server on port ' + PORT));

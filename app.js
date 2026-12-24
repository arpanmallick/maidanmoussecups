'use strict';
/**
 * Cocomococart — BACKEND + SITE (single deploy).
 * - Serves index.html at "/" (the page finds this server's /api by itself — owner pastes nothing)
 * - Serves the JSON API at "/api"
 * Run:   node app.js          (Node 18+)
 * Env:   OWNER_PIN (first-time PIN, default 1234; owner can change it from the page), PORT, DATA_FILE
 */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT       = process.env.PORT || 3000;
const OWNER_PIN  = process.env.OWNER_PIN || '';                 // first-time PIN only; after the owner changes it in the page, the new one is stored in the data file
const DATA_FILE  = process.env.DATA_FILE || path.join(__dirname, 'data', 'data.json');
const INDEX_FILE = path.join(__dirname, 'index.html');              // served at "/"

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
if (OWNER_PIN.length < 6 || OWNER_PIN === '123456') { console.error('Set OWNER_PIN (at least 6 characters, not 123456).'); process.exit(1); }
const OWNER_HASH = sha(OWNER_PIN);
const newCode = prefix => prefix + '-' + crypto.randomBytes(4).toString('hex').toUpperCase();
const shotOk = v => typeof v === 'string' && v.length <= 400000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+\/=]+$/.test(v) ? v : '';
const trimShots = list => list.slice(0, -20).forEach(x => { x.shot = ''; });   // keep storage small

/* first run: the server loads the menu from index.html itself, so visitors can never set it */
function seedFromIndex() {
  if (db.cfg) return;
  const m = fs.readFileSync(INDEX_FILE, 'utf8').match(/<script type="application\/json" id="site-config">([\s\S]*?)<\/script>/);
  const c = JSON.parse(m[1]); delete c.pinHash; c.items.forEach(i => i.cap = i.stock); c.updatedAt = Date.now();
  db.cfg = c; save();
}

/* limit public forms: 10 submissions per visitor and 200 in total every 10 minutes */
const hits = new Map();
function limited(key, max) {
  const now = Date.now(), list = (hits.get(key) || []).filter(t => now - t < 600000);
  if (list.length >= max) return true;
  list.push(now); hits.set(key, list); return false;
}
fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });

let db = { cfg: null, orders: [], alerts: [], preorders: [], ownerHash: null };

/* ---- STORAGE ----
   Free hosts (Render free plan) ERASE local files whenever the server sleeps/restarts, which wipes photos and orders.
   So if UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN are set (free account at upstash.com), everything is kept there instead.
   Without them it falls back to the local data file (needs a Persistent Disk to survive restarts). */
const REDIS_URL = String(process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, ''), REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const REMOTE = !!(REDIS_URL && REDIS_TOKEN);
async function redis(cmd) {
  const r = await fetch(REDIS_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + REDIS_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json(); if (j.error) throw new Error(j.error); return j.result;
}
const written = new Map();                       // key -> last value stored (so unchanged photos are not re-sent)
let flushing = false, again = false;
async function flush() {
  if (flushing) { again = true; return; }
  flushing = true;
  try {
    do {
      again = false;
      const kv = {};
      if (db.cfg) {
        const c = JSON.parse(JSON.stringify(db.cfg));
        c.items.forEach(i => { if (i.img) kv['mc:img:' + i.id] = i.img; delete i.img; });   // photos get their own keys (keeps each request small)
        if (c.upiQr) { kv['mc:qr'] = c.upiQr; delete c.upiQr; }                              // owner's UPI QR code, same trick
        kv['mc:cfg'] = JSON.stringify(c);
      }
      kv['mc:orders'] = JSON.stringify(db.orders); kv['mc:alerts'] = JSON.stringify(db.alerts); kv['mc:preorders'] = JSON.stringify(db.preorders); kv['mc:owner'] = db.ownerHash || '';
      for (const k of Object.keys(kv)) if (written.get(k) !== kv[k]) { await redis(['SET', k, kv[k]]); written.set(k, kv[k]); }
      if (db.cfg) for (const i of db.cfg.items) if (!i.img && written.get('mc:img:' + i.id)) { await redis(['DEL', 'mc:img:' + i.id]); written.delete('mc:img:' + i.id); }   // photo removed
      if (db.cfg && !db.cfg.upiQr && written.get('mc:qr')) { await redis(['DEL', 'mc:qr']); written.delete('mc:qr'); }   // QR removed
    } while (again);
  } catch (e) { console.error('Storage error:', e.message); setTimeout(() => save(), 5000); }
  flushing = false;
}
let flushT = null;
function save() {
  if (REMOTE) { clearTimeout(flushT); flushT = setTimeout(flush, 300); return; }
  const t = DATA_FILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(db)); fs.renameSync(t, DATA_FILE);
}
async function boot() {
  if (!REMOTE) { try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) { /* first run */ } return; }
  const get = async k => { const v = await redis(['GET', k]); if (v != null) written.set(k, v); return v; };
  const c = await get('mc:cfg');
  if (c) { db.cfg = JSON.parse(c); for (const i of db.cfg.items) { const im = await get('mc:img:' + i.id); if (im) i.img = im; } const qr = await get('mc:qr'); if (qr) db.cfg.upiQr = qr; }
  const o = await get('mc:orders'), a = await get('mc:alerts'), pr = await get('mc:preorders'), h = await get('mc:owner');
  if (o) db.orders = JSON.parse(o); if (a) db.alerts = JSON.parse(a); if (pr) db.preorders = JSON.parse(pr); if (h) db.ownerHash = h;
  console.log('Loaded from Upstash:', db.cfg ? db.cfg.items.length + ' items' : 'empty');
}
process.on('SIGTERM', async () => { if (REMOTE) { clearTimeout(flushT); await flush(); } process.exit(0); });

const pub = c => { const o = JSON.parse(JSON.stringify(c)); delete o.pinHash; return o; };
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

/* ---- owner PIN check ---- */
const fails = new Map();
function authOk(a, ip) {
  const now = Date.now(), list = (fails.get(ip) || []).filter(t => now - t < 600000);
  if (list.length >= 10 || (fails.get('*') || []).filter(t => now - t < 600000).length >= 100) { fails.set(ip, list); return null; }
  if (typeof a === 'string' && /^[0-9a-f]{64}$/.test(a) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(db.ownerHash || OWNER_HASH))) return true;
  list.push(now); fails.set(ip, list);
  fails.set('*', [...(fails.get('*') || []).filter(t => now - t < 600000), now]); return false;
}

/* ---- all actions (synchronous → atomic) ---- */
function act(name, b, ip) {
  const cfg = db.cfg;
  if (!cfg) return { ok: false, error: 'Shop is still being set up. Try again in a moment.' };

  if (['order', 'alert', 'preorder'].includes(name) && (limited(ip, 10) || limited('*', 200)))
    return { ok: false, error: 'Too many requests. Please try again in a few minutes.' };

  if (name === 'order') {
    const o = b.order || {}, it = cfg.items.find(i => i.id === o.itemId), qty = parseInt(o.qty, 10);
    if (!it || !(qty > 0) || qty > 50) return { ok: false, error: 'Invalid order.', cfg: pub(cfg) };
    if (it.avail === 'out' || it.avail === 'hidden' || it.stock <= 0) return { ok: false, error: 'Sorry, sold out.', cfg: pub(cfg) };
    if (qty > it.stock) return { ok: false, error: 'Only ' + it.stock + ' left.', cfg: pub(cfg) };
    if (it.max && qty > it.max) return { ok: false, error: 'Maximum ' + it.max + ' per order.', cfg: pub(cfg) };
    const shot = shotOk(o.shot);
    if (!shot) return { ok: false, error: 'Please upload your payment screenshot.' };
    if (!str(o.name, 80).trim() || str(o.phone, 20).replace(/\D/g, '').length < 10) return { ok: false, error: 'Please enter your name and phone number.' };
    const code = newCode('MC');
    it.stock -= qty; cfg.updatedAt = Date.now();
    db.orders.push({ t: Date.now(), code, shot, amount: cfg.tokenAmount || 0, status: 'pending', name: str(o.name, 80), phone: str(o.phone, 20), itemName: it.name, qty, total: qty * it.price, slot: str(o.slot, 40), note: str(o.note, 300) });
    if (db.orders.length > 2000) db.orders.shift();
    trimShots(db.orders); save(); return { ok: true, code, cfg: pub(cfg) };
  }
  if (name === 'alert') {
    db.alerts.push({ t: Date.now(), name: str(b.name, 80), phone: str(b.phone, 20) });
    if (db.alerts.length > 1000) db.alerts.shift();
    save(); return { ok: true };
  }
  if (name === 'preorder') {                                          // custom cake booking + token-payment screenshot
    const p = b.preorder || {}, code = newCode('CB');
    if (!shotOk(p.shot)) return { ok: false, error: 'Please upload your payment screenshot.' };
    const name2 = str(p.name, 80).trim(), phone = str(p.phone, 20).trim();
    if (!name2 || phone.length < 8) return { ok: false, error: 'Please enter your name and phone number.' };
    db.preorders.push({
      t: Date.now(), code, name: name2, phone,
      cake: str(p.cake, 200), size: str(p.size, 60), message: str(p.message, 120),
      needBy: str(p.needBy, 40), note: str(p.note, 300),
      amount: Math.max(0, +p.amount || 0),
      shot: shotOk(p.shot),   // payment screenshot, already resized client-side
      status: 'pending'
    });
    if (db.preorders.length > 300) db.preorders.shift();                // keep storage bounded; owner can delete older ones
    trimShots(db.preorders); save(); return { ok: true, code };
  }

  /* ---- owner only ---- */
  const a = authOk(b.auth, ip);
  if (a === null) return { ok: false, error: 'Too many wrong tries. Wait 10 minutes.', slow: true };
  if (!a) return { ok: false, error: 'Wrong PIN', slow: true };
  if (name === 'login') return { ok: true };
  if (name === 'setPin') {                                            // owner changes PIN from the page; stored on the server
    if (typeof b.newAuth !== 'string' || !/^[0-9a-f]{64}$/.test(b.newAuth)) return { ok: false, error: 'Bad PIN' };
    db.ownerHash = b.newAuth; save(); return { ok: true };
  }

  if (name === 'adjust') {
    const it = cfg.items.find(i => i.id === b.itemId);
    if (it) { it.stock = Math.max(0, it.stock + (+b.delta || 0)); it.cap = Math.max(it.cap || 0, it.stock); }
    cfg.updatedAt = Date.now(); save(); return { ok: true, cfg: pub(cfg) };
  }
  if (name === 'saveConfig') {
    const old = {}; cfg.items.forEach(i => old[i.id] = i);
    const nc = b.cfg, set = b.stockSet || {};
    if (!nc || !Array.isArray(nc.items)) return { ok: false, error: 'Bad data' };
    delete nc.pinHash;
    nc.items.forEach(it => {
      const o = old[it.id];
      if (set[it.id] !== undefined) { it.stock = Math.max(0, +set[it.id] || 0); it.cap = it.stock; }
      else if (o) { it.stock = o.stock; it.cap = o.cap || o.stock; }
      else it.cap = it.stock;
    });
    nc.updatedAt = Date.now(); db.cfg = nc; save(); return { ok: true, cfg: pub(nc) };
  }
  if (name === 'orders') {
    const fmt = t => new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    return {
      ok: true,
      orders: db.orders.slice(-500).reverse().map(o => Object.assign({}, o, { at: fmt(o.t) })),
      alerts: db.alerts.slice(-200).reverse(),
      preorders: db.preorders.slice().reverse().map(p => Object.assign({}, p, { at: fmt(p.t) }))
    };
  }
  if (name === 'confirmPreorder') {
    const r = db.preorders.find(p => p.code === str(b.code, 20)); if (!r) return { ok: false, error: 'Not found' };
    r.status = 'confirmed'; save(); return { ok: true };
  }
  if (name === 'delPreorder') {
    db.preorders = db.preorders.filter(p => p.code !== str(b.code, 20));
    save(); return { ok: true };
  }
  return { ok: false, error: 'Unknown action' };
}

/* ---- Server & Auto-Injection ---- */
const H = { 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const send = (res, code, body, type) => { res.writeHead(code, Object.assign({ 'Content-Type': type || 'application/json; charset=utf-8' }, H)); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };

function serveIndex(req, res) {
  try {
    let html = fs.readFileSync(INDEX_FILE, 'utf8');
    const proto = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
    const host  = req.headers['x-forwarded-host'] || req.headers.host || ('localhost:' + PORT);
    const origin = proto + '://' + host;
    // Inject the backend URL into the HTML automatically (the page can also find /api by itself)
    html = html.replace(/"cloudUrl"\s*:\s*"[^"]*"/, `"cloudUrl": ${JSON.stringify(origin + '/api')}`);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
    res.end(html);
  } catch (e) {
    send(res, 200, 'Cocomococart backend is running ✅ (put index.html next to app.js)', 'text/plain; charset=utf-8');
  }
}

const server = http.createServer((req, res) => {
  let u; try { u = new URL(req.url, 'http://x'); } catch (e) { return send(res, 400, 'Bad request', 'text/plain'); }
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
  if (req.method === 'OPTIONS') return send(res, 204, '', 'text/plain');
  if (u.pathname === '/healthz')    return send(res, 200, 'ok', 'text/plain');
  if (u.pathname === '/favicon.ico'){ res.writeHead(204); return res.end(); }

  // 👇 NEW: Serve the bears.png file for the welcome animation
  if (u.pathname === '/bears.png') {
    try {
      const img = fs.readFileSync(path.join(__dirname, 'bears.png'));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
      return res.end(img);
    } catch (e) {
      return send(res, 404, 'Image not found', 'text/plain');
    }
  }

  const isApi  = u.pathname === '/api';
  const isRoot = u.pathname === '/' || u.pathname === '/index.html';
  if (!isApi && !isRoot) return send(res, 404, 'Not found', 'text/plain');

  if (req.method === 'GET') {
    const action = u.searchParams.get('action');
    if (!action) {
      if (isRoot) return serveIndex(req, res);
      return send(res, 200, 'Cocomococart backend is running ✅', 'text/plain; charset=utf-8');
    }
    if (!db.cfg) return send(res, 200, { empty: true });
    return send(res, 200, action === 'ver' ? { v: db.cfg.updatedAt || 0 } : { cfg: pub(db.cfg), v: db.cfg.updatedAt || 0 });
  }
  if (req.method !== 'POST') return send(res, 405, 'Method not allowed', 'text/plain');
  let body = '', big = false;
  req.on('data', d => { body += d; if (body.length > 12e6) { big = true; req.destroy(); } });
  req.on('end', () => {
    if (big) return;
    let out; try { const b = JSON.parse(body); out = act(b.action, b, ip); } catch (e) { out = { ok: false, error: 'Server error' }; }
    if (out.slow) { delete out.slow; setTimeout(() => send(res, 200, out), 800); } else send(res, 200, out);
  });
});
boot().then(() => { seedFromIndex(); }).then(() => server.listen(PORT, () => console.log('Cocomococart backend running on port ' + PORT + (REMOTE ? ' (Upstash storage)' : ' (local file storage)'))))
  .catch(e => { console.error('Could not load saved data:', e.message); process.exit(1); });
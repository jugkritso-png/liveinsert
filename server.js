// LiveInsert server — runs on its own (`node server.js`) or inside the desktop app.
// No dependencies. Data is kept in plain JSON files so it works with any Node.js 18+ and inside Electron.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const LAYERS = ['full', 'lower', 'corner', 'logo'];
const MAX_UPLOAD = 40 * 1024 * 1024;
const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
}

// ---------- image inspection (size + transparency, no libraries) ----------
function inspectImage(buf) {
  if (buf.length > 26 && buf.readUInt32BE(0) === 0x89504e47) { // PNG
    const ct = buf[25];
    const trns = buf.indexOf('tRNS'), idat = buf.indexOf('IDAT');
    return { mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), alpha: ct === 4 || ct === 6 || (trns !== -1 && (idat === -1 || trns < idat)) };
  }
  if (buf.slice(0, 3).toString() === 'GIF') return { mime: 'image/gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), alpha: true };
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') {
    const chunk = buf.slice(12, 16).toString();
    if (chunk === 'VP8X') return { mime: 'image/webp', width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3), alpha: !!(buf[20] & 0x10) };
    if (chunk === 'VP8L') { const b = buf.readUInt32LE(21); return { mime: 'image/webp', width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1, alpha: !!((b >> 28) & 1) }; }
    if (chunk === 'VP8 ') return { mime: 'image/webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff, alpha: false };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) { // JPEG
    let i = 2;
    while (i < buf.length - 9) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { mime: 'image/jpeg', width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5), alpha: false };
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return { mime: 'image/jpeg', width: 0, height: 0, alpha: false };
  }
  return null;
}

// ---------- small JSON store ----------
function jsonFile(file, fallback) {
  let value = fallback;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  let timer = null;
  const flush = () => { timer = null; const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(value)); fs.renameSync(tmp, file); };
  return {
    get: () => value,
    set: (v) => { value = v; if (!timer) timer = setTimeout(flush, 50); },
    flush: () => { if (timer) { clearTimeout(timer); flush(); } },
  };
}

function createServer({ dataDir, publicDir = path.join(__dirname, 'public'), pin = '' } = {}) {
  const MEDIA = path.join(dataDir, 'media');
  fs.mkdirSync(MEDIA, { recursive: true });
  const mediaStore = jsonFile(path.join(dataDir, 'media.json'), []);
  const stateStore = jsonFile(path.join(dataDir, 'state.json'), null);
  const LOG_FILE = path.join(dataDir, 'air-log.ndjson');
  const now = () => new Date().toISOString();
  const logAir = (e, layer, action) => fs.appendFile(LOG_FILE, JSON.stringify({ at: now(), mediaId: e.itemId, name: e.name, layer, action }) + '\n', () => {});

  const allMedia = () => mediaStore.get();
  const getMedia = (id) => allMedia().find((m) => m.id === id);
  const saveMedia = (list) => mediaStore.set(list);

  // ---------- on-air state ----------
  const saved = stateStore.get();
  const state = { seq: saved?.seq || 0, layers: { full: null, lower: null, corner: null, logo: null, ...(saved?.layers || {}) } };
  const hideTimers = {};
  const clients = new Set();

  function scheduleHide(layer, entry) {
    clearTimeout(hideTimers[layer]);
    if (!entry || !entry.hideAt) return;
    hideTimers[layer] = setTimeout(() => {
      const cur = state.layers[layer];
      if (cur && cur.hideAt === entry.hideAt) { logAir(cur, layer, 'auto_hide'); state.layers[layer] = null; commit(); }
    }, Math.max(0, Date.parse(entry.hideAt) - Date.now()));
  }
  for (const l of LAYERS) {
    const s = state.layers[l];
    if (s && s.hideAt) { if (Date.parse(s.hideAt) <= Date.now()) state.layers[l] = null; else scheduleHide(l, s); }
  }
  function commit() { state.seq++; stateStore.set(state); broadcast({ type: 'state', ...state }); }

  function take({ itemId, layer, transition, autoHideSec }) {
    const item = getMedia(String(itemId));
    if (!item) return 'ไม่พบภาพ';
    if (!LAYERS.includes(layer)) layer = item.defaultLayer || 'full';
    const sec = Number(autoHideSec) || 0;
    const entry = {
      itemId: item.id, name: item.name, src: item.src, width: item.width, height: item.height, hasAlpha: item.hasAlpha,
      transition: transition === 'cut' ? 'cut' : 'fade',
      hideAt: sec > 0 ? new Date(Date.now() + sec * 1000).toISOString() : null,
    };
    state.layers[layer] = entry;
    scheduleHide(layer, entry);
    logAir(entry, layer, 'take');
    commit();
  }
  function clear(layer) {
    let changed = false;
    for (const l of layer ? [layer] : LAYERS) {
      const cur = state.layers[l];
      if (!cur) continue;
      clearTimeout(hideTimers[l]); logAir(cur, l, 'clear'); state.layers[l] = null; changed = true;
    }
    if (changed) commit();
  }

  // ---------- minimal WebSocket (RFC 6455, text frames) ----------
  function wsSend(c, obj) {
    if (c.socket.destroyed) return;
    const data = Buffer.from(JSON.stringify(obj));
    let head;
    if (data.length < 126) head = Buffer.from([0x81, data.length]);
    else if (data.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(data.length, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); }
    c.socket.write(Buffer.concat([head, data]));
  }
  function broadcast(obj) { for (const c of clients) wsSend(c, obj); }
  function outputsStatus() {
    const map = new Map();
    for (const c of clients) if (c.role === 'output') map.set(c.id, { id: c.id, online: Date.now() - c.lastSeen < 6000 });
    return [...map.values()];
  }
  function onMessage(c, m) {
    c.lastSeen = Date.now();
    if (m.type === 'heartbeat' || c.role !== 'control') return; // outputs are read-only
    if (m.type === 'take') { const err = take(m); if (err) wsSend(c, { type: 'error', message: err }); }
    else if (m.type === 'clear') clear(m.layer);
    else if (m.type === 'clearAll') clear(null);
    else if (m.type === 'preload') {
      const item = getMedia(String(m.itemId));
      if (item) for (const o of clients) if (o.role === 'output') wsSend(o, { type: 'preload', srcs: [item.src] });
    }
  }
  function handleUpgrade(req, socket) {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws' || String(req.headers.upgrade).toLowerCase() !== 'websocket') return socket.destroy();
    const role = url.searchParams.get('role') === 'output' ? 'output' : 'control';
    if (role === 'control' && pin && url.searchParams.get('pin') !== pin) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.setNoDelay(true);
    const c = { socket, role, id: url.searchParams.get('id') || role, lastSeen: Date.now() };
    clients.add(c);
    wsSend(c, { type: 'state', ...state });
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f, masked = buf[1] & 0x80;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const need = off + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        let payload = buf.slice(off + (masked ? 4 : 0), need);
        if (masked) { const k = buf.slice(off, off + 4); payload = Buffer.from(payload.map((b, i) => b ^ k[i % 4])); }
        buf = buf.slice(need);
        if (op === 8) { socket.end(); return; }
        if (op === 9) { socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); continue; }
        if (op === 1) { try { onMessage(c, JSON.parse(payload.toString())); } catch { /* ignore bad message */ } }
      }
    });
    const drop = () => clients.delete(c);
    socket.on('close', drop); socket.on('error', drop);
  }
  const statusTimer = setInterval(() => broadcast({ type: 'outputs', outputs: outputsStatus() }), 2000);

  // ---------- HTTP ----------
  function send(res, code, body, type = 'application/json; charset=utf-8') {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  }
  function serveFile(res, dir, rel, cache) {
    const root = path.resolve(dir);
    const file = path.resolve(root, '.' + path.sep + rel);
    if (!file.startsWith(root + path.sep)) return send(res, 403, { error: 'forbidden' });
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': cache ? 'public, max-age=31536000, immutable' : 'no-cache' });
      res.end(data);
    });
  }
  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const parts = []; let size = 0;
      req.on('data', (d) => { size += d.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else parts.push(d); });
      req.on('end', () => resolve(Buffer.concat(parts)));
      req.on('error', reject);
    });
  }
  const authed = (req, url) => !pin || req.headers['x-pin'] === pin || url.searchParams.get('pin') === pin;
  const csv = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'bad url' }); }
    try {
      if (p === '/api/info') return send(res, 200, { pinRequired: !!pin, addresses: lanAddresses(), port: server.address().port });
      if (p === '/api/media' && req.method === 'GET') return send(res, 200, allMedia());
      if (p.startsWith('/api/') && !authed(req, url)) return send(res, 401, { error: 'ต้องใส่ PIN' });

      if (p === '/api/media' && req.method === 'POST') {
        const buf = await readBody(req, MAX_UPLOAD);
        const info = inspectImage(buf);
        if (!info) return send(res, 415, { error: 'รองรับเฉพาะ PNG, JPG, GIF, WebP' });
        const id = crypto.randomUUID().slice(0, 8);
        const file = id + EXT[info.mime];
        fs.writeFileSync(path.join(MEDIA, file), buf);
        let name = 'image';
        try { name = decodeURIComponent(req.headers['x-filename'] || 'image'); } catch { /* keep default */ }
        name = name.replace(/\.[^.]+$/, '').slice(0, 120) || 'image';
        const fullFrame = info.alpha && info.height > 0 && Math.abs(info.width / info.height - 16 / 9) < 0.02;
        // opaque images cover the screen; transparent graphics sit above them
        const defaultLayer = !info.alpha ? 'full' : fullFrame ? 'lower' : (info.width <= 800 && info.height <= 400) ? 'logo' : 'lower';
        const item = { id, name, src: '/media/' + file, mime: info.mime, width: info.width, height: info.height, hasAlpha: info.alpha, defaultLayer, tags: [], createdAt: now() };
        saveMedia([item, ...allMedia()]);
        return send(res, 201, item);
      }
      const m = p.match(/^\/api\/media\/([\w-]+)$/);
      if (m && req.method === 'PATCH') {
        const item = getMedia(m[1]); if (!item) return send(res, 404, { error: 'not found' });
        const b = JSON.parse((await readBody(req, 64 * 1024)).toString() || '{}');
        const upd = {
          ...item,
          name: b.name ? String(b.name).slice(0, 120) : item.name,
          tags: Array.isArray(b.tags) ? [...new Set(b.tags.map((t) => String(t).trim()).filter(Boolean))] : item.tags,
          defaultLayer: LAYERS.includes(b.defaultLayer) ? b.defaultLayer : item.defaultLayer,
        };
        saveMedia(allMedia().map((x) => (x.id === item.id ? upd : x)));
        return send(res, 200, upd);
      }
      if (m && req.method === 'DELETE') {
        const item = getMedia(m[1]); if (!item) return send(res, 404, { error: 'not found' });
        if (LAYERS.some((l) => state.layers[l]?.itemId === item.id)) return send(res, 409, { error: 'ภาพนี้กำลังออกอากาศ — CLEAR ก่อนลบ' });
        saveMedia(allMedia().filter((x) => x.id !== item.id));
        fs.rm(path.join(MEDIA, path.basename(item.src)), () => {});
        return send(res, 200, { ok: true });
      }
      if (p === '/api/log.csv') {
        let lines = [];
        try { lines = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* no log yet */ }
        const body = '﻿' + ['เวลา,ภาพ,เลเยอร์,การกระทำ', ...lines.map((r) => [r.at, r.name, r.layer, r.action].map(csv).join(','))].join('\r\n');
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="liveinsert-log.csv"' });
        return res.end(body);
      }
      if (p.startsWith('/media/')) return serveFile(res, MEDIA, p.slice(7), true);
      if (p === '/') return serveFile(res, publicDir, 'index.html');
      if (p === '/output') return serveFile(res, publicDir, 'output.html');
      return serveFile(res, publicDir, p.slice(1));
    } catch (e) {
      return send(res, e.message === 'too large' ? 413 : 500, { error: e.message });
    }
  });
  server.on('upgrade', handleUpgrade);

  // Listen on the wanted port, or the next free one.
  function listen(port, tries = 10) {
    return new Promise((resolve, reject) => {
      const attempt = (p, left) => {
        server.once('error', (err) => { if (err.code === 'EADDRINUSE' && left > 0) attempt(p + 1, left - 1); else reject(err); });
        server.listen(p, '0.0.0.0', () => { server.removeAllListeners('error'); resolve(server.address().port); });
      };
      attempt(port, tries);
    });
  }
  function close() {
    clearInterval(statusTimer);
    Object.values(hideTimers).forEach(clearTimeout);
    mediaStore.flush(); stateStore.flush();
    for (const c of clients) c.socket.destroy();
    return new Promise((r) => server.close(() => r()));
  }
  return { listen, close, lanAddresses };
}

module.exports = { createServer, lanAddresses };

// ---------- run directly: node server.js ----------
if (require.main === module) {
  const app = createServer({ dataDir: path.join(__dirname, 'data'), pin: process.env.PIN || '' });
  app.listen(Number(process.env.PORT || 8080)).then((port) => {
    console.log('LiveInsert พร้อมใช้งาน');
    console.log(`  แผงควบคุม : http://localhost:${port}/`);
    for (const ip of lanAddresses()) console.log(`  Output (ใส่ใน OBS/vMix): http://${ip}:${port}/output?id=out-1`);
    if (process.env.PIN) console.log('  ต้องใช้ PIN สำหรับแผงควบคุม');
  });
  const stop = () => app.close().then(() => process.exit(0));
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

// LiveInsert server — runs on its own (`node server.js`); the desktop/Android app has the same server in Rust
// (src-tauri/src/server.rs). No dependencies. Data is kept in plain JSON files. Node.js 18+.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawn } = require('node:child_process');

const LAYERS = ['full', 'lower', 'corner', 'logo'];
const MAX_UPLOAD = 4 * 1024 * 1024 * 1024; // videos can be large
const END_MODES = ['hide', 'hold', 'loop'];
const EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'application/pdf': '.pdf', 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
}

// ---------- file inspection (no libraries) ----------
function inspectImage(buf) {
  if (buf.length > 26 && buf.readUInt32BE(0) === 0x89504e47) { // PNG
    const ct = buf[25];
    const trns = buf.indexOf('tRNS'), idat = buf.indexOf('IDAT');
    return { mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), alpha: ct === 4 || ct === 6 || (trns !== -1 && (idat === -1 || trns < idat)) };
  }
  if (buf.slice(0, 3).toString() === 'GIF') return { mime: 'image/gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), alpha: true };
  if (buf.length > 30 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') {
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

// What kind of file is this? `head` is the first bytes, `ext` the original extension.
function inspectFile(head, ext) {
  const img = inspectImage(head);
  if (img) return { kind: 'image', ...img };
  if (head.slice(0, 5).toString() === '%PDF-') return { kind: 'pdf', mime: 'application/pdf' };
  if (head.length > 12 && head.slice(4, 8).toString() === 'ftyp') {
    const brand = head.slice(8, 12).toString();
    return { kind: 'video', mime: brand === 'qt  ' || ext === '.mov' ? 'video/quicktime' : 'video/mp4' };
  }
  if (head.length > 4 && head.readUInt32BE(0) === 0x1a45dfa3) return { kind: 'video', mime: 'video/webm' };
  if (head.slice(0, 4).toString() === 'PK\x03\x04') {
    if (ext === '.key' || head.includes('Index/')) return { kind: 'keynote' };
    if (ext === '.pptx' || head.includes('ppt/')) return { kind: 'pptx' };
  }
  return null;
}

// ---------- PowerPoint → PDF with LibreOffice, when it is installed ----------
function findSoffice() {
  const candidates = [
    process.env.SOFFICE,
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
    'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
    'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe',
    '/usr/bin/soffice', '/usr/local/bin/soffice', '/opt/homebrew/bin/soffice', '/snap/bin/libreoffice',
  ].filter(Boolean);
  return candidates.find((c) => { try { return fs.statSync(c).isFile(); } catch { return false; } }) || null;
}
function convertToPdf(soffice, input, outDir) {
  return new Promise((resolve, reject) => {
    const p = spawn(soffice, ['--headless', '--norestore', '--convert-to', 'pdf', '--outdir', outDir, input], { stdio: 'ignore' });
    const t = setTimeout(() => { p.kill(); reject(new Error('แปลงไฟล์นานเกินไป')); }, 180000);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('exit', (code) => {
      clearTimeout(t);
      const out = path.join(outDir, path.basename(input).replace(/\.[^.]+$/, '') + '.pdf');
      if (code === 0 && fs.existsSync(out)) resolve(out); else reject(new Error('แปลงไฟล์ไม่สำเร็จ'));
    });
  });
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

const num = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };

function createServer({ dataDir, publicDir = path.join(__dirname, 'public'), pin = '' } = {}) {
  const MEDIA = path.join(dataDir, 'media');
  const TMP = path.join(dataDir, 'tmp');
  fs.mkdirSync(MEDIA, { recursive: true });
  fs.mkdirSync(TMP, { recursive: true });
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
  const stateMessage = () => ({ type: 'state', serverNow: Date.now(), ...state });
  function commit() { state.seq++; stateStore.set(state); broadcast(stateMessage()); }

  // A playing video that should hide at its end gets a hide time.
  function videoHideAt(e) {
    if (e.kind !== 'video' || !e.playing || e.endMode !== 'hide' || !(e.duration > 0)) return null;
    return new Date(e.startedAt + Math.max(0, e.duration - e.position) * 1000).toISOString();
  }

  function take(m) {
    const item = getMedia(String(m.itemId));
    if (!item) return 'ไม่พบไฟล์';
    let layer = LAYERS.includes(m.layer) ? m.layer : item.defaultLayer || 'full';
    const kind = item.kind || 'image';
    const entry = {
      itemId: item.id, name: item.name, kind, src: item.src, thumb: item.thumb || null,
      width: item.width, height: item.height, hasAlpha: !!item.hasAlpha,
      transition: m.transition === 'cut' ? 'cut' : 'fade', hideAt: null,
    };
    if (kind === 'pdf') {
      entry.pages = item.pages || 0;
      entry.page = Math.max(1, Math.round(num(m.page, 1, entry.pages || 9999, 1)));
    }
    if (kind === 'video') {
      Object.assign(entry, {
        duration: item.duration || 0, position: 0, startedAt: Date.now(), playing: m.autoPlay !== false,
        endMode: END_MODES.includes(m.endMode) ? m.endMode : 'hold', volume: num(m.volume, 0, 1, 1), muted: !!m.muted,
      });
      entry.hideAt = videoHideAt(entry);
    } else {
      const sec = Number(m.autoHideSec) || 0;
      if (sec > 0) entry.hideAt = new Date(Date.now() + sec * 1000).toISOString();
    }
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
  // Turn a page of the PDF on a layer.
  function setPage(m) {
    const e = state.layers[m.layer];
    if (!e || e.kind !== 'pdf') return;
    const page = Math.round(num(m.page, 1, e.pages || 9999, e.page));
    if (page === e.page) return;
    state.layers[m.layer] = { ...e, page };
    commit();
  }
  // Play, pause, seek or change the sound of the video on a layer.
  function videoControl(m) {
    const e0 = state.layers[m.layer];
    if (!e0 || e0.kind !== 'video') return;
    const e = { ...e0 };
    const t = Date.now();
    const at = () => (e.playing ? e.position + (t - e.startedAt) / 1000 : e.position);
    if (m.action === 'play' && !e.playing) {
      if (e.duration > 0 && e.position >= e.duration - 0.05) e.position = 0;
      e.playing = true; e.startedAt = t;
    } else if (m.action === 'pause' && e.playing) {
      e.position = e.duration > 0 ? Math.min(e.duration, at()) : at(); e.playing = false; e.startedAt = t;
    } else if (m.action === 'seek') {
      e.position = num(m.position, 0, e.duration || 1e9, 0); e.startedAt = t;
    } else if (m.action === 'sound') {
      e.volume = num(m.volume, 0, 1, e.volume); e.muted = !!m.muted;
    } else if (m.action === 'endMode' && END_MODES.includes(m.endMode)) {
      if (e.playing) { e.position = at(); e.startedAt = t; }
      e.endMode = m.endMode;
    } else return;
    e.hideAt = videoHideAt(e);
    state.layers[m.layer] = e;
    scheduleHide(m.layer, e);
    commit();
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
    else if (m.type === 'page') setPage(m);
    else if (m.type === 'video') videoControl(m);
    else if (m.type === 'preload') {
      const item = getMedia(String(m.itemId));
      if (item) broadcast({ type: 'preload', srcs: [item.src], kind: item.kind || 'image', page: Number(m.page) || 1 });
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
    wsSend(c, stateMessage());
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
  // Files are streamed, with Range support so videos can seek.
  function serveFile(req, res, dir, rel, cache) {
    const root = path.resolve(dir);
    const file = path.resolve(root, '.' + path.sep + rel);
    if (!file.startsWith(root + path.sep)) return send(res, 403, { error: 'forbidden' });
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) return send(res, 404, { error: 'not found' });
      const headers = { 'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cache-Control': cache ? 'public, max-age=31536000, immutable' : 'no-cache' };
      const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (r && (r[1] || r[2])) {
        let start = r[1] ? Number(r[1]) : st.size - Number(r[2]);
        let end = r[1] && r[2] ? Number(r[2]) : st.size - 1;
        start = Math.max(0, start); end = Math.min(st.size - 1, end);
        if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
        res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, { ...headers, 'Content-Length': st.size });
      fs.createReadStream(file).pipe(res);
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
  function saveBody(req, dest, limit) {
    return new Promise((resolve, reject) => {
      const out = fs.createWriteStream(dest);
      let size = 0, failed = false;
      const fail = (e) => { if (failed) return; failed = true; out.destroy(); fs.rm(dest, () => {}); reject(e); };
      req.on('data', (d) => { size += d.length; if (size > limit) { req.destroy(); fail(new Error('too large')); } });
      req.on('error', fail); out.on('error', fail);
      out.on('finish', () => { if (!failed) resolve(size); });
      req.pipe(out);
    });
  }
  function readHead(file, n) {
    const fd = fs.openSync(file, 'r');
    try { const b = Buffer.alloc(n); const got = fs.readSync(fd, b, 0, n, 0); return b.slice(0, got); } finally { fs.closeSync(fd); }
  }
  const authed = (req, url) => !pin || req.headers['x-pin'] === pin || url.searchParams.get('pin') === pin;
  const csv = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const onAirIds = () => new Set(LAYERS.map((l) => state.layers[l]?.itemId).filter(Boolean));

  async function upload(req, res) {
    let rawName = 'file';
    try { rawName = decodeURIComponent(req.headers['x-filename'] || 'file'); } catch { /* keep default */ }
    const ext = path.extname(rawName).toLowerCase();
    const name = rawName.replace(/\.[^.]+$/, '').slice(0, 120) || 'file';
    const id = crypto.randomUUID().slice(0, 8);
    const tmp = path.join(TMP, id + '.upload');
    await saveBody(req, tmp, MAX_UPLOAD);
    let info = inspectFile(readHead(tmp, 256 * 1024), ext);
    const bad = (code, error) => { fs.rm(tmp, () => {}); return send(res, code, { error }); };
    if (!info) return bad(415, 'รองรับภาพ (PNG JPG GIF WebP), PDF, สไลด์ PowerPoint และวิดีโอ (MP4 MOV WebM)');
    if (info.kind === 'keynote') return bad(415, 'ไฟล์ Keynote: กรุณา Export เป็น PDF ใน Keynote ก่อน (File → Export To → PDF)');
    let source = tmp;
    if (info.kind === 'pptx') {
      const soffice = findSoffice();
      if (!soffice) return bad(415, 'ต้องติดตั้ง LibreOffice เพื่อเปิดไฟล์ PowerPoint — หรือ Export เป็น PDF แล้วอัปโหลดแทน');
      const named = path.join(TMP, id + '.pptx');
      fs.renameSync(tmp, named);
      try { source = await convertToPdf(soffice, named, TMP); } catch (e) { fs.rm(named, () => {}); return send(res, 500, { error: e.message }); }
      fs.rm(named, () => {});
      info = { kind: 'pdf', mime: 'application/pdf', fromSlides: true };
    }
    const file = id + EXT[info.mime];
    fs.renameSync(source, path.join(MEDIA, file));
    const item = {
      id, name, kind: info.kind, src: '/media/' + file, mime: info.mime,
      width: info.width || 0, height: info.height || 0, hasAlpha: !!info.alpha,
      defaultLayer: 'full', tags: [], createdAt: now(), pages: 0, duration: 0, thumb: null,
      ...(info.fromSlides ? { fromSlides: true } : {}),
    };
    if (info.kind === 'image') {
      const fullFrame = info.alpha && info.height > 0 && Math.abs(info.width / info.height - 16 / 9) < 0.02;
      // opaque images cover the screen; transparent graphics sit above them
      item.defaultLayer = !info.alpha ? 'full' : fullFrame ? 'lower' : (info.width <= 800 && info.height <= 400) ? 'logo' : 'lower';
    }
    saveMedia([item, ...allMedia()]);
    return send(res, 201, item);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let p;
    try { p = decodeURIComponent(url.pathname); } catch { return send(res, 400, { error: 'bad url' }); }
    try {
      if (p === '/api/info') {
        res.setHeader('Access-Control-Allow-Origin', '*');
        return send(res, 200, { pinRequired: !!pin, addresses: lanAddresses(), port: server.address().port, slides: !!findSoffice() });
      }
      if (p === '/api/media' && req.method === 'GET') return send(res, 200, allMedia());
      if (p.startsWith('/api/') && !authed(req, url)) return send(res, 401, { error: 'ต้องใส่ PIN' });

      if (p === '/api/media' && req.method === 'POST') return await upload(req, res);
      const t = p.match(/^\/api\/media\/([\w-]+)\/thumb$/);
      if (t && req.method === 'POST') {
        const item = getMedia(t[1]); if (!item) return send(res, 404, { error: 'not found' });
        const buf = await readBody(req, 5 * 1024 * 1024);
        const img = inspectImage(buf);
        if (!img) return send(res, 415, { error: 'thumbnail must be an image' });
        const file = item.id + '-thumb' + EXT[img.mime];
        fs.writeFileSync(path.join(MEDIA, file), buf);
        const upd = { ...item, thumb: '/media/' + file + '?v=' + Date.now().toString(36) };
        saveMedia(allMedia().map((x) => (x.id === item.id ? upd : x)));
        return send(res, 200, upd);
      }
      const m = p.match(/^\/api\/media\/([\w-]+)$/);
      if (m && req.method === 'PATCH') {
        const item = getMedia(m[1]); if (!item) return send(res, 404, { error: 'not found' });
        const b = JSON.parse((await readBody(req, 64 * 1024)).toString() || '{}');
        const upd = {
          ...item,
          name: b.name ? String(b.name).slice(0, 120) : item.name,
          tags: Array.isArray(b.tags) ? [...new Set(b.tags.map((t2) => String(t2).trim()).filter(Boolean))] : item.tags,
          defaultLayer: LAYERS.includes(b.defaultLayer) ? b.defaultLayer : item.defaultLayer,
          pages: b.pages !== undefined ? Math.round(num(b.pages, 0, 100000, item.pages || 0)) : item.pages || 0,
          duration: b.duration !== undefined ? num(b.duration, 0, 360000, item.duration || 0) : item.duration || 0,
          width: b.width !== undefined ? Math.round(num(b.width, 0, 100000, item.width)) : item.width,
          height: b.height !== undefined ? Math.round(num(b.height, 0, 100000, item.height)) : item.height,
        };
        saveMedia(allMedia().map((x) => (x.id === item.id ? upd : x)));
        return send(res, 200, upd);
      }
      if (m && req.method === 'DELETE') {
        const item = getMedia(m[1]); if (!item) return send(res, 404, { error: 'not found' });
        if (onAirIds().has(item.id)) return send(res, 409, { error: 'ไฟล์นี้กำลังออกอากาศ — CLEAR ก่อนลบ' });
        saveMedia(allMedia().filter((x) => x.id !== item.id));
        fs.rm(path.join(MEDIA, path.basename(item.src)), () => {});
        if (item.thumb) fs.rm(path.join(MEDIA, path.basename(item.thumb.split('?')[0])), () => {});
        return send(res, 200, { ok: true });
      }
      if (p === '/api/log.csv') {
        let lines = [];
        try { lines = fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* no log yet */ }
        const body = '\ufeff' + ['เวลา,ไฟล์,เลเยอร์,การกระทำ', ...lines.map((r) => [r.at, r.name, r.layer, r.action].map(csv).join(','))].join('\r\n');
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="liveinsert-log.csv"' });
        return res.end(body);
      }
      if (p.startsWith('/media/')) return serveFile(req, res, MEDIA, p.slice(7), true);
      if (p === '/') return serveFile(req, res, publicDir, 'index.html');
      if (p === '/output') return serveFile(req, res, publicDir, 'output.html');
      return serveFile(req, res, publicDir, p.slice(1));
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

module.exports = { createServer, lanAddresses, inspectFile };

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

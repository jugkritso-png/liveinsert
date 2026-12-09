// Shared by the control page and the output page.
window.LI = {
  LAYERS: ['full', 'lower', 'corner', 'logo'],
  LAYER_NAMES: { full: 'เต็มจอ', lower: 'Lower third', corner: 'มุมล่างขวา', logo: 'โลโก้' },
  KIND_NAMES: { image: 'ภาพ', pdf: 'PDF', video: 'วิดีโอ' },
  Z: { full: 1, lower: 2, corner: 3, logo: 4 },

  kind(e) { return (e && e.kind) || 'image'; },

  // A transparent 16:9 image is a designed full-frame graphic: show it as-is.
  isFullFrame(e) { return !!(e && this.kind(e) === 'image' && e.hasAlpha && e.width && Math.abs(e.width / e.height - 16 / 9) < 0.02); },

  // Where an item sits on the 16:9 stage, in percentages so any stage size works.
  placement(layer, e) {
    const base = { position: 'absolute', objectFit: 'contain', zIndex: String(this.Z[layer] || 1) };
    if (layer === 'full' || this.isFullFrame(e)) return { ...base, left: '0', top: '0', width: '100%', height: '100%', objectPosition: 'center' };
    if (layer === 'lower') return { ...base, left: '5%', bottom: '7%', width: '60%', height: '22%', objectPosition: 'left bottom' };
    if (layer === 'corner') return { ...base, right: '4%', bottom: '7%', width: '26%', height: '26%', objectPosition: 'right bottom' };
    return { ...base, right: '3%', top: '4%', width: '14%', height: '12%', objectPosition: 'right top' };
  },

  time(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  },

  // Where a video is now, by the server's clock (offset = serverNow - local now).
  videoTime(e, offset) {
    let t = e.playing ? e.position + (Date.now() + (offset || 0) - e.startedAt) / 1000 : e.position;
    if (e.duration > 0) t = e.endMode === 'loop' ? t % e.duration : Math.min(t, e.duration);
    return Math.max(0, t);
  },

  // ---------- PDF pages (pdf.js, loaded only when a PDF is used) ----------
  _pdfLib: null, _docs: new Map(), _pages: new Map(),
  pdfLib() {
    if (!this._pdfLib) {
      this._pdfLib = import('/vendor/pdfjs/pdf.min.mjs').then((lib) => {
        lib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
        return lib;
      });
    }
    return this._pdfLib;
  },
  pdf(src) {
    if (!this._docs.has(src)) {
      const p = this.pdfLib().then((lib) => lib.getDocument({ url: src, isEvalSupported: false }).promise);
      p.catch(() => this._docs.delete(src));
      this._docs.set(src, p);
    }
    return this._docs.get(src);
  },
  // A page drawn on a w×h canvas (letterboxed, transparent around it). Cached; each call returns a fresh copy.
  async pageCanvas(src, n, w, h) {
    const key = src + '|' + n + '|' + w + 'x' + h;
    if (!this._pages.has(key)) {
      const job = (async () => {
        const doc = await this.pdf(src);
        const page = await doc.getPage(Math.min(Math.max(1, n), doc.numPages));
        const v1 = page.getViewport({ scale: 1 });
        const scale = Math.min(w / v1.width, h / v1.height);
        const vp = page.getViewport({ scale });
        const c = document.createElement('canvas');
        c.width = Math.round(vp.width); c.height = Math.round(vp.height);
        await page.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp }).promise;
        return c;
      })();
      job.catch(() => this._pages.delete(key));
      this._pages.set(key, job);
      if (this._pages.size > 40) this._pages.delete(this._pages.keys().next().value);
    }
    const page = await this._pages.get(key);
    const out = document.createElement('canvas');
    out.width = w; out.height = h;
    out.getContext('2d').drawImage(page, Math.round((w - page.width) / 2), Math.round((h - page.height) / 2));
    return out;
  },

  // WebSocket that reconnects by itself.
  connect(query, onMessage, onStatus) {
    let ws, retry = 500, alive = true;
    const open = () => {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${location.host}/ws?${query}`);
      ws.onopen = () => { retry = 500; onStatus && onStatus(true); };
      ws.onmessage = (ev) => { try { onMessage(JSON.parse(ev.data)); } catch (e) { console.error(e); } };
      ws.onclose = () => { onStatus && onStatus(false); if (alive) setTimeout(open, retry); retry = Math.min(retry * 2, 5000); };
      ws.onerror = () => ws.close();
    };
    open();
    return {
      send: (obj) => { if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return true; } return false; },
      close: () => { alive = false; ws && ws.close(); },
    };
  },
};

// Shared by the control page and the output page.
window.LI = {
  LAYERS: ['full', 'lower', 'corner', 'logo'],
  LAYER_NAMES: { full: 'เต็มจอ', lower: 'Lower third', corner: 'มุมล่างขวา', logo: 'โลโก้' },
  Z: { full: 1, lower: 2, corner: 3, logo: 4 },

  // A transparent 16:9 image is a designed full-frame graphic: show it as-is.
  isFullFrame(e) { return !!(e && e.hasAlpha && e.width && Math.abs(e.width / e.height - 16 / 9) < 0.02); },

  // Where an image sits on the 16:9 stage, in percentages so any stage size works.
  placement(layer, e) {
    const base = { position: 'absolute', objectFit: 'contain', zIndex: String(this.Z[layer] || 1) };
    if (layer === 'full' || this.isFullFrame(e)) return { ...base, left: '0', top: '0', width: '100%', height: '100%', objectPosition: 'center' };
    if (layer === 'lower') return { ...base, left: '5%', bottom: '7%', width: '60%', height: '22%', objectPosition: 'left bottom' };
    if (layer === 'corner') return { ...base, right: '4%', bottom: '7%', width: '26%', height: '26%', objectPosition: 'right bottom' };
    return { ...base, right: '3%', top: '4%', width: '14%', height: '12%', objectPosition: 'right top' };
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

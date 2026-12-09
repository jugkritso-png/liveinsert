(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'dataset') Object.assign(n.dataset, v);
      else if (k.includes('-')) n.setAttribute(k, v);
      else n[k] = v;
    }
    n.append(...kids);
    return n;
  };

  const S = {
    items: [], tag: 'all', query: '', selectedId: null,
    layer: 'full', layerTouched: false, transition: 'fade', hide: 0,
    layers: { full: null, lower: null, corner: null, logo: null }, outputs: [], connected: false,
    info: { addresses: [], port: location.port },
  };
  let pin = localStorage.getItem('li-pin') || '';

  // ---------- helpers ----------
  function toast(msg, err) {
    const t = $('toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2600);
  }
  async function api(path, opts = {}) {
    const res = await fetch(path, { ...opts, headers: { ...(opts.headers || {}), 'X-Pin': pin } });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) localStorage.removeItem('li-pin');
    if (!res.ok) throw new Error(body.error || res.statusText);
    return body;
  }
  const byId = (id) => S.items.find((i) => i.id === id);
  const typing = (e) => /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) || e.target.isContentEditable;
  function warnOf(i) {
    if (!LI.isFullFrame(i) && i.width && Math.abs(i.width / i.height - 16 / 9) > 0.02 && !i.hasAlpha) return 'ไม่ใช่ 16:9';
    if (!i.hasAlpha && i.defaultLayer !== 'full') return 'ไม่โปร่งใส';
    return '';
  }

  // ---------- library ----------
  function filtered() {
    const q = S.query.trim().toLowerCase();
    return S.items.filter((i) => (S.tag === 'all' || i.tags.includes(S.tag)) &&
      (!q || (i.name + ' ' + i.tags.join(' ')).toLowerCase().includes(q)));
  }
  function renderTags() {
    const tags = [...new Set(S.items.flatMap((i) => i.tags))].sort((a, b) => a.localeCompare(b, 'th'));
    if (S.tag !== 'all' && !tags.includes(S.tag)) S.tag = 'all';
    $('tags').replaceChildren(...[['all', 'ทั้งหมด'], ...tags.map((t) => [t, t])].map(([id, label]) =>
      el('button', { type: 'button', className: 'chip' + (S.tag === id ? ' on' : ''), textContent: label, onclick: () => { S.tag = id; renderLibrary(); } })));
  }
  function renderGrid() {
    const list = filtered();
    const live = new Set(Object.values(S.layers).filter(Boolean).map((e) => e.itemId));
    $('count').textContent = `พบ ${list.length} ภาพ`;
    $('grid').replaceChildren(...list.map((i) => {
      const thumb = el('div', { className: 'thumb' }, el('img', { src: i.src, alt: '', loading: 'lazy', decoding: 'async' }));
      if (live.has(i.id)) thumb.append(el('span', { className: 'badge', textContent: 'LIVE' }));
      const w = warnOf(i); if (w) thumb.append(el('span', { className: 'warn', textContent: w, title: w }));
      return el('button', {
        type: 'button', className: 'tile' + (live.has(i.id) ? ' live' : S.selectedId === i.id ? ' sel' : ''),
        onclick: () => select(i.id), ondblclick: () => { select(i.id); take(); },
        title: i.name,
      }, thumb, el('div', { className: 'meta' },
        el('span', { className: 'name', textContent: i.name }),
        el('span', { className: 'sub', textContent: [LI.LAYER_NAMES[i.defaultLayer], ...i.tags].join(' · ') })));
    }));
    const empty = $('empty');
    empty.hidden = list.length > 0;
    empty.textContent = S.items.length ? 'ไม่พบภาพที่ตรงกับคำค้น' : 'ยังไม่มีภาพ — ลากไฟล์มาวางที่หน้านี้ หรือกด "อัปโหลดภาพ"';
  }
  function renderLibrary() { renderTags(); renderGrid(); }

  // ---------- stages ----------
  function drawStage(stage, entries) {
    stage.querySelectorAll('img').forEach((n) => n.remove());
    for (const { layer, e } of entries) {
      const img = el('img', { src: e.src, alt: '' });
      Object.assign(img.style, LI.placement(layer, e));
      stage.append(img);
    }
  }
  function renderPreview() {
    const i = byId(S.selectedId);
    $('pvName').textContent = i ? i.name : '';
    drawStage($('pvStage'), i ? [{ layer: S.layer, e: i }] : []);
    $('takeBtn').disabled = !i || !S.connected;
    $('editBtn').disabled = !i;
  }
  function renderAir() {
    const entries = LI.LAYERS.filter((l) => S.layers[l]).map((l) => ({ layer: l, e: S.layers[l] }));
    const stage = $('airStage');
    drawStage(stage, entries);
    stage.classList.toggle('on', entries.length > 0);
    stage.querySelector('.stage-empty').hidden = entries.length > 0;
    $('airList').replaceChildren(...entries.map(({ layer, e }) => el('li', {},
      el('span', { className: 'lname', textContent: LI.LAYER_NAMES[layer] }),
      el('span', { className: 'iname', textContent: e.name }),
      el('span', { className: 'timer', dataset: { hideAt: e.hideAt || '' } }),
      el('button', { type: 'button', textContent: 'ออก', 'aria-label': 'เอา ' + e.name + ' ออกจากจอ', onclick: () => send({ type: 'clear', layer }) }))));
    tickTimers();
  }
  function tickTimers() {
    document.querySelectorAll('.timer').forEach((t) => {
      const at = t.dataset.hideAt; if (!at) { t.textContent = ''; return; }
      t.textContent = 'ซ่อนใน ' + Math.max(0, Math.ceil((Date.parse(at) - Date.now()) / 1000)) + ' วิ';
    });
  }
  setInterval(tickTimers, 500);

  // ---------- controls ----------
  function seg(container, options, current, onPick) {
    $(container).replaceChildren(...options.map(([id, label]) => el('button', {
      type: 'button', className: current === id ? 'on' : '', textContent: label, 'aria-pressed': String(current === id), onclick: () => onPick(id),
    })));
  }
  function renderSegs() {
    seg('layerSeg', LI.LAYERS.map((l) => [l, LI.LAYER_NAMES[l]]), S.layer, (id) => { S.layer = id; S.layerTouched = true; renderSegs(); renderPreview(); });
    seg('transSeg', [['cut', 'Cut'], ['fade', 'Fade']], S.transition, (id) => { S.transition = id; renderSegs(); });
    seg('hideSeg', [[0, 'ค้าง'], [5, '5 วิ'], [8, '8 วิ'], [15, '15 วิ']], S.hide, (id) => { S.hide = id; renderSegs(); });
    $('clearBtn').textContent = 'CLEAR ' + LI.LAYER_NAMES[S.layer];
  }
  function renderOutputs() {
    const pills = [el('span', { className: 'pill' }, el('span', { className: 'dot' + (S.connected ? '' : ' off') }), S.connected ? 'เซิร์ฟเวอร์' : 'ขาดการเชื่อมต่อ')];
    for (const o of S.outputs) pills.push(el('span', { className: 'pill' }, el('span', { className: 'dot' + (o.online ? '' : ' off') }), o.id));
    if (S.connected && !S.outputs.length) pills.push(el('span', { className: 'pill' }, el('span', { className: 'dot off' }), 'ยังไม่มี Output'));
    $('outputs').replaceChildren(...pills);
  }

  function select(id) {
    S.selectedId = id;
    const i = byId(id);
    if (i && !S.layerTouched) S.layer = i.defaultLayer;
    S.layerTouched = false;
    renderSegs(); renderGrid(); renderPreview();
    send({ type: 'preload', itemId: id });
  }
  function take() {
    if (!S.selectedId) return;
    if (!send({ type: 'take', itemId: S.selectedId, layer: S.layer, transition: S.transition, autoHideSec: S.hide })) toast('ยังไม่ได้เชื่อมต่อเซิร์ฟเวอร์', true);
  }

  // ---------- realtime ----------
  let conn;
  function send(m) { return conn ? conn.send(m) : false; }
  function startSocket() {
    conn = LI.connect('role=control&pin=' + encodeURIComponent(pin), (m) => {
      if (m.type === 'state') { S.layers = m.layers; renderAir(); renderGrid(); }
      else if (m.type === 'outputs') { S.outputs = m.outputs; renderOutputs(); }
      else if (m.type === 'error') toast(m.message, true);
    }, (ok) => { S.connected = ok; renderOutputs(); renderPreview(); });
  }

  // ---------- upload ----------
  async function upload(files) {
    files = [...files].filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
    if (!files.length) return toast('รองรับเฉพาะ PNG, JPG, GIF, WebP', true);
    const bar = $('upProgress'); bar.hidden = false;
    let done = 0, last;
    for (const f of files) {
      try {
        last = await api('/api/media', { method: 'POST', headers: { 'Content-Type': f.type, 'X-Filename': encodeURIComponent(f.name) }, body: f });
        S.items.unshift(last);
      } catch (e) { toast(f.name + ': ' + e.message, true); }
      bar.firstElementChild.style.width = (++done / files.length * 100) + '%';
      renderLibrary();
    }
    setTimeout(() => { bar.hidden = true; bar.firstElementChild.style.width = '0'; }, 400);
    if (last) { select(last.id); toast(`อัปโหลดแล้ว ${done} ไฟล์`); }
  }
  $('fileInput').onchange = (e) => { upload(e.target.files); e.target.value = ''; };
  let dragDepth = 0;
  addEventListener('dragenter', (e) => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; $('drop').hidden = false; } });
  addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; $('drop').hidden = true; if (e.dataTransfer.files.length) upload(e.dataTransfer.files); });

  // ---------- edit dialog ----------
  $('edLayer').append(...LI.LAYERS.map((l) => el('option', { value: l, textContent: LI.LAYER_NAMES[l] })));
  $('editBtn').onclick = () => {
    const i = byId(S.selectedId); if (!i) return;
    $('edName').value = i.name; $('edTags').value = i.tags.join(', '); $('edLayer').value = i.defaultLayer;
    $('edInfo').textContent = `${i.width}×${i.height} · ${i.hasAlpha ? 'มีพื้นหลังโปร่งใส' : 'ไม่มีพื้นหลังโปร่งใส'}`;
    $('editDlg').showModal();
  };
  $('editDlg').addEventListener('close', async () => {
    if ($('editDlg').returnValue !== 'save') return;
    try {
      const upd = await api('/api/media/' + S.selectedId, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: $('edName').value.trim(), tags: $('edTags').value.split(','), defaultLayer: $('edLayer').value }) });
      S.items = S.items.map((i) => (i.id === upd.id ? upd : i));
      renderLibrary(); renderPreview(); toast('บันทึกแล้ว');
    } catch (e) { toast(e.message, true); }
  });
  // two-step delete: works in every window, with no browser confirm() box
  let armed = false;
  const disarm = () => { armed = false; $('edDelete').textContent = 'ลบภาพ'; };
  $('editDlg').addEventListener('close', disarm);
  $('edDelete').onclick = async () => {
    const i = byId(S.selectedId); if (!i) return;
    if (!armed) { armed = true; $('edDelete').textContent = 'กดอีกครั้งเพื่อลบ'; return; }
    disarm();
    try {
      await api('/api/media/' + i.id, { method: 'DELETE' });
      S.items = S.items.filter((x) => x.id !== i.id); S.selectedId = null;
      $('editDlg').close(); renderLibrary(); renderPreview(); toast('ลบแล้ว');
    } catch (e) { toast(e.message, true); }
  };

  // ---------- buttons & keys ----------
  $('takeBtn').onclick = take;
  $('clearBtn').onclick = () => send({ type: 'clear', layer: S.layer });
  $('clearAllBtn').onclick = () => send({ type: 'clearAll' });
  $('q').oninput = (e) => { S.query = e.target.value; renderGrid(); };
  $('q').onkeydown = (e) => {
    if (e.key === 'Enter') { const f = filtered()[0]; if (f) select(f.id); e.preventDefault(); }
    if (e.key === 'Escape') { e.target.value = ''; S.query = ''; renderGrid(); e.target.blur(); e.stopPropagation(); }
  };
  addEventListener('keydown', (e) => {
    if ($('editDlg').open || typing(e)) return;
    if (e.key === '/') { e.preventDefault(); $('q').focus(); }
    else if (e.key === 'Enter') { e.preventDefault(); take(); }
    else if (e.key === 'Escape') send({ type: 'clearAll' });
  });
  $('copyOut').onclick = async () => {
    const host = S.info.addresses[0] ? `${S.info.addresses[0]}:${S.info.port}` : location.host;
    const link = `http://${host}/output?id=out-1`;
    try { await navigator.clipboard.writeText(link); toast('คัดลอกแล้ว: ' + link); }
    catch { try { prompt('คัดลอกลิงก์นี้ไปใส่ใน Browser Source ของ OBS / vMix', link); } catch { toast(link); } }
  };

  // ---------- inside the desktop app: buttons that act on this computer ----------
  const params = new URLSearchParams(location.search);
  const inApp = params.has('app') && !params.has('mobile'); // phone: no folders / browser to open
  const appOpen = (what) => fetch('/api/app/open', { method: 'POST', body: what })
    .then((r) => { if (!r.ok) throw new Error(); }).catch(() => toast('เปิดไม่ได้', true));
  if (inApp) {
    const box = $('appActions'); box.hidden = false;
    box.append(
      el('button', { type: 'button', className: 'ghost', textContent: 'ทดสอบ Output', onclick: () => appOpen('output') }),
      el('button', { type: 'button', className: 'ghost', textContent: 'โฟลเดอร์ข้อมูล', onclick: () => appOpen('data') }));
    $('logLink').onclick = (e) => { e.preventDefault(); appOpen('log'); };
  }

  // ---------- start ----------
  (async () => {
    S.info = await api('/api/info').catch(() => S.info);
    if (S.info.pinRequired && !pin) { try { pin = prompt('ใส่ PIN ของแผงควบคุม') || ''; } catch { pin = ''; } localStorage.setItem('li-pin', pin); }
    $('logLink').href = '/api/log.csv?pin=' + encodeURIComponent(pin);
    S.items = await api('/api/media').catch((e) => { toast(e.message, true); return []; });
    renderSegs(); renderLibrary(); renderPreview(); renderAir(); renderOutputs();
    startSocket();
  })();
})();

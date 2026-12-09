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
    items: [], kind: 'all', tag: 'all', query: '', selectedId: null, pvPage: 1,
    layer: 'full', layerTouched: false, transition: 'fade', hide: 0, endMode: 'hold',
    layers: { full: null, lower: null, corner: null, logo: null }, offset: 0, outputs: [], connected: false,
    info: { addresses: [], port: location.port },
  };
  let pin = localStorage.getItem('li-pin') || '';

  // ---------- helpers ----------
  function toast(msg, err, ms) {
    const t = $('toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms || 2600);
  }
  async function api(path, opts = {}) {
    const res = await fetch(path, { ...opts, headers: { ...(opts.headers || {}), 'X-Pin': pin } });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) localStorage.removeItem('li-pin');
    if (!res.ok) throw new Error(body.error || res.statusText);
    return body;
  }
  const byId = (id) => S.items.find((i) => i.id === id);
  const kindOf = (i) => LI.kind(i);
  const typing = (e) => /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) || e.target.isContentEditable;
  function warnOf(i) {
    if (kindOf(i) !== 'image') return '';
    if (!LI.isFullFrame(i) && i.width && Math.abs(i.width / i.height - 16 / 9) > 0.02 && !i.hasAlpha) return 'ไม่ใช่ 16:9';
    if (!i.hasAlpha && i.defaultLayer !== 'full') return 'ไม่โปร่งใส';
    return '';
  }
  const metaOf = (i) => kindOf(i) === 'pdf' ? (i.pages ? i.pages + ' หน้า' : '') : kindOf(i) === 'video' ? (i.duration ? LI.time(i.duration) : '') : '';
  const upsert = (item) => { S.items = S.items.some((x) => x.id === item.id) ? S.items.map((x) => (x.id === item.id ? item : x)) : [item, ...S.items]; };

  // ---------- library ----------
  function filtered() {
    const q = S.query.trim().toLowerCase();
    return S.items.filter((i) => (S.kind === 'all' || kindOf(i) === S.kind) && (S.tag === 'all' || i.tags.includes(S.tag)) &&
      (!q || (i.name + ' ' + i.tags.join(' ') + ' ' + LI.KIND_NAMES[kindOf(i)]).toLowerCase().includes(q)));
  }
  function renderTags() {
    const kinds = ['image', 'pdf', 'video'].filter((k) => S.items.some((i) => kindOf(i) === k));
    if (S.kind !== 'all' && !kinds.includes(S.kind)) S.kind = 'all';
    $('kinds').replaceChildren(...[['all', 'ทั้งหมด'], ...kinds.map((k) => [k, LI.KIND_NAMES[k]])].map(([id, label]) =>
      el('button', { type: 'button', className: 'chip' + (S.kind === id ? ' on' : ''), textContent: label, onclick: () => { S.kind = id; renderLibrary(); } })));
    const tags = [...new Set(S.items.flatMap((i) => i.tags))].sort((a, b) => a.localeCompare(b, 'th'));
    if (S.tag !== 'all' && !tags.includes(S.tag)) S.tag = 'all';
    $('tags').replaceChildren(...tags.map((t) =>
      el('button', { type: 'button', className: 'chip' + (S.tag === t ? ' on' : ''), textContent: t, onclick: () => { S.tag = S.tag === t ? 'all' : t; renderLibrary(); } })));
  }
  function thumbOf(i) {
    const k = kindOf(i);
    const box = el('div', { className: 'thumb' });
    const pic = i.thumb || (k === 'image' ? i.src : null);
    if (pic) box.append(el('img', { src: pic, alt: '', loading: 'lazy', decoding: 'async' }));
    else box.append(el('div', { className: 'ph ' + k, textContent: k === 'pdf' ? 'PDF' : '▶' }));
    if (k !== 'image') box.append(el('span', { className: 'kind ' + k, textContent: LI.KIND_NAMES[k] }));
    const meta = metaOf(i); if (meta) box.append(el('span', { className: 'dur', textContent: meta }));
    return box;
  }
  function renderGrid() {
    const list = filtered();
    const live = new Set(Object.values(S.layers).filter(Boolean).map((e) => e.itemId));
    $('count').textContent = `พบ ${list.length} ไฟล์`;
    $('grid').replaceChildren(...list.map((i) => {
      const thumb = thumbOf(i);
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
    empty.textContent = S.items.length ? 'ไม่พบไฟล์ที่ตรงกับคำค้น' : 'ยังไม่มีไฟล์ — ลากภาพ PDF สไลด์ หรือวิดีโอมาวางที่หน้านี้ หรือกด "อัปโหลดไฟล์"';
  }
  function renderLibrary() { renderTags(); renderGrid(); }

  // ---------- stages (small pictures of what is or will be on screen) ----------
  function drawStage(stage, entries) {
    const gen = (stage._gen = (stage._gen || 0) + 1);
    stage.querySelectorAll('img, canvas, .ph').forEach((n) => n.remove());
    for (const { layer, e } of entries) {
      const k = kindOf(e);
      const style = LI.placement(layer, e);
      if (k === 'pdf') {
        LI.pageCanvas(e.src, e.page || 1, 640, 360).then((c) => {
          if (stage._gen !== gen) return;
          Object.assign(c.style, style); stage.append(c);
        }).catch(() => {});
      } else if (k === 'video' && !e.thumb) {
        const ph = el('div', { className: 'ph video', textContent: '▶ ' + e.name });
        ph.style.zIndex = style.zIndex; stage.append(ph);
      } else {
        const img = el('img', { src: k === 'video' ? e.thumb : e.src, alt: '' });
        Object.assign(img.style, style); stage.append(img);
      }
    }
  }
  function renderPreview() {
    const i = byId(S.selectedId);
    $('pvName').textContent = i ? i.name : '';
    const k = i ? kindOf(i) : null;
    if (i && k === 'pdf' && i.pages) S.pvPage = Math.min(Math.max(1, S.pvPage), i.pages);
    drawStage($('pvStage'), i ? [{ layer: S.layer, e: { ...i, page: S.pvPage } }] : []);
    const nav = $('pvNav');
    nav.hidden = !(k === 'pdf' || k === 'video');
    if (k === 'pdf') {
      nav.replaceChildren(
        el('button', { type: 'button', textContent: '◀', 'aria-label': 'หน้าก่อนหน้า', onclick: () => previewPage(-1) }),
        el('span', { textContent: `เริ่มที่หน้า ${S.pvPage}${i.pages ? ' / ' + i.pages : ''}` }),
        el('button', { type: 'button', textContent: '▶', 'aria-label': 'หน้าถัดไป', onclick: () => previewPage(1) }));
    } else if (k === 'video') {
      nav.replaceChildren(el('span', { textContent: `วิดีโอ${i.duration ? ' · ' + LI.time(i.duration) : ''}${i.width ? ' · ' + i.width + '×' + i.height : ''}` }),
        el('span', { textContent: 'TAKE = เริ่มเล่น' }));
    }
    $('takeBtn').disabled = !i || !S.connected;
    $('editBtn').disabled = !i;
    renderSegs();
  }
  function previewPage(d) {
    const i = byId(S.selectedId); if (!i) return;
    S.pvPage = Math.max(1, Math.min(i.pages || 9999, S.pvPage + d));
    renderPreview();
    send({ type: 'preload', itemId: i.id, page: S.pvPage });
  }

  // ---------- on air ----------
  function renderAir() {
    const entries = LI.LAYERS.filter((l) => S.layers[l]).map((l) => ({ layer: l, e: S.layers[l] }));
    const stage = $('airStage');
    drawStage(stage, entries);
    stage.classList.toggle('on', entries.length > 0);
    stage.querySelector('.stage-empty').hidden = entries.length > 0;
    $('airList').replaceChildren(...entries.map(({ layer, e }) => {
      const k = kindOf(e);
      const ctl = [];
      if (k === 'pdf') {
        ctl.push(
          el('button', { type: 'button', className: 'ctl', textContent: '◀', 'aria-label': 'หน้าก่อนหน้า', onclick: () => turnPage(layer, -1) }),
          el('span', { className: 'num', textContent: `${e.page || 1} / ${e.pages || '?'}` }),
          el('button', { type: 'button', className: 'ctl', textContent: '▶', 'aria-label': 'หน้าถัดไป', onclick: () => turnPage(layer, 1) }));
      } else if (k === 'video') {
        ctl.push(
          el('button', { type: 'button', className: 'ctl', textContent: e.playing ? '❚❚' : '▶', 'aria-label': e.playing ? 'หยุดชั่วคราว' : 'เล่น', onclick: () => send({ type: 'video', layer, action: e.playing ? 'pause' : 'play' }) }),
          el('span', { className: 'num vtime', dataset: { layer } }),
          el('button', { type: 'button', className: 'ctl', textContent: 'เริ่มใหม่', onclick: () => send({ type: 'video', layer, action: 'seek', position: 0 }) }),
          el('button', { type: 'button', className: 'ctl', textContent: e.muted ? 'เปิดเสียง' : 'ปิดเสียง', onclick: () => send({ type: 'video', layer, action: 'sound', volume: e.volume ?? 1, muted: !e.muted }) }));
      }
      return el('li', {},
        el('span', { className: 'lname', textContent: LI.LAYER_NAMES[layer] }),
        el('span', { className: 'iname', textContent: e.name }),
        ...ctl,
        el('span', { className: 'timer', dataset: { hideAt: k === 'video' ? '' : e.hideAt || '' } }),
        el('button', { type: 'button', textContent: 'ออก', 'aria-label': 'เอา ' + e.name + ' ออกจากจอ', onclick: () => send({ type: 'clear', layer }) }));
    }));
    tickTimers();
  }
  function tickTimers() {
    document.querySelectorAll('.timer').forEach((t) => {
      const at = t.dataset.hideAt; if (!at) { t.textContent = ''; return; }
      t.textContent = 'ซ่อนใน ' + Math.max(0, Math.ceil((Date.parse(at) - Date.now()) / 1000)) + ' วิ';
    });
    document.querySelectorAll('.vtime').forEach((t) => {
      const e = S.layers[t.dataset.layer]; if (!e) return;
      t.textContent = LI.time(LI.videoTime(e, S.offset)) + (e.duration ? ' / ' + LI.time(e.duration) : '');
    });
  }
  setInterval(tickTimers, 500);
  function turnPage(layer, d) {
    const e = S.layers[layer]; if (!e) return;
    const page = Math.max(1, Math.min(e.pages || 9999, (e.page || 1) + d));
    if (page !== e.page) send({ type: 'page', layer, page });
  }
  // the PDF / video on air that the arrow keys and Space act on: the full screen one first
  const onAir = (k) => ['full', 'lower', 'corner', 'logo'].find((l) => S.layers[l] && kindOf(S.layers[l]) === k);

  // ---------- controls ----------
  function seg(container, options, current, onPick) {
    $(container).replaceChildren(...options.map(([id, label]) => el('button', {
      type: 'button', className: current === id ? 'on' : '', textContent: label, 'aria-pressed': String(current === id), onclick: () => onPick(id),
    })));
  }
  function renderSegs() {
    seg('layerSeg', LI.LAYERS.map((l) => [l, LI.LAYER_NAMES[l]]), S.layer, (id) => { S.layer = id; S.layerTouched = true; renderPreview(); });
    seg('transSeg', [['cut', 'Cut'], ['fade', 'Fade']], S.transition, (id) => { S.transition = id; renderSegs(); });
    const sel = byId(S.selectedId);
    if (sel && kindOf(sel) === 'video') {
      $('hideLabel').textContent = 'เมื่อเล่นจบ';
      seg('hideSeg', [['hide', 'ซ่อน'], ['hold', 'ค้างท้าย'], ['loop', 'วนซ้ำ']], S.endMode, (id) => { S.endMode = id; renderSegs(); });
    } else {
      $('hideLabel').textContent = 'ซ่อนอัตโนมัติ';
      seg('hideSeg', [[0, 'ค้าง'], [5, '5 วิ'], [8, '8 วิ'], [15, '15 วิ']], S.hide, (id) => { S.hide = id; renderSegs(); });
    }
    $('clearBtn').textContent = 'CLEAR ' + LI.LAYER_NAMES[S.layer];
  }
  function renderOutputs() {
    const pills = [el('span', { className: 'pill' }, el('span', { className: 'dot' + (S.connected ? '' : ' off') }), S.connected ? 'เซิร์ฟเวอร์' : 'ขาดการเชื่อมต่อ')];
    for (const o of S.outputs) pills.push(el('span', { className: 'pill' }, el('span', { className: 'dot' + (o.online ? '' : ' off') }), o.id));
    if (S.connected && !S.outputs.length) pills.push(el('span', { className: 'pill' }, el('span', { className: 'dot off' }), 'ยังไม่มี Output'));
    $('outputs').replaceChildren(...pills);
  }

  function select(id) {
    if (S.selectedId !== id) S.pvPage = 1;
    S.selectedId = id;
    const i = byId(id);
    if (i && !S.layerTouched) S.layer = i.defaultLayer;
    S.layerTouched = false;
    renderGrid(); renderPreview();
    send({ type: 'preload', itemId: id, page: S.pvPage });
  }
  function take() {
    const i = byId(S.selectedId); if (!i) return;
    const m = { type: 'take', itemId: i.id, layer: S.layer, transition: S.transition, autoHideSec: S.hide, page: S.pvPage, endMode: S.endMode, autoPlay: true };
    if (!send(m)) toast('ยังไม่ได้เชื่อมต่อเซิร์ฟเวอร์', true);
  }

  // ---------- realtime ----------
  let conn;
  function send(m) { return conn ? conn.send(m) : false; }
  function startSocket() {
    conn = LI.connect('role=control&pin=' + encodeURIComponent(pin), (m) => {
      if (m.type === 'state') { if (m.serverNow) S.offset = m.serverNow - Date.now(); S.layers = m.layers; renderAir(); renderGrid(); }
      else if (m.type === 'outputs') { S.outputs = m.outputs; renderOutputs(); }
      else if (m.type === 'error') toast(m.message, true);
    }, (ok) => { S.connected = ok; renderOutputs(); renderPreview(); });
  }

  // ---------- upload ----------
  const ACCEPT = /^(image\/(png|jpeg|gif|webp)|application\/pdf|video\/(mp4|quicktime|webm))$/;
  const accepted = (f) => ACCEPT.test(f.type) || /\.(pptx|key|mp4|mov|m4v|webm|pdf)$/i.test(f.name);
  function sendFile(f, onProgress) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('POST', '/api/media');
      x.setRequestHeader('Content-Type', f.type || 'application/octet-stream');
      x.setRequestHeader('X-Filename', encodeURIComponent(f.name));
      x.setRequestHeader('X-Pin', pin);
      x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      x.onload = () => {
        let body = {}; try { body = JSON.parse(x.responseText); } catch { /* empty */ }
        if (x.status >= 200 && x.status < 300) resolve(body); else reject(new Error(body.error || 'อัปโหลดไม่สำเร็จ'));
      };
      x.onerror = () => reject(new Error('อัปโหลดไม่สำเร็จ'));
      x.send(f);
    });
  }
  async function upload(files) {
    files = [...files];
    const skip = files.filter((f) => !accepted(f));
    files = files.filter(accepted);
    if (skip.length) toast('ข้ามไฟล์ที่ไม่รองรับ: ' + skip.map((f) => f.name).join(', '), true);
    if (!files.length) return;
    const bar = $('upProgress'); bar.hidden = false;
    let done = 0, last;
    for (const f of files) {
      if (/\.pptx$/i.test(f.name)) toast('กำลังแปลงสไลด์ ' + f.name + ' … อาจใช้เวลาสักครู่', false, 8000);
      try {
        last = await sendFile(f, (p) => { bar.firstElementChild.style.width = ((done + p) / files.length * 100) + '%'; });
        upsert(last);
        renderLibrary();
        enrich(last);
      } catch (e) { toast(f.name + ': ' + e.message, true, 6000); }
      bar.firstElementChild.style.width = (++done / files.length * 100) + '%';
    }
    setTimeout(() => { bar.hidden = true; bar.firstElementChild.style.width = '0'; }, 400);
    if (last) { select(last.id); toast(`อัปโหลดแล้ว ${done} ไฟล์`); }
  }

  // PDFs and videos: count pages / measure length and make a thumbnail, in this browser.
  const enriching = new Set();
  const toBlob = (c) => new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
  async function postThumb(item, canvas) {
    const blob = await toBlob(canvas);
    if (!blob) return item;
    return api('/api/media/' + item.id + '/thumb', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
  }
  async function enrich(item) {
    const k = kindOf(item);
    if ((k !== 'pdf' && k !== 'video') || enriching.has(item.id)) return;
    enriching.add(item.id);
    try {
      let patch;
      let canvas;
      if (k === 'pdf') {
        const doc = await LI.pdf(item.src);
        patch = { pages: doc.numPages };
        canvas = await LI.pageCanvas(item.src, 1, 480, 270);
      } else {
        const v = el('video', { muted: true, preload: 'auto', playsInline: true, src: item.src });
        await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('เปิดวิดีโอนี้ไม่ได้ — ลองแปลงเป็น MP4 (H.264)')); });
        patch = { duration: v.duration || 0, width: v.videoWidth, height: v.videoHeight };
        v.currentTime = Math.min(1, (v.duration || 2) / 2);
        await new Promise((res) => { v.onseeked = res; setTimeout(res, 3000); });
        canvas = el('canvas', { width: 480, height: 270 });
        const s = Math.min(480 / (v.videoWidth || 480), 270 / (v.videoHeight || 270));
        const w = (v.videoWidth || 480) * s, h = (v.videoHeight || 270) * s;
        canvas.getContext('2d').drawImage(v, (480 - w) / 2, (270 - h) / 2, w, h);
        v.removeAttribute('src'); v.load();
      }
      let upd = await api('/api/media/' + item.id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
      try { upd = await postThumb(upd, canvas); } catch { /* keep without a thumbnail */ }
      upsert(upd);
      renderLibrary(); if (S.selectedId === upd.id) renderPreview();
    } catch (e) {
      toast(item.name + ': ' + (e.message || 'อ่านไฟล์ไม่ได้'), true, 6000);
    } finally { enriching.delete(item.id); }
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
    const k = kindOf(i);
    $('edInfo').textContent = k === 'pdf' ? `PDF · ${i.pages || '?'} หน้า${i.fromSlides ? ' · แปลงจาก PowerPoint' : ''}`
      : k === 'video' ? `วิดีโอ · ${i.duration ? LI.time(i.duration) : '?'} · ${i.width}×${i.height}`
      : `${i.width}×${i.height} · ${i.hasAlpha ? 'มีพื้นหลังโปร่งใส' : 'ไม่มีพื้นหลังโปร่งใส'}`;
    $('editDlg').showModal();
  };
  $('editDlg').addEventListener('close', async () => {
    if ($('editDlg').returnValue !== 'save') return;
    try {
      const upd = await api('/api/media/' + S.selectedId, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: $('edName').value.trim(), tags: $('edTags').value.split(','), defaultLayer: $('edLayer').value }) });
      upsert(upd);
      renderLibrary(); renderPreview(); toast('บันทึกแล้ว');
    } catch (e) { toast(e.message, true); }
  });
  // two-step delete: works in every window, with no browser confirm() box
  let armed = false;
  const disarm = () => { armed = false; $('edDelete').textContent = 'ลบไฟล์'; };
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
  // presenter clickers send PageDown / PageUp or the arrow keys
  const NEXT = ['ArrowRight', 'ArrowDown', 'PageDown'], PREV = ['ArrowLeft', 'ArrowUp', 'PageUp'];
  addEventListener('keydown', (e) => {
    if ($('editDlg').open || typing(e)) return;
    const d = NEXT.includes(e.key) ? 1 : PREV.includes(e.key) ? -1 : 0;
    if (d) {
      const layer = onAir('pdf');
      if (layer) turnPage(layer, d);
      else if (byId(S.selectedId) && kindOf(byId(S.selectedId)) === 'pdf') previewPage(d);
      else return;
      e.preventDefault();
    } else if (e.key === ' ') {
      const layer = onAir('video'); if (!layer) return;
      e.preventDefault();
      send({ type: 'video', layer, action: S.layers[layer].playing ? 'pause' : 'play' });
    } else if (e.key === '/') { e.preventDefault(); $('q').focus(); }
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
    renderLibrary(); renderPreview(); renderAir(); renderOutputs();
    startSocket();
    // finish files whose pages / length were not read yet (e.g. slides converted on the server)
    for (const i of S.items) if ((kindOf(i) === 'pdf' && !i.pages) || (kindOf(i) === 'video' && !i.duration)) await enrich(i);
  })();
})();

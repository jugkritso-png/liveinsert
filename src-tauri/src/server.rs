// LiveInsert server, built into the app: HTTP + WebSocket on the LAN so OBS / vMix
// can load the Output page, plus the media library (images, PDFs, slides, videos) and the on-air state.
// Mirrors ../../server.js (the Node.js version); keep the two in step.
use std::collections::HashMap;
use std::io::{Read, Write};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use axum::extract::ConnectInfo;
use axum::{
    body::{Body, Bytes},
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, Path, Query, State,
    },
    http::{header, HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
    Json, Router,
};
use chrono::{DateTime, SecondsFormat, Utc};
use futures_util::{SinkExt, StreamExt};
use rust_embed::RustEmbed;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;
use tokio::sync::broadcast;
use tower_http::services::ServeDir;

const LAYERS: [&str; 4] = ["full", "lower", "corner", "logo"];
const END_MODES: [&str; 3] = ["hide", "hold", "loop"];
const MAX_UPLOAD: u64 = 4 * 1024 * 1024 * 1024; // videos can be large

#[derive(RustEmbed)]
#[folder = "../public/"]
struct Assets;

fn default_kind() -> String { "image".into() }

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Media {
    id: String,
    name: String,
    #[serde(default = "default_kind")]
    kind: String,
    src: String,
    mime: String,
    #[serde(default)]
    width: u32,
    #[serde(default)]
    height: u32,
    #[serde(default)]
    has_alpha: bool,
    default_layer: String,
    #[serde(default)]
    tags: Vec<String>,
    created_at: String,
    #[serde(default)]
    pages: u32,
    #[serde(default)]
    duration: f64,
    #[serde(default)]
    thumb: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    from_slides: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Entry {
    item_id: String,
    name: String,
    kind: String,
    src: String,
    thumb: Option<String>,
    width: u32,
    height: u32,
    has_alpha: bool,
    transition: String,
    hide_at: Option<String>,
    // PDF
    pages: u32,
    page: u32,
    // video
    duration: f64,
    position: f64,
    started_at: i64,
    playing: bool,
    end_mode: String,
    volume: f64,
    muted: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Layers {
    full: Option<Entry>,
    lower: Option<Entry>,
    corner: Option<Entry>,
    logo: Option<Entry>,
}

impl Layers {
    fn get(&self, layer: &str) -> Option<Entry> {
        match layer {
            "full" => self.full.clone(),
            "lower" => self.lower.clone(),
            "corner" => self.corner.clone(),
            "logo" => self.logo.clone(),
            _ => None,
        }
    }
    fn set(&mut self, layer: &str, entry: Option<Entry>) {
        match layer {
            "full" => self.full = entry,
            "lower" => self.lower = entry,
            "corner" => self.corner = entry,
            "logo" => self.logo = entry,
            _ => {}
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct OnAir {
    seq: u64,
    layers: Layers,
}

struct Client {
    role: String,
    id: String,
    last_seen: Instant,
}

struct Inner {
    media: Vec<Media>,
    onair: OnAir,
}

pub struct Shared {
    data_dir: PathBuf,
    media_dir: PathBuf,
    tmp_dir: PathBuf,
    pin: String,
    port: u16,
    inner: Mutex<Inner>,
    tx: broadcast::Sender<String>,
    clients: Mutex<HashMap<u64, Client>>,
    next_client: AtomicU64,
}

pub type App = Arc<Shared>;

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}
fn iso_at(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms).unwrap_or_else(Utc::now).to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn clamp(v: Option<f64>, lo: f64, hi: f64, dflt: f64) -> f64 {
    match v { Some(n) if n.is_finite() => n.max(lo).min(hi), _ => dflt }
}

pub fn lan_addresses() -> Vec<String> {
    if_addrs::get_if_addrs()
        .map(|list| {
            list.into_iter()
                .filter(|i| !i.is_loopback() && i.ip().is_ipv4())
                .map(|i| i.ip().to_string())
                .collect()
        })
        .unwrap_or_default()
}

pub fn output_link(port: u16) -> String {
    let host = lan_addresses().into_iter().next().unwrap_or_else(|| "localhost".into());
    format!("http://{host}:{port}/output?id=out-1")
}

// ---------- file inspection ----------
struct FileInfo {
    kind: &'static str,
    mime: &'static str,
    width: u32,
    height: u32,
    alpha: bool,
}

fn find(buf: &[u8], pat: &[u8]) -> Option<usize> {
    buf.windows(pat.len()).position(|w| w == pat)
}
fn u16be(b: &[u8], i: usize) -> u32 { ((b[i] as u32) << 8) | b[i + 1] as u32 }
fn u16le(b: &[u8], i: usize) -> u32 { (b[i] as u32) | ((b[i + 1] as u32) << 8) }
fn u24le(b: &[u8], i: usize) -> u32 { (b[i] as u32) | ((b[i + 1] as u32) << 8) | ((b[i + 2] as u32) << 16) }
fn u32be(b: &[u8], i: usize) -> u32 { (u16be(b, i) << 16) | u16be(b, i + 2) }
fn u32le(b: &[u8], i: usize) -> u32 { u16le(b, i) | (u16le(b, i + 2) << 16) }

fn image(mime: &'static str, width: u32, height: u32, alpha: bool) -> Option<FileInfo> {
    Some(FileInfo { kind: "image", mime, width, height, alpha })
}
fn other(kind: &'static str, mime: &'static str) -> Option<FileInfo> {
    Some(FileInfo { kind, mime, width: 0, height: 0, alpha: false })
}

fn inspect_image(b: &[u8]) -> Option<FileInfo> {
    if b.len() > 26 && b[..4] == [0x89, 0x50, 0x4e, 0x47] {
        let ct = b[25];
        let has_trns = match (find(b, b"tRNS"), find(b, b"IDAT")) {
            (Some(t), Some(d)) => t < d,
            (Some(_), None) => true,
            _ => false,
        };
        return image("image/png", u32be(b, 16), u32be(b, 20), ct == 4 || ct == 6 || has_trns);
    }
    if b.len() > 10 && &b[..3] == b"GIF" {
        return image("image/gif", u16le(b, 6), u16le(b, 8), true);
    }
    if b.len() > 30 && &b[..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        match &b[12..16] {
            b"VP8X" => return image("image/webp", 1 + u24le(b, 24), 1 + u24le(b, 27), b[20] & 0x10 != 0),
            b"VP8L" => {
                let v = u32le(b, 21);
                return image("image/webp", (v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1, (v >> 28) & 1 == 1);
            }
            b"VP8 " => return image("image/webp", u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff, false),
            _ => {}
        }
    }
    if b.len() > 4 && b[0] == 0xff && b[1] == 0xd8 {
        let mut i = 2;
        while i + 9 < b.len() {
            if b[i] != 0xff { i += 1; continue; }
            let m = b[i + 1];
            if (0xc0..=0xcf).contains(&m) && m != 0xc4 && m != 0xc8 && m != 0xcc {
                return image("image/jpeg", u16be(b, i + 7), u16be(b, i + 5), false);
            }
            i += 2 + u16be(b, i + 2) as usize;
        }
        return image("image/jpeg", 0, 0, false);
    }
    None
}

/// What kind of file is this? `head` is the first bytes, `ext` the original extension (".pptx").
fn inspect_file(head: &[u8], ext: &str) -> Option<FileInfo> {
    if let Some(i) = inspect_image(head) { return Some(i); }
    if head.starts_with(b"%PDF-") { return other("pdf", "application/pdf"); }
    if head.len() > 12 && &head[4..8] == b"ftyp" {
        let mov = &head[8..12] == b"qt  " || ext == ".mov";
        return other("video", if mov { "video/quicktime" } else { "video/mp4" });
    }
    if head.len() > 4 && head[..4] == [0x1a, 0x45, 0xdf, 0xa3] { return other("video", "video/webm"); }
    if head.starts_with(b"PK\x03\x04") {
        if ext == ".key" || find(head, b"Index/").is_some() { return other("keynote", ""); }
        if ext == ".pptx" || find(head, b"ppt/").is_some() { return other("pptx", ""); }
    }
    None
}

fn ext_of(mime: &str) -> &'static str {
    match mime {
        "image/png" => ".png",
        "image/gif" => ".gif",
        "image/webp" => ".webp",
        "application/pdf" => ".pdf",
        "video/mp4" => ".mp4",
        "video/quicktime" => ".mov",
        "video/webm" => ".webm",
        _ => ".jpg",
    }
}

// ---------- PowerPoint → PDF with LibreOffice, when it is installed ----------
fn find_soffice() -> Option<PathBuf> {
    if cfg!(any(target_os = "android", target_os = "ios")) { return None; }
    let mut list: Vec<PathBuf> = Vec::new();
    if let Some(p) = std::env::var_os("SOFFICE") { list.push(p.into()); }
    for p in [
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
        "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
        "/usr/bin/soffice", "/usr/local/bin/soffice", "/opt/homebrew/bin/soffice", "/snap/bin/libreoffice",
    ] {
        list.push(p.into());
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            list.push(dir.join(if cfg!(windows) { "soffice.exe" } else { "soffice" }));
        }
    }
    list.into_iter().find(|p| p.is_file())
}

async fn convert_to_pdf(soffice: PathBuf, input: PathBuf, out_dir: PathBuf) -> Result<PathBuf, String> {
    let mut child = tokio::process::Command::new(&soffice)
        .args(["--headless", "--norestore", "--convert-to", "pdf", "--outdir"])
        .arg(&out_dir)
        .arg(&input)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    let stem = input.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let out = out_dir.join(format!("{stem}.pdf"));
    match tokio::time::timeout(Duration::from_secs(180), child.wait()).await {
        Ok(Ok(st)) if st.success() && out.is_file() => Ok(out),
        Ok(_) => Err("แปลงไฟล์ไม่สำเร็จ".into()),
        Err(_) => Err("แปลงไฟล์นานเกินไป".into()),
    }
}

// ---------- storage ----------
fn write_json<T: Serialize>(path: PathBuf, value: &T) {
    if let Ok(text) = serde_json::to_string(value) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, text).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

fn save_media(app: &App, inner: &Inner) {
    write_json(app.data_dir.join("media.json"), &inner.media);
}

fn log_air(app: &App, e: &Entry, layer: &str, action: &str) {
    let line = json!({"at": now_iso(), "mediaId": e.item_id, "name": e.name, "layer": layer, "action": action}).to_string();
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(app.data_dir.join("air-log.ndjson")) {
        let _ = writeln!(f, "{line}");
    }
}

fn state_message(onair: &OnAir) -> String {
    json!({"type": "state", "serverNow": now_ms(), "seq": onair.seq, "layers": onair.layers}).to_string()
}

fn commit(app: &App, inner: &mut Inner) {
    inner.onair.seq += 1;
    write_json(app.data_dir.join("state.json"), &inner.onair);
    let _ = app.tx.send(state_message(&inner.onair));
}

// ---------- on-air actions ----------
fn schedule_hide(app: App, layer: String, hide_at: String) {
    let delay = DateTime::parse_from_rfc3339(&hide_at)
        .map(|t| (t.with_timezone(&Utc) - Utc::now()).num_milliseconds().max(0) as u64)
        .unwrap_or(0);
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(delay)).await;
        let mut inner = app.inner.lock().unwrap();
        if let Some(cur) = inner.onair.layers.get(&layer) {
            if cur.hide_at.as_deref() == Some(hide_at.as_str()) {
                log_air(&app, &cur, &layer, "auto_hide");
                inner.onair.layers.set(&layer, None);
                commit(&app, &mut inner);
            }
        }
    });
}

/// A playing video that should hide at its end gets a hide time.
fn video_hide_at(e: &Entry) -> Option<String> {
    if e.kind != "video" || !e.playing || e.end_mode != "hide" || e.duration <= 0.0 { return None; }
    Some(iso_at(e.started_at + ((e.duration - e.position).max(0.0) * 1000.0) as i64))
}

fn take(app: &App, m: &Value) {
    let item_id = m["itemId"].as_str().unwrap_or_default();
    let mut inner = app.inner.lock().unwrap();
    let Some(item) = inner.media.iter().find(|x| x.id == item_id).cloned() else { return };
    let mut layer = m["layer"].as_str().unwrap_or_default().to_string();
    if !LAYERS.contains(&layer.as_str()) {
        layer = item.default_layer.clone();
    }
    let mut entry = Entry {
        item_id: item.id.clone(),
        name: item.name.clone(),
        kind: item.kind.clone(),
        src: item.src.clone(),
        thumb: item.thumb.clone(),
        width: item.width,
        height: item.height,
        has_alpha: item.has_alpha,
        transition: if m["transition"].as_str() == Some("cut") { "cut".into() } else { "fade".into() },
        volume: 1.0,
        ..Default::default()
    };
    if item.kind == "pdf" {
        entry.pages = item.pages;
        let max = if item.pages > 0 { item.pages as f64 } else { 9999.0 };
        entry.page = clamp(m["page"].as_f64(), 1.0, max, 1.0).round() as u32;
    }
    if item.kind == "video" {
        entry.duration = item.duration;
        entry.started_at = now_ms();
        entry.playing = m["autoPlay"].as_bool() != Some(false);
        let end = m["endMode"].as_str().unwrap_or("hold");
        entry.end_mode = if END_MODES.contains(&end) { end.into() } else { "hold".into() };
        entry.volume = clamp(m["volume"].as_f64(), 0.0, 1.0, 1.0);
        entry.muted = m["muted"].as_bool().unwrap_or(false);
        entry.hide_at = video_hide_at(&entry);
    } else {
        let sec = m["autoHideSec"].as_f64().unwrap_or(0.0);
        if sec > 0.0 {
            entry.hide_at = Some(iso_at(now_ms() + (sec * 1000.0) as i64));
        }
    }
    inner.onair.layers.set(&layer, Some(entry.clone()));
    log_air(app, &entry, &layer, "take");
    commit(app, &mut inner);
    drop(inner);
    if let Some(h) = entry.hide_at {
        schedule_hide(app.clone(), layer, h);
    }
}

fn clear(app: &App, only: Option<&str>) {
    let mut inner = app.inner.lock().unwrap();
    let mut changed = false;
    for layer in LAYERS {
        if only.is_some_and(|o| o != layer) { continue; }
        if let Some(cur) = inner.onair.layers.get(layer) {
            log_air(app, &cur, layer, "clear");
            inner.onair.layers.set(layer, None);
            changed = true;
        }
    }
    if changed {
        commit(app, &mut inner);
    }
}

/// Turn a page of the PDF on a layer.
fn set_page(app: &App, m: &Value) {
    let layer = m["layer"].as_str().unwrap_or_default();
    let mut inner = app.inner.lock().unwrap();
    let Some(mut e) = inner.onair.layers.get(layer) else { return };
    if e.kind != "pdf" { return; }
    let max = if e.pages > 0 { e.pages as f64 } else { 9999.0 };
    let page = clamp(m["page"].as_f64(), 1.0, max, e.page as f64).round() as u32;
    if page == e.page { return; }
    e.page = page;
    inner.onair.layers.set(layer, Some(e));
    commit(app, &mut inner);
}

/// Play, pause, seek or change the sound of the video on a layer.
fn video_control(app: &App, m: &Value) {
    let layer = m["layer"].as_str().unwrap_or_default().to_string();
    let mut inner = app.inner.lock().unwrap();
    let Some(mut e) = inner.onair.layers.get(&layer) else { return };
    if e.kind != "video" { return; }
    let t = now_ms();
    let at = |e: &Entry| if e.playing { e.position + (t - e.started_at) as f64 / 1000.0 } else { e.position };
    match m["action"].as_str() {
        Some("play") if !e.playing => {
            if e.duration > 0.0 && e.position >= e.duration - 0.05 { e.position = 0.0; }
            e.playing = true;
            e.started_at = t;
        }
        Some("pause") if e.playing => {
            let now = at(&e);
            e.position = if e.duration > 0.0 { now.min(e.duration) } else { now };
            e.playing = false;
            e.started_at = t;
        }
        Some("seek") => {
            let max = if e.duration > 0.0 { e.duration } else { 1e9 };
            e.position = clamp(m["position"].as_f64(), 0.0, max, 0.0);
            e.started_at = t;
        }
        Some("sound") => {
            e.volume = clamp(m["volume"].as_f64(), 0.0, 1.0, e.volume);
            e.muted = m["muted"].as_bool().unwrap_or(false);
        }
        Some("endMode") if m["endMode"].as_str().is_some_and(|x| END_MODES.contains(&x)) => {
            if e.playing { e.position = at(&e); e.started_at = t; }
            e.end_mode = m["endMode"].as_str().unwrap_or("hold").into();
        }
        _ => return,
    }
    e.hide_at = video_hide_at(&e);
    let hide = e.hide_at.clone();
    inner.onair.layers.set(&layer, Some(e));
    commit(app, &mut inner);
    drop(inner);
    if let Some(h) = hide {
        schedule_hide(app.clone(), layer, h);
    }
}

// ---------- WebSocket ----------
async fn ws_handler(ws: WebSocketUpgrade, State(app): State<App>, Query(q): Query<HashMap<String, String>>) -> Response {
    let role = if q.get("role").map(String::as_str) == Some("output") { "output" } else { "control" };
    if role == "control" && !app.pin.is_empty() && q.get("pin") != Some(&app.pin) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let id = q.get("id").cloned().unwrap_or_else(|| role.to_string());
    let role = role.to_string();
    ws.on_upgrade(move |socket| client_loop(socket, app, role, id))
}

async fn client_loop(socket: WebSocket, app: App, role: String, id: String) {
    let cid = app.next_client.fetch_add(1, Ordering::Relaxed);
    app.clients.lock().unwrap().insert(cid, Client { role: role.clone(), id, last_seen: Instant::now() });
    let (mut sink, mut stream) = socket.split();
    let mut rx = app.tx.subscribe();
    let first = state_message(&app.inner.lock().unwrap().onair);

    let mut send_task = tokio::spawn(async move {
        if sink.send(Message::Text(first)).await.is_err() { return; }
        loop {
            match rx.recv().await {
                Ok(msg) => { if sink.send(Message::Text(msg)).await.is_err() { break; } }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
    });
    let app2 = app.clone();
    let mut recv_task = tokio::spawn(async move {
        while let Some(Ok(msg)) = stream.next().await {
            match msg {
                Message::Text(text) => on_message(&app2, cid, &role, &text),
                Message::Close(_) => break,
                _ => {}
            }
        }
    });
    tokio::select! {
        _ = &mut send_task => recv_task.abort(),
        _ = &mut recv_task => send_task.abort(),
    }
    app.clients.lock().unwrap().remove(&cid);
}

fn on_message(app: &App, cid: u64, role: &str, text: &str) {
    if let Some(c) = app.clients.lock().unwrap().get_mut(&cid) {
        c.last_seen = Instant::now();
    }
    if role != "control" { return; } // outputs are read-only
    let Ok(m) = serde_json::from_str::<Value>(text) else { return };
    match m["type"].as_str() {
        Some("take") => take(app, &m),
        Some("clear") => clear(app, m["layer"].as_str()),
        Some("clearAll") => clear(app, None),
        Some("page") => set_page(app, &m),
        Some("video") => video_control(app, &m),
        Some("preload") => {
            let item_id = m["itemId"].as_str().unwrap_or_default();
            let found = app.inner.lock().unwrap().media.iter().find(|x| x.id == item_id).map(|x| (x.src.clone(), x.kind.clone()));
            if let Some((src, kind)) = found {
                let page = m["page"].as_u64().unwrap_or(1);
                let _ = app.tx.send(json!({"type": "preload", "srcs": [src], "kind": kind, "page": page}).to_string());
            }
        }
        _ => {}
    }
}

fn outputs_message(app: &App) -> String {
    let clients = app.clients.lock().unwrap();
    let mut seen: HashMap<String, bool> = HashMap::new();
    for c in clients.values().filter(|c| c.role == "output") {
        let online = c.last_seen.elapsed() < Duration::from_secs(6);
        let e = seen.entry(c.id.clone()).or_insert(false);
        *e = *e || online;
    }
    let mut list: Vec<Value> = seen.into_iter().map(|(id, online)| json!({"id": id, "online": online})).collect();
    list.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    json!({"type": "outputs", "outputs": list}).to_string()
}

// ---------- HTTP ----------
fn json_error(code: StatusCode, msg: &str) -> Response {
    (code, Json(json!({"error": msg}))).into_response()
}

fn authed(app: &App, headers: &HeaderMap, q: &HashMap<String, String>) -> bool {
    app.pin.is_empty()
        || headers.get("x-pin").and_then(|v| v.to_str().ok()) == Some(app.pin.as_str())
        || q.get("pin") == Some(&app.pin)
}

async fn info(State(app): State<App>) -> Response {
    (
        [(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")],
        Json(json!({"pinRequired": !app.pin.is_empty(), "addresses": lan_addresses(), "port": app.port, "slides": find_soffice().is_some()})),
    )
        .into_response()
}

async fn list_media(State(app): State<App>) -> Response {
    let media = app.inner.lock().unwrap().media.clone();
    Json(media).into_response()
}

fn read_head(path: &std::path::Path, n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    let got = std::fs::File::open(path).and_then(|mut f| {
        let mut total = 0;
        loop {
            let k = f.read(&mut buf[total..])?;
            if k == 0 { break; }
            total += k;
            if total == n { break; }
        }
        Ok(total)
    });
    buf.truncate(got.unwrap_or(0));
    buf
}

async fn upload(State(app): State<App>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>, body: Body) -> Response {
    if !authed(&app, &headers, &q) { return json_error(StatusCode::UNAUTHORIZED, "ต้องใส่ PIN"); }
    let raw = headers.get("x-filename").and_then(|v| v.to_str().ok()).unwrap_or("file");
    let decoded = percent_encoding::percent_decode_str(raw).decode_utf8_lossy().to_string();
    let (stem, ext) = match decoded.rsplit_once('.') {
        Some((s, e)) => (s.to_string(), format!(".{}", e.to_lowercase())),
        None => (decoded.clone(), String::new()),
    };
    let mut name: String = stem.chars().take(120).collect();
    if name.trim().is_empty() { name = "file".into(); }
    let id: String = uuid::Uuid::new_v4().simple().to_string().chars().take(8).collect();

    // stream the body to a temporary file
    let tmp = app.tmp_dir.join(format!("{id}.upload"));
    let mut stream = body.into_data_stream();
    let saved: Result<(), String> = async {
        let mut file = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
        let mut size: u64 = 0;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| e.to_string())?;
            size += chunk.len() as u64;
            if size > MAX_UPLOAD { return Err("ไฟล์ใหญ่เกินไป".into()); }
            file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        }
        file.flush().await.map_err(|e| e.to_string())?;
        Ok(())
    }
    .await;
    if let Err(e) = saved {
        let _ = std::fs::remove_file(&tmp);
        return json_error(StatusCode::BAD_REQUEST, &e);
    }
    let bad = |code: StatusCode, msg: &str| {
        let _ = std::fs::remove_file(&tmp);
        json_error(code, msg)
    };
    let Some(mut info) = inspect_file(&read_head(&tmp, 256 * 1024), &ext) else {
        return bad(StatusCode::UNSUPPORTED_MEDIA_TYPE, "รองรับภาพ (PNG JPG GIF WebP), PDF, สไลด์ PowerPoint และวิดีโอ (MP4 MOV WebM)");
    };
    if info.kind == "keynote" {
        return bad(StatusCode::UNSUPPORTED_MEDIA_TYPE, "ไฟล์ Keynote: กรุณา Export เป็น PDF ใน Keynote ก่อน (File → Export To → PDF)");
    }
    let mut source = tmp.clone();
    let mut from_slides = false;
    if info.kind == "pptx" {
        let Some(soffice) = find_soffice() else {
            return bad(StatusCode::UNSUPPORTED_MEDIA_TYPE, "ต้องติดตั้ง LibreOffice เพื่อเปิดไฟล์ PowerPoint — หรือ Export เป็น PDF แล้วอัปโหลดแทน");
        };
        let named = app.tmp_dir.join(format!("{id}.pptx"));
        if std::fs::rename(&tmp, &named).is_err() {
            return bad(StatusCode::INTERNAL_SERVER_ERROR, "บันทึกไฟล์ไม่ได้");
        }
        let converted = convert_to_pdf(soffice, named.clone(), app.tmp_dir.clone()).await;
        let _ = std::fs::remove_file(&named);
        match converted {
            Ok(pdf) => source = pdf,
            Err(e) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, &e),
        }
        info = FileInfo { kind: "pdf", mime: "application/pdf", width: 0, height: 0, alpha: false };
        from_slides = true;
    }
    let file = format!("{id}{}", ext_of(info.mime));
    if std::fs::rename(&source, app.media_dir.join(&file)).is_err() {
        let _ = std::fs::remove_file(&source);
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "บันทึกไฟล์ไม่ได้");
    }
    let default_layer = if info.kind != "image" || !info.alpha {
        "full" // opaque images, PDFs and videos cover the screen
    } else if info.height > 0 && ((info.width as f64 / info.height as f64) - 16.0 / 9.0).abs() < 0.02 {
        "lower" // a designed full-frame graphic sits above them
    } else if info.width <= 800 && info.height <= 400 {
        "logo"
    } else {
        "lower"
    };
    let item = Media {
        id,
        name,
        kind: info.kind.into(),
        src: format!("/media/{file}"),
        mime: info.mime.into(),
        width: info.width,
        height: info.height,
        has_alpha: info.alpha,
        default_layer: default_layer.into(),
        tags: vec![],
        created_at: now_iso(),
        pages: 0,
        duration: 0.0,
        thumb: None,
        from_slides,
    };
    let mut inner = app.inner.lock().unwrap();
    inner.media.insert(0, item.clone());
    save_media(&app, &inner);
    (StatusCode::CREATED, Json(item)).into_response()
}

async fn post_thumb(State(app): State<App>, Path(id): Path<String>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>, body: Bytes) -> Response {
    if !authed(&app, &headers, &q) { return json_error(StatusCode::UNAUTHORIZED, "ต้องใส่ PIN"); }
    if body.len() > 5 * 1024 * 1024 { return json_error(StatusCode::PAYLOAD_TOO_LARGE, "too large"); }
    let Some(img) = inspect_image(&body) else { return json_error(StatusCode::UNSUPPORTED_MEDIA_TYPE, "thumbnail must be an image") };
    let file = format!("{id}-thumb{}", ext_of(img.mime));
    if !app.inner.lock().unwrap().media.iter().any(|x| x.id == id) { return json_error(StatusCode::NOT_FOUND, "not found"); }
    if std::fs::write(app.media_dir.join(&file), &body).is_err() { return json_error(StatusCode::INTERNAL_SERVER_ERROR, "บันทึกไม่ได้"); }
    let mut inner = app.inner.lock().unwrap();
    let Some(item) = inner.media.iter_mut().find(|x| x.id == id) else { return json_error(StatusCode::NOT_FOUND, "not found") };
    item.thumb = Some(format!("/media/{file}?v={:x}", now_ms()));
    let updated = item.clone();
    save_media(&app, &inner);
    Json(updated).into_response()
}

async fn patch_media(State(app): State<App>, Path(id): Path<String>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>, body: Bytes) -> Response {
    if !authed(&app, &headers, &q) { return json_error(StatusCode::UNAUTHORIZED, "ต้องใส่ PIN"); }
    let b: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let mut inner = app.inner.lock().unwrap();
    let Some(item) = inner.media.iter_mut().find(|x| x.id == id) else { return json_error(StatusCode::NOT_FOUND, "not found") };
    if let Some(n) = b["name"].as_str().filter(|n| !n.trim().is_empty()) {
        item.name = n.chars().take(120).collect();
    }
    if let Some(tags) = b["tags"].as_array() {
        let mut out: Vec<String> = Vec::new();
        for t in tags.iter().filter_map(|t| t.as_str()).map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
            if !out.contains(&t) { out.push(t); }
        }
        item.tags = out;
    }
    if let Some(l) = b["defaultLayer"].as_str().filter(|l| LAYERS.contains(l)) {
        item.default_layer = l.into();
    }
    if b["pages"].is_number() { item.pages = clamp(b["pages"].as_f64(), 0.0, 100000.0, 0.0).round() as u32; }
    if b["duration"].is_number() { item.duration = clamp(b["duration"].as_f64(), 0.0, 360000.0, 0.0); }
    if b["width"].is_number() { item.width = clamp(b["width"].as_f64(), 0.0, 100000.0, 0.0).round() as u32; }
    if b["height"].is_number() { item.height = clamp(b["height"].as_f64(), 0.0, 100000.0, 0.0).round() as u32; }
    let updated = item.clone();
    save_media(&app, &inner);
    Json(updated).into_response()
}

async fn delete_media(State(app): State<App>, Path(id): Path<String>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>) -> Response {
    if !authed(&app, &headers, &q) { return json_error(StatusCode::UNAUTHORIZED, "ต้องใส่ PIN"); }
    let mut inner = app.inner.lock().unwrap();
    let Some(pos) = inner.media.iter().position(|x| x.id == id) else { return json_error(StatusCode::NOT_FOUND, "not found") };
    if LAYERS.iter().any(|l| inner.onair.layers.get(l).is_some_and(|e| e.item_id == id)) {
        return json_error(StatusCode::CONFLICT, "ไฟล์นี้กำลังออกอากาศ — CLEAR ก่อนลบ");
    }
    let item = inner.media.remove(pos);
    save_media(&app, &inner);
    for src in [Some(item.src.clone()), item.thumb.clone()].into_iter().flatten() {
        let path = src.split('?').next().unwrap_or_default().to_string();
        if let Some(file) = path.strip_prefix("/media/") {
            let _ = std::fs::remove_file(app.media_dir.join(file));
        }
    }
    Json(json!({"ok": true})).into_response()
}

fn log_csv_text(app: &App) -> String {
    let text = std::fs::read_to_string(app.data_dir.join("air-log.ndjson")).unwrap_or_default();
    let q = |v: &Value| format!("\"{}\"", v.as_str().unwrap_or_default().replace('"', "\"\""));
    let mut out = String::from("\u{feff}เวลา,ไฟล์,เลเยอร์,การกระทำ");
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        if let Ok(r) = serde_json::from_str::<Value>(line) {
            out.push_str(&format!("\r\n{},{},{},{}", q(&r["at"]), q(&r["name"]), q(&r["layer"]), q(&r["action"])));
        }
    }
    out
}

async fn log_csv(State(app): State<App>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>) -> Response {
    if !authed(&app, &headers, &q) { return json_error(StatusCode::UNAUTHORIZED, "ต้องใส่ PIN"); }
    (
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (header::CONTENT_DISPOSITION, "attachment; filename=\"liveinsert-log.csv\""),
        ],
        log_csv_text(&app),
    )
        .into_response()
}

// Actions on this computer (open a folder or the default browser): only from the app's own window.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
async fn app_open(State(app): State<App>, ConnectInfo(addr): ConnectInfo<SocketAddr>, body: String) -> Response {
    if !addr.ip().is_loopback() { return json_error(StatusCode::FORBIDDEN, "local only"); }
    let pin = if app.pin.is_empty() { String::new() } else { format!("&pin={}", app.pin) };
    let result = match body.trim() {
        "data" => opener::open(&app.data_dir),
        "output" => opener::open(format!("http://localhost:{}/output?id=preview&checker", app.port)),
        "log" => opener::open(format!("http://localhost:{}/api/log.csv?x=1{pin}", app.port)),
        _ => return json_error(StatusCode::BAD_REQUEST, "unknown"),
    };
    match result {
        Ok(_) => Json(json!({"ok": true})).into_response(),
        Err(e) => json_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

async fn static_file(uri: Uri) -> Response {
    let path = match uri.path() {
        "/" => "index.html",
        "/output" => "output.html",
        p => p.trim_start_matches('/'),
    };
    match Assets::get(path) {
        Some(file) => {
            let mime = if path.ends_with(".mjs") {
                "text/javascript; charset=utf-8".to_string()
            } else {
                mime_guess::from_path(path).first_or_octet_stream().to_string()
            };
            ([(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "no-cache".to_string())], file.data.into_owned()).into_response()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

/// Start the server on `want_port` or the next free port. Returns the shared state and the port.
pub async fn start(data_dir: PathBuf, pin: String, want_port: u16) -> std::io::Result<(App, u16)> {
    let media_dir = data_dir.join("media");
    let tmp_dir = data_dir.join("tmp");
    std::fs::create_dir_all(&media_dir)?;
    std::fs::create_dir_all(&tmp_dir)?;
    let media: Vec<Media> = std::fs::read_to_string(data_dir.join("media.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    let onair: OnAir = std::fs::read_to_string(data_dir.join("state.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();

    let mut listener = None;
    for p in want_port..want_port.saturating_add(10) {
        if let Ok(l) = tokio::net::TcpListener::bind(("0.0.0.0", p)).await {
            listener = Some(l);
            break;
        }
    }
    let listener = listener.ok_or_else(|| std::io::Error::new(std::io::ErrorKind::AddrInUse, "ไม่มีพอร์ตว่างสำหรับเซิร์ฟเวอร์"))?;
    let port = listener.local_addr()?.port();

    let (tx, _) = broadcast::channel(256);
    let app: App = Arc::new(Shared {
        data_dir,
        media_dir: media_dir.clone(),
        tmp_dir,
        pin,
        port,
        inner: Mutex::new(Inner { media, onair }),
        tx,
        clients: Mutex::new(HashMap::new()),
        next_client: AtomicU64::new(1),
    });

    // bring back auto-hide timers saved before a restart
    {
        let mut inner = app.inner.lock().unwrap();
        let mut pending = Vec::new();
        for layer in LAYERS {
            if let Some(e) = inner.onair.layers.get(layer) {
                if let Some(h) = e.hide_at.clone() {
                    let expired = DateTime::parse_from_rfc3339(&h).map(|t| t.with_timezone(&Utc) <= Utc::now()).unwrap_or(true);
                    if expired { inner.onair.layers.set(layer, None); } else { pending.push((layer.to_string(), h)); }
                }
            }
        }
        drop(inner);
        for (layer, h) in pending { schedule_hide(app.clone(), layer, h); }
    }

    let status_app = app.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        loop {
            tick.tick().await;
            let _ = status_app.tx.send(outputs_message(&status_app));
        }
    });

    let router = Router::new()
        .route("/api/info", get(info))
        .route("/api/media", get(list_media).post(upload))
        .route("/api/media/:id", patch(patch_media).delete(delete_media))
        .route("/api/media/:id/thumb", post(post_thumb))
        .route("/api/log.csv", get(log_csv))
        .route("/ws", get(ws_handler))
        // media files with Range support, so videos can seek
        .nest_service("/media", ServeDir::new(media_dir));
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let router = router.route("/api/app/open", post(app_open));
    let router = router
        .fallback(static_file)
        .layer(DefaultBodyLimit::disable())
        .with_state(app.clone());
    tokio::spawn(async move {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let _ = axum::serve(listener, router.into_make_service_with_connect_info::<SocketAddr>()).await;
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let _ = axum::serve(listener, router).await;
    });
    Ok((app, port))
}

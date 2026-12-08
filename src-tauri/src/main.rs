// LiveInsert desktop app (Tauri): starts the built-in server and opens the control panel.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod server;

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

struct Quitting(AtomicBool);

/// Closing the app stops updates to OBS / vMix, so ask first.
fn ask_quit(app: &AppHandle) {
    let handle = app.clone();
    app.dialog()
        .message("หน้า Output ใน OBS / vMix จะค้างภาพล่าสุดไว้ และกลับมาทำงานเองเมื่อเปิดโปรแกรมใหม่")
        .title("ปิดโปรแกรมแล้ว ภาพใน OBS / vMix จะหยุดอัปเดต")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("ปิดโปรแกรม".into(), "ยกเลิก".into()))
        .show(move |confirmed| {
            if confirmed {
                handle.state::<Quitting>().0.store(true, Ordering::SeqCst);
                handle.exit(0);
            }
        });
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Quitting(AtomicBool::new(false)))
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?.join("data");
            let pin = std::env::var("PIN").unwrap_or_default();
            let wanted: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8080);
            let (_server, port) = tauri::async_runtime::block_on(server::start(data_dir, pin, wanted))?;
            let url = format!("http://localhost:{port}/?app=1");
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse::<tauri::Url>()?))
                .title(format!("LiveInsert — Output: {}", server::output_link(port)))
                .inner_size(1440.0, 900.0)
                .min_inner_size(900.0, 600.0)
                .build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if !window.state::<Quitting>().0.load(Ordering::SeqCst) {
                    api.prevent_close();
                    ask_quit(window.app_handle());
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("LiveInsert could not start");

    app.run(|handle, event| {
        if let RunEvent::ExitRequested { api, code, .. } = event {
            if code.is_none() && !handle.state::<Quitting>().0.load(Ordering::SeqCst) {
                api.prevent_exit();
                ask_quit(handle);
            }
        }
    });
}

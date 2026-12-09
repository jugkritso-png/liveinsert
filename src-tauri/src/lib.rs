// LiveInsert app (Tauri) for desktop and Android: starts the built-in server and opens a window on it.
mod server;

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tauri::{AppHandle, Manager};
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    pub struct Quitting(pub AtomicBool);

    pub fn is_quitting(app: &AppHandle) -> bool {
        app.state::<Quitting>().0.load(Ordering::SeqCst)
    }

    /// Closing the app stops updates to OBS / vMix, so ask first.
    pub fn ask_quit(app: &AppHandle) {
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
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .manage(desktop::Quitting(std::sync::atomic::AtomicBool::new(false)))
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if !desktop::is_quitting(window.app_handle()) {
                    api.prevent_close();
                    desktop::ask_quit(window.app_handle());
                }
            }
        });

    let app = builder
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?.join("data");
            let pin = std::env::var("PIN").unwrap_or_default();
            let wanted: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(8080);
            let (_server, port) = tauri::async_runtime::block_on(server::start(data_dir, pin, wanted))?;

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                let url = format!("http://localhost:{port}/?app=1");
                WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse::<tauri::Url>()?))
                    .title(format!("LiveInsert — Output: {}", server::output_link(port)))
                    .inner_size(1440.0, 900.0)
                    .min_inner_size(900.0, 600.0)
                    .build()?;
            }
            // On a phone: first choose between controlling the main computer and using this phone as the server.
            #[cfg(any(target_os = "android", target_os = "ios"))]
            {
                let url = format!("http://localhost:{port}/launch.html");
                WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url.parse::<tauri::Url>()?)).build()?;
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("LiveInsert could not start");

    app.run(|_handle, _event| {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        if let tauri::RunEvent::ExitRequested { api, code, .. } = _event {
            if code.is_none() && !desktop::is_quitting(_handle) {
                api.prevent_exit();
                desktop::ask_quit(_handle);
            }
        }
    });
}

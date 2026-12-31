mod attachment_store;
mod bridge;
mod commands;
mod desktop;
mod diag_log;
mod link_preview;
mod preview;
mod session_restore;
mod updater;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(commands::AppState::default())
        .manage(preview::PreviewState::default())
        .invoke_handler(tauri::generate_handler![
            commands::create_room,
            commands::join_room,
            commands::get_snapshot,
            commands::disconnect,
            commands::send_message,
            commands::send_image,
            commands::send_file,
            commands::pick_file,
            commands::read_image_file,
            commands::save_file,
            commands::cancel_image,
            commands::get_attachment,
            commands::open_image_preview,
            commands::get_preview_image,
            commands::close_image_preview,
            commands::send_reaction,
            commands::recall_message,
            commands::rekey_now,
            commands::send_over,
            commands::set_receipts_enabled,
            commands::send_typing,
            commands::send_presence,
            commands::send_receipt,
            commands::take_session_restore,
            link_preview::fetch_link_preview,
            link_preview::fetch_link_preview_image,
            updater::check_update,
            updater::install_update,
        ])
        .setup(|app| {
            desktop::setup(app)?;
            let log = app
                .handle()
                .path()
                .app_log_dir()
                .map_err(|error| error.to_string())
                .and_then(|dir| diag_log::init(Some(&dir)).map_err(|error| error.to_string()));
            match log {
                Ok(_) => diag_log::log_app_started(),
                // 日志初始化失败不应阻止应用启动，也没有别处可以记录。
                Err(error) => eprintln!("failed to initialize diag log: {error}"),
            }
            updater::spawn_startup_check(app.handle().clone());
            Ok(())
        })
        .on_window_event(desktop::handle_window_event)
        .run(tauri::generate_context!())
        .expect("error while running SChat");
}

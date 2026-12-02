mod attachment_store;
mod bridge;
mod commands;
mod desktop;
mod updater;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(commands::AppState::default())
        .invoke_handler(tauri::generate_handler![
            commands::create_room,
            commands::join_room,
            commands::get_snapshot,
            commands::disconnect,
            commands::send_message,
            commands::send_image,
            commands::cancel_image,
            commands::get_attachment,
            commands::send_reaction,
            commands::rekey_now,
            commands::send_over,
            updater::check_update,
            updater::install_update,
        ])
        .setup(|app| {
            desktop::setup(app)?;
            updater::spawn_startup_check(app.handle().clone());
            Ok(())
        })
        .on_window_event(desktop::handle_window_event)
        .run(tauri::generate_context!())
        .expect("error while running SChat");
}

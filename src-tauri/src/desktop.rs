use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Manager, UserAttentionType, WindowEvent,
};
use tauri_plugin_notification::NotificationExt;

const BASE_TITLE: &str = "SChat";
static UNREAD: AtomicU32 = AtomicU32::new(0);

/// 合并通知的等待窗口：窗口内到达的多条消息只弹一条系统通知（issue #22）
const TOAST_DEBOUNCE: Duration = Duration::from_millis(800);
/// 两条系统通知之间的最小间隔，避免消息集中到达时通知堆积
const TOAST_MIN_INTERVAL: Duration = Duration::from_secs(3);

#[derive(Default)]
struct ToastState {
    /// 已计数但尚未弹出的消息条数
    pending: u32,
    /// 批次中最近一位发送者
    sender: String,
    last_toast: Option<Instant>,
    timer: Option<std::thread::JoinHandle<()>>,
}

fn toast_state() -> &'static Mutex<ToastState> {
    static TOAST: OnceLock<Mutex<ToastState>> = OnceLock::new();
    TOAST.get_or_init(|| Mutex::new(ToastState::default()))
}

fn lock_toast() -> std::sync::MutexGuard<'static, ToastState> {
    toast_state()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}

/// 系统通知文案：只含发送者与条数，不含消息内容
fn toast_body(sender: &str, count: u32) -> String {
    if sender.is_empty() {
        if count <= 1 {
            "你收到一条加密消息".to_string()
        } else {
            format!("你收到 {count} 条加密消息")
        }
    } else if count <= 1 {
        format!("{sender} 发来一条加密消息")
    } else {
        format!("{sender} 发来 {count} 条加密消息")
    }
}

/// 弹出累计的系统通知。由延时线程调用，合并窗口内的消息。
fn flush_toast(app: &AppHandle) {
    let mut state = lock_toast();
    state.timer = None;
    let count = std::mem::take(&mut state.pending);
    if count == 0 {
        return;
    }
    state.last_toast = Some(Instant::now());
    let sender = state.sender.clone();
    let _ = app
        .notification()
        .builder()
        .title("SChat 新消息")
        .body(toast_body(&sender, count))
        .show();
}

pub fn setup(app: &App) -> Result<(), Box<dyn std::error::Error>> {
    // 必须先注册点击回调，之后弹出的通知才会上报点击并唤起窗口
    let handle = app.handle().clone();
    app.notification()
        .on_action(move |_performed| show_main_window(&handle))?;

    let show = MenuItem::with_id(app, "show", "显示 SChat", true, None::<&str>)?;
    let check_update = MenuItem::with_id(app, "check-update", "检查更新", true, None::<&str>)?;
    let open_log_dir = MenuItem::with_id(app, "open-log-dir", "打开日志目录", true, None::<&str>)?;
    let export_diag =
        MenuItem::with_id(app, "export-diagnostics", "导出诊断包", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&show, &check_update, &open_log_dir, &export_diag, &quit],
    )?;
    let icon = Image::from_bytes(include_bytes!("../icons/app-icon-32.png"))?;

    TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .icon_as_template(false)
        .tooltip(BASE_TITLE)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "check-update" => crate::updater::check_manually(app.clone()),
            "open-log-dir" => crate::diag_log::open_log_dir(app.clone()),
            "export-diagnostics" => crate::diag_log::spawn_export(app.clone()),
            "quit" => crate::commands::shutdown(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                } | TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

pub fn handle_window_event(window: &tauri::Window, event: &WindowEvent) {
    // 预览窗口是独立窗口：关闭时释放图片字节，不隐藏到托盘
    if window.label() == crate::preview::LABEL {
        if matches!(
            event,
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
        ) {
            crate::preview::clear(window.app_handle());
        }
        return;
    }
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = window.hide();
            // 主窗口隐藏到托盘后预览窗口不再有意义
            crate::preview::close(window.app_handle());
        }
        WindowEvent::Focused(true) => reset_notifications(window.app_handle()),
        _ => {}
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    reset_notifications(app);
}

/// 主窗口是否为系统的前台窗口；无法判断时按“在前台”处理，宁可少弹通知
fn is_foreground(window: &tauri::WebviewWindow) -> bool {
    let focused = window.is_focused().unwrap_or(true);
    #[cfg(windows)]
    {
        if focused {
            return true;
        }
        use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        match window.hwnd() {
            Ok(hwnd) => unsafe { std::ptr::eq(GetForegroundWindow(), hwnd.0) },
            Err(_) => true,
        }
    }
    #[cfg(not(windows))]
    focused
}

pub fn notify_incoming(app: &AppHandle, sender: &str) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    // WebView2 取得键盘焦点时 `is_focused()` 可能误报为未聚焦，以系统前台窗口为准判断窗口是否在最前
    if is_foreground(&window) {
        reset_notifications(app);
        return;
    }

    let unread = UNREAD.fetch_add(1, Ordering::Relaxed) + 1;
    let _ = window.set_title(&format!("{BASE_TITLE} - {unread} 条未读"));
    let _ = window.request_user_attention(Some(UserAttentionType::Informational));
    play_message_sound();

    // 未读计数、任务栏提醒和提示音每条消息都生效；系统通知按批次合并，
    // 避免窗口隐藏期间消息集中到达时通知堆积（issue #19 / #22）
    let mut state = lock_toast();
    state.pending = state.pending.saturating_add(1);
    if !sender.is_empty() {
        state.sender = sender.to_string();
    }
    if state.timer.is_some() {
        return;
    }
    let since_last = state
        .last_toast
        .map_or(TOAST_MIN_INTERVAL, |at| at.elapsed());
    let wait = if since_last >= TOAST_MIN_INTERVAL {
        TOAST_DEBOUNCE
    } else {
        TOAST_MIN_INTERVAL - since_last
    };
    let handle = app.clone();
    state.timer = Some(std::thread::spawn(move || {
        std::thread::sleep(wait);
        flush_toast(&handle);
    }));
}

/// 回到前台：清零未读并丢弃尚未弹出的通知，避免窗口恢复后集中补弹；
/// 同时清掉通知中心里已弹出的通知，它们在窗口可见后已无意义（issue #22）
fn reset_notifications(app: &AppHandle) {
    UNREAD.store(0, Ordering::Relaxed);
    let mut state = lock_toast();
    state.pending = 0;
    // 线程无法中断：清零计数后它醒来时发现无事可做，直接返回
    let _ = state.timer.take();
    clear_delivered_notifications(app);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_title(BASE_TITLE);
        let _ = window.request_user_attention(None);
    }
}

/// 清除通知中心里本应用已弹出的通知。通知以配置中的 identifier 作为 AppUserModelID 弹出，
/// 这里按同一 ID 清理，不影响其他应用。通知插件在 Windows 上不提供此能力，直接调用系统接口。
#[cfg(windows)]
fn clear_delivered_notifications(app: &AppHandle) {
    use windows::core::HSTRING;
    use windows::UI::Notifications::ToastNotificationManager;

    let app_id = HSTRING::from(app.config().identifier.as_str());
    let cleared = ToastNotificationManager::GetDefault().and_then(|manager| {
        manager.History()?.ClearWithId(&app_id)?;
        Ok(())
    });
    if let Err(error) = cleared {
        eprintln!("failed to clear delivered notifications: {error}");
    }
}

#[cfg(not(windows))]
fn clear_delivered_notifications(_app: &AppHandle) {}

#[cfg(windows)]
fn play_message_sound() {
    unsafe {
        let _ = windows_sys::Win32::System::Diagnostics::Debug::MessageBeep(0);
    }
}

#[cfg(not(windows))]
fn play_message_sound() {}

/// 应用退出前丢弃待弹出的通知，避免退出过程中再弹系统通知
pub fn discard_pending_toasts(app: &AppHandle) {
    reset_notifications(app);
}

#[cfg(test)]
mod tests {
    use super::toast_body;

    #[test]
    fn toast_body_merges_count_and_never_takes_content() {
        assert_eq!(toast_body("Alice", 1), "Alice 发来一条加密消息");
        assert_eq!(toast_body("Alice", 3), "Alice 发来 3 条加密消息");
        assert_eq!(toast_body("", 1), "你收到一条加密消息");
        assert_eq!(toast_body("", 2), "你收到 2 条加密消息");
    }
}

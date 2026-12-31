use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};

use securechat_core::diag::{emit as diag_emit, DiagLevel};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_updater::UpdaterExt;

use crate::commands::AppState;

static INSTALLING: AtomicBool = AtomicBool::new(false);

/// 推送给前端的更新状态，`kind` 取值：checking / none / available / downloading / installing / error
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    kind: &'static str,
    version: Option<String>,
    current_version: Option<String>,
    notes: Option<String>,
    progress: Option<u64>,
    message: Option<String>,
}

impl UpdateStatus {
    fn new(kind: &'static str) -> Self {
        Self {
            kind,
            ..Self::default()
        }
    }

    fn with_message(kind: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: Some(message.into()),
            ..Self::default()
        }
    }
}

fn emit(app: &AppHandle, status: UpdateStatus) {
    let _ = app.emit("update-status", status);
}

/// 识别网络类错误，追加代理设置提示，避免用户面对原始错误串不知所措。
fn friendly_error(message: impl Into<String>) -> String {
    let message = message.into();
    let lower = message.to_lowercase();
    let network_error = [
        "error sending request",
        "connection refused",
        "connection reset",
        "connection aborted",
        "timed out",
        "timeout",
        "dns error",
        "temporary failure in name resolution",
        "failed to lookup",
        "unreachable",
        "certificate",
    ]
    .iter()
    .any(|needle| lower.contains(needle));

    if network_error {
        format!("{message}\n\n无法连接更新服务器（GitHub），请检查网络或代理设置后重试。")
    } else {
        message
    }
}

/// 启动后延迟静默检查一次；开发态不检查，避免用未发布版本干扰。
pub fn spawn_startup_check(app: AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        check(&app, false).await;
    });
}

/// 托盘菜单「检查更新」入口。窗口可能正隐藏在托盘或被其它窗口遮挡，
/// 先唤起主窗口，让用户看到检查进度与结果弹窗。
pub fn check_manually(app: AppHandle) {
    crate::desktop::show_main_window(&app);
    tauri::async_runtime::spawn(async move {
        check(&app, true).await;
    });
}

#[tauri::command]
pub async fn check_update(app: AppHandle, manual: bool) {
    check(&app, manual).await;
}

async fn check(app: &AppHandle, manual: bool) {
    if manual {
        emit(app, UpdateStatus::new("checking"));
    }

    let outcome = match app.updater() {
        Ok(updater) => updater.check().await.map_err(|error| error.to_string()),
        Err(error) => Err(error.to_string()),
    };

    match outcome {
        Ok(Some(update)) => {
            let mut status = UpdateStatus::new("available");
            status.version = Some(update.version.clone());
            status.current_version = Some(update.current_version.clone());
            status.notes = update.body.clone();
            emit(app, status);
            // 发现新版本时弹窗只显示在页面内，窗口若隐藏在托盘或位于后台用户看不到，需一并唤起
            crate::desktop::show_main_window(app);
        }
        // 静默检查时无更新不打扰用户；手动检查需要给出「已是最新」的反馈
        Ok(None) => {
            if manual {
                emit(app, UpdateStatus::new("none"));
            }
        }
        Err(message) => {
            if manual {
                emit(
                    app,
                    UpdateStatus::with_message("error", friendly_error(message)),
                );
            }
        }
    }
}

#[tauri::command]
pub async fn install_update(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    match download_and_install(&app, &state).await {
        Ok(()) => Ok(()),
        Err(message) => {
            INSTALLING.store(false, Ordering::SeqCst);
            // 安装没有完成，应用不会重启：放弃恢复上下文，避免下次启动回到早已失效的房间
            crate::session_restore::clear(&app);
            let message = friendly_error(message);
            emit(&app, UpdateStatus::with_message("error", message.clone()));
            Err(message)
        }
    }
}

async fn download_and_install(app: &AppHandle, state: &AppState) -> Result<(), String> {
    let updater = app.updater().map_err(|error| error.to_string())?;
    let Some(update) = updater.check().await.map_err(|error| error.to_string())? else {
        return Err("已经是最新版本".into());
    };

    // 安装会重启应用、丢失当前会话：先把会话上下文加密落盘，重启后自动回到房间（issue #47）。
    // 保存失败不阻止升级，只是重启后需要手动进入房间
    if let Some(plan) = state.restore_plan() {
        if let Err(error) = crate::session_restore::save(app, &plan) {
            diag_emit(DiagLevel::Warn, "session_restore_save_failed", error);
        }
    }

    let mut status = UpdateStatus::new("downloading");
    status.version = Some(update.version.clone());
    status.progress = Some(0);
    emit(app, status);

    let progress_app = app.clone();
    let finish_app = app.clone();
    let downloaded = Arc::new(AtomicU64::new(0));
    let percent = Arc::new(AtomicU64::new(0));
    let chunk_counter = Arc::clone(&downloaded);
    let percent_state = Arc::clone(&percent);

    update
        .download_and_install(
            move |chunk_length: usize, total: Option<u64>| {
                let loaded = chunk_counter.fetch_add(chunk_length as u64, Ordering::Relaxed)
                    + chunk_length as u64;
                let Some(total) = total.filter(|total| *total > 0) else {
                    return;
                };
                let next = (loaded.saturating_mul(100) / total).min(100);
                if percent_state.swap(next, Ordering::Relaxed) != next {
                    let mut status = UpdateStatus::new("downloading");
                    status.progress = Some(next);
                    emit(&progress_app, status);
                }
            },
            move || emit(&finish_app, UpdateStatus::new("installing")),
        )
        .await
        .map_err(|error| error.to_string())?;

    Ok(())
}

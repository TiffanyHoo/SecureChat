//! 把核心库的诊断事件写入日志文件。日志只含异常和会话生命周期，不含任何聊天内容。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use securechat_core::diag::{self, DiagLevel};
use tauri_plugin_notification::NotificationExt;

const LOG_NAME: &str = "schat.log";
const MAX_BYTES: u64 = 1024 * 1024;
const ROTATED_NAME: &str = "schat.log.1";

static LOG_DIR: std::sync::OnceLock<Mutex<PathBuf>> = std::sync::OnceLock::new();

/// 开发构建只输出到控制台，不写日志文件：避免与正式版共用同一目录互相混杂
pub const CONSOLE_ONLY: bool = cfg!(debug_assertions);

fn log_dir() -> Option<PathBuf> {
    if CONSOLE_ONLY {
        return None;
    }
    LOG_DIR
        .get()
        .and_then(|dir| dir.lock().ok())
        .map(|dir| dir.clone())
}

/// 安装诊断回调：开发构建输出到控制台；正式构建写入日志文件并返回文件路径。
/// 超过大小上限的旧日志会被轮转为一份 `.1` 备份。
pub fn init(log_dir: Option<&Path>) -> std::io::Result<Option<PathBuf>> {
    if CONSOLE_ONLY {
        diag::set_sink(Arc::new(|level, event, message| {
            eprintln!("{} [{level}] {event}: {message}", timestamp());
        }));
        return Ok(None);
    }
    let Some(log_dir) = log_dir else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "日志目录不可用",
        ));
    };
    init_file(log_dir).map(Some)
}

fn init_file(log_dir: &Path) -> std::io::Result<PathBuf> {
    fs::create_dir_all(log_dir)?;
    let path = log_dir.join(LOG_NAME);
    let rotated = log_dir.join(ROTATED_NAME);
    if file_size(&path) >= MAX_BYTES {
        let _ = fs::remove_file(&rotated);
        fs::rename(&path, &rotated)?;
    }
    let file = OpenOptions::new().create(true).append(true).open(&path)?;
    let _ = LOG_DIR.set(Mutex::new(log_dir.to_path_buf()));
    let file = Mutex::new(file);
    diag::set_sink(Arc::new(move |level, event, message| {
        let mut file = file.lock().unwrap_or_else(|error| error.into_inner());
        let _ = writeln!(file, "{} [{level}] {event}: {message}", timestamp());
    }));
    Ok(path)
}

pub fn log_app_started() {
    diag::emit(
        DiagLevel::Info,
        "app_started",
        format!("version={}", env!("CARGO_PKG_VERSION")),
    );
}

fn file_size(path: &Path) -> u64 {
    fs::metadata(path)
        .map(|metadata| metadata.len())
        .unwrap_or(0)
}

fn toast(app: &tauri::AppHandle, body: &str) {
    let _ = app
        .notification()
        .builder()
        .title("SChat")
        .body(body)
        .show();
}

/// 在系统文件管理器中打开日志目录（issue #26）
pub fn open_log_dir(app: tauri::AppHandle) {
    let Some(dir) = log_dir() else {
        toast(
            &app,
            if CONSOLE_ONLY {
                "开发模式下日志只输出到控制台"
            } else {
                "日志目录尚未初始化"
            },
        );
        return;
    };
    let opened = std::process::Command::new("explorer.exe").arg(&dir).spawn();
    if opened.is_err() {
        toast(&app, "无法打开日志目录");
    }
}

/// 诊断包正文：环境信息加上现有日志文件。日志本身不含房间码、密钥与消息内容。
fn diagnostics_report(dir: &Path) -> String {
    let mut out = String::new();
    out.push_str("SChat diagnostics\n");
    out.push_str(&format!("version={}\n", env!("CARGO_PKG_VERSION")));
    out.push_str(&format!("os={}\n", std::env::consts::OS));
    out.push_str(&format!("arch={}\n", std::env::consts::ARCH));
    for name in [LOG_NAME, ROTATED_NAME] {
        out.push_str(&format!("\n===== {name} =====\n"));
        match fs::read_to_string(dir.join(name)) {
            Ok(content) => out.push_str(&content),
            Err(_) => out.push_str("(missing)\n"),
        }
    }
    out
}

/// 导出诊断包：合并日志为单个文本文件，保存位置由用户选择（issue #26）
pub fn spawn_export(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        use tauri_plugin_dialog::DialogExt;
        let Some(dir) = log_dir() else {
            toast(
                &app,
                if CONSOLE_ONLY {
                    "开发模式下日志只输出到控制台"
                } else {
                    "日志目录尚未初始化"
                },
            );
            return;
        };
        let Some(picked) = app
            .dialog()
            .file()
            .set_file_name("schat-diagnostics.txt")
            .blocking_save_file()
        else {
            return;
        };
        let target = match picked.into_path() {
            Ok(target) => target,
            Err(_) => {
                toast(&app, "诊断包导出失败：保存路径无效");
                return;
            }
        };
        let report = diagnostics_report(&dir);
        let saved = tauri::async_runtime::spawn_blocking(move || fs::write(target, report)).await;
        toast(
            &app,
            if saved.is_ok_and(|result| result.is_ok()) {
                "诊断包已导出"
            } else {
                "诊断包导出失败"
            },
        );
    });
}

/// UTC 时间，格式 `YYYY-MM-DDTHH:MM:SS.mmmZ`。
fn timestamp() -> String {
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let (year, month, day) = civil_from_days((elapsed.as_secs() / 86_400) as i64);
    let seconds_of_day = elapsed.as_secs() % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        seconds_of_day / 3_600,
        seconds_of_day % 3_600 / 60,
        seconds_of_day % 60,
        elapsed.subsec_millis()
    )
}

/// 将 1970-01-01 起的天数转换为公历年月日。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let day_of_era = (shifted - era * 146_097) as u64;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_pointer = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_pointer + 2) / 5 + 1) as u32;
    let month = if month_pointer < 10 {
        month_pointer + 3
    } else {
        month_pointer - 9
    } as u32;
    let year = year_of_era as i64 + era * 400;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn days_convert_to_expected_calendar_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(11_017), (2000, 3, 1));
        assert_eq!(civil_from_days(19_723), (2024, 1, 1));
    }

    #[test]
    fn oversized_log_is_rotated_and_new_log_starts_empty() {
        let dir = std::env::temp_dir().join(format!("schat-diag-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(LOG_NAME), vec![b'x'; MAX_BYTES as usize]).unwrap();
        fs::write(dir.join(format!("{LOG_NAME}.1")), b"old").unwrap();
        let path = init_file(&dir).unwrap();
        assert_eq!(file_size(&dir.join(format!("{LOG_NAME}.1"))), MAX_BYTES);
        assert_eq!(file_size(&path), 0);
        // 日志句柄由进程级回调持有，Windows 下无法删除正在写入的文件，所以不强制清理。
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn diagnostics_report_contains_logs_but_no_secrets_placeholder() {
        let dir = std::env::temp_dir().join(format!("schat-diag-report-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(LOG_NAME), "x [Info] app_started: version=t\n").unwrap();
        let report = diagnostics_report(&dir);
        assert!(report.contains("version="));
        assert!(report.contains("app_started"));
        assert!(report.contains("(missing)"), "未轮转过的日志应标注缺失");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn timestamp_is_iso_8601_utc() {
        let stamp = timestamp();
        assert_eq!(stamp.len(), 24, "{stamp}");
        assert!(stamp.ends_with('Z'), "{stamp}");
        assert!(stamp.starts_with("20"), "{stamp}");
    }
}

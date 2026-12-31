//! 升级重启后恢复会话（issue #47）：安装更新前把会话上下文（角色、房间码、显示名）加密落盘，
//! 下次启动时读取并立即删除。房间码内含 PSK，不能明文落盘：Windows 下用 DPAPI 加密，
//! 密文绑定当前用户账户，换用户或换机器都无法解密；其它平台不持久化，升级后仍需手动进入房间。

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use zeroize::Zeroizing;

const FILE_NAME: &str = "session-restore.bin";
/// 超过这个时长不再恢复：安装失败后很久才重新启动时，原房间早已失效
const MAX_AGE_MS: u64 = 60 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Host,
    Join,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorePlan {
    pub role: Role,
    pub room_code: String,
    pub display_name: String,
    pub saved_at_unix_ms: u64,
}

pub fn save(app: &AppHandle, plan: &RestorePlan) -> Result<(), String> {
    save_to(&data_dir(app), plan)
}

/// 读取并删除保存的恢复上下文；文件不存在、无法解密、已过期时返回 `None`
pub fn take(app: &AppHandle) -> Option<RestorePlan> {
    take_from(&data_dir(app))
}

/// 安装失败时放弃恢复：应用不会重启，下次启动不应回到旧房间
pub fn clear(app: &AppHandle) {
    let _ = std::fs::remove_file(data_dir(app).join(FILE_NAME));
}

fn data_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("securechat"))
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn save_to(dir: &Path, plan: &RestorePlan) -> Result<(), String> {
    // 平台不支持加密存储时不落盘，宁可升级后手动重进，也不把 PSK 明文写到磁盘
    let Some(blob) = protect(&serde_json::to_vec(plan).map_err(|error| error.to_string())?) else {
        return Ok(());
    };
    std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    let path = dir.join(FILE_NAME);
    let temp = dir.join(format!("{FILE_NAME}.tmp"));
    std::fs::write(&temp, blob).map_err(|error| error.to_string())?;
    std::fs::rename(&temp, &path).map_err(|error| error.to_string())
}

fn take_from(dir: &Path) -> Option<RestorePlan> {
    let path = dir.join(FILE_NAME);
    let Ok(blob) = std::fs::read(&path) else {
        return None;
    };
    // 无论后续是否成功，恢复上下文只消费一次
    let _ = std::fs::remove_file(&path);
    let plain = Zeroizing::new(unprotect(&blob)?);
    let plan: RestorePlan = serde_json::from_slice(&plain).ok()?;
    let age = now_unix_ms().saturating_sub(plan.saved_at_unix_ms);
    (age <= MAX_AGE_MS).then_some(plan)
}

#[cfg(windows)]
fn protect(plain: &[u8]) -> Option<Vec<u8>> {
    crypt(plain, true)
}

#[cfg(windows)]
fn unprotect(blob: &[u8]) -> Option<Vec<u8>> {
    crypt(blob, false)
}

/// 调用 DPAPI 加密或解密；返回的缓冲区由系统分配，拷贝后立即释放
#[cfg(windows)]
fn crypt(data: &[u8], encrypt: bool) -> Option<Vec<u8>> {
    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: 输入缓冲区在调用期间有效；输出缓冲区由系统分配，拷贝后用 LocalFree 释放
    let ok: BOOL = unsafe {
        if encrypt {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if ok == 0 {
        return None;
    }
    // SAFETY: 调用成功时 pbData 指向 cbData 字节的有效缓冲区
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec();
    // SAFETY: pbData 来自 CryptProtectData / CryptUnprotectData 的分配
    unsafe { LocalFree(output.pbData as _) };
    Some(bytes)
}

#[cfg(not(windows))]
fn protect(_plain: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(not(windows))]
fn unprotect(_blob: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("securechat-restore-test-{name}"))
    }

    fn plan(saved_at_unix_ms: u64) -> RestorePlan {
        RestorePlan {
            role: Role::Join,
            room_code: "SC1-room".into(),
            display_name: "阿汤".into(),
            saved_at_unix_ms,
        }
    }

    #[test]
    fn take_without_saved_plan_is_none() {
        assert!(take_from(&temp_dir("missing")).is_none());
    }

    #[test]
    fn role_serializes_as_lowercase() {
        assert_eq!(serde_json::to_string(&Role::Host).unwrap(), "\"host\"");
        assert_eq!(serde_json::to_string(&Role::Join).unwrap(), "\"join\"");
    }

    #[cfg(windows)]
    #[test]
    fn saved_plan_round_trips_once_as_ciphertext() {
        let dir = temp_dir("roundtrip");
        let saved = plan(now_unix_ms());
        save_to(&dir, &saved).unwrap();

        // 落盘的是密文，不含房间码或显示名明文
        let blob = std::fs::read(dir.join(FILE_NAME)).unwrap();
        assert!(!blob.windows(3).any(|window| window == b"SC1"));
        assert!(!blob.windows(6).any(|window| window == "阿汤".as_bytes()));

        assert_eq!(take_from(&dir), Some(saved));
        assert!(!dir.join(FILE_NAME).exists(), "读取后文件应被删除");
        assert!(take_from(&dir).is_none(), "恢复上下文只能消费一次");
    }

    #[cfg(windows)]
    #[test]
    fn stale_or_corrupted_plan_is_discarded_and_removed() {
        let stale = temp_dir("stale");
        save_to(&stale, &plan(now_unix_ms() - MAX_AGE_MS - 1)).unwrap();
        assert!(take_from(&stale).is_none());
        assert!(!stale.join(FILE_NAME).exists(), "过期上下文同样要删除");

        let corrupted = temp_dir("corrupted");
        std::fs::create_dir_all(&corrupted).unwrap();
        std::fs::write(corrupted.join(FILE_NAME), b"not a dpapi blob").unwrap();
        assert!(take_from(&corrupted).is_none());
        assert!(!corrupted.join(FILE_NAME).exists());
    }

    #[cfg(not(windows))]
    #[test]
    fn other_platforms_never_write_the_plan_to_disk() {
        let dir = temp_dir("unsupported");
        save_to(&dir, &plan(now_unix_ms())).unwrap();
        assert!(!dir.join(FILE_NAME).exists(), "无法加密时不得落盘");
        assert!(take_from(&dir).is_none());
    }
}

use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

pub const LABEL: &str = "image-preview";
const UPDATED_EVENT: &str = "preview-image-updated";

struct PreviewImage {
    uid: Option<String>,
    bytes: Vec<u8>,
}

/// 预览窗口只持有一张图片的字节副本，窗口关闭或会话结束时清空。
#[derive(Default)]
pub struct PreviewState {
    image: Mutex<Option<PreviewImage>>,
}

impl PreviewState {
    fn set(&self, uid: Option<String>, bytes: Vec<u8>) {
        *lock(&self.image) = Some(PreviewImage { uid, bytes });
    }

    fn snapshot(&self) -> Option<Vec<u8>> {
        lock(&self.image).as_ref().map(|image| image.bytes.clone())
    }

    fn matches_uid(&self, uid: &str) -> bool {
        lock(&self.image)
            .as_ref()
            .is_some_and(|image| image.uid.as_deref() == Some(uid))
    }

    fn clear(&self) {
        *lock(&self.image) = None;
    }
}

/// 写入待预览的图片并显示预览窗口；窗口已存在时复用并通知其切换内容。
pub fn open(app: &AppHandle, uid: Option<String>, bytes: Vec<u8>) -> Result<(), String> {
    app.state::<PreviewState>().set(uid, bytes);
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = app.emit_to(LABEL, UPDATED_EVENT, ());
        return Ok(());
    }
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("preview.html".into()))
        .title("图片预览")
        .inner_size(960.0, 720.0)
        .min_inner_size(320.0, 240.0)
        .center();
    match builder.build() {
        Ok(_) => Ok(()),
        Err(error) => {
            // 并发打开时另一个任务可能已先创建窗口，此时复用已有窗口
            if let Some(window) = app.get_webview_window(LABEL) {
                let _ = window.show();
                let _ = window.set_focus();
                let _ = app.emit_to(LABEL, UPDATED_EVENT, ());
                Ok(())
            } else {
                Err(error.to_string())
            }
        }
    }
}

/// 关闭预览窗口并立即释放图片字节。
pub fn close(app: &AppHandle) {
    clear(app);
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.close();
    }
}

pub fn clear(app: &AppHandle) {
    app.state::<PreviewState>().clear();
}

/// 被撤回的图片正在预览时立即关闭窗口并释放字节。
pub fn close_if_uid(app: &AppHandle, uid: &str) {
    if app.state::<PreviewState>().matches_uid(uid) {
        close(app);
    }
}

pub fn snapshot(app: &AppHandle) -> Option<Vec<u8>> {
    app.state::<PreviewState>().snapshot()
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

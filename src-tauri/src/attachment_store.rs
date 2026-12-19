use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

const MAX_PENDING_BYTES: usize = 64 * 1024 * 1024;

pub struct StoredAttachment {
    pub bytes: Vec<u8>,
    /// 通用文件在临时目录中的落盘路径；图片为 None
    pub path: Option<std::path::PathBuf>,
}

#[derive(Default)]
struct Inner {
    map: HashMap<String, StoredAttachment>,
    order: VecDeque<String>,
    total_bytes: usize,
}

#[derive(Default)]
pub struct AttachmentStore {
    inner: Mutex<Inner>,
}

impl AttachmentStore {
    pub fn insert(&self, uid: String, attachment: StoredAttachment) {
        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(mut previous) = inner.map.remove(&uid) {
            inner.total_bytes = inner.total_bytes.saturating_sub(previous.bytes.len());
            inner.order.retain(|entry| entry != &uid);
            zeroize_attachment(&mut previous);
        }
        inner.total_bytes = inner.total_bytes.saturating_add(attachment.bytes.len());
        inner.order.push_back(uid.clone());
        inner.map.insert(uid, attachment);
        while inner.total_bytes > MAX_PENDING_BYTES {
            let Some(oldest) = inner.order.pop_front() else {
                break;
            };
            if let Some(mut removed) = inner.map.remove(&oldest) {
                inner.total_bytes = inner.total_bytes.saturating_sub(removed.bytes.len());
                zeroize_attachment(&mut removed);
            }
        }
    }

    pub fn take(&self, uid: &str) -> Option<StoredAttachment> {
        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        let attachment = inner.map.remove(uid)?;
        inner.total_bytes = inner.total_bytes.saturating_sub(attachment.bytes.len());
        inner.order.retain(|entry| entry != uid);
        Some(attachment)
    }

    /// 暂存文件的落盘路径；调用方负责在保存成功后调用 [`Self::remove`]
    pub fn path(&self, uid: &str) -> Option<std::path::PathBuf> {
        self.inner
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .map
            .get(uid)
            .and_then(|attachment| attachment.path.clone())
    }

    pub fn remove(&self, uid: &str) {
        self.take(uid);
    }

    /// 释放全部暂存内容；图片明文在释放前覆写（issue #26）
    pub fn clear(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        for (_, attachment) in inner.map.iter_mut() {
            zeroize_attachment(attachment);
        }
        inner.map.clear();
        inner.order.clear();
        inner.total_bytes = 0;
    }
}

/// 覆写内存中的图片明文，避免释放后仍留在进程堆中
fn zeroize_attachment(attachment: &mut StoredAttachment) {
    use zeroize::Zeroize;
    attachment.bytes.zeroize();
}

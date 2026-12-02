use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;

const MAX_PENDING_BYTES: usize = 64 * 1024 * 1024;

pub struct StoredAttachment {
    pub bytes: Vec<u8>,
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
        if let Some(previous) = inner.map.remove(&uid) {
            inner.total_bytes = inner.total_bytes.saturating_sub(previous.bytes.len());
            inner.order.retain(|entry| entry != &uid);
        }
        inner.total_bytes = inner.total_bytes.saturating_add(attachment.bytes.len());
        inner.order.push_back(uid.clone());
        inner.map.insert(uid, attachment);
        while inner.total_bytes > MAX_PENDING_BYTES {
            let Some(oldest) = inner.order.pop_front() else {
                break;
            };
            if let Some(removed) = inner.map.remove(&oldest) {
                inner.total_bytes = inner.total_bytes.saturating_sub(removed.bytes.len());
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

    pub fn clear(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        inner.map.clear();
        inner.order.clear();
        inner.total_bytes = 0;
    }
}

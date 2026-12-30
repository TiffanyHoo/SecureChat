use std::sync::{atomic::Ordering, Arc};

use securechat_core::ConnectionEvent;
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;

use crate::attachment_store::{AttachmentStore, StoredAttachment};
use crate::{commands::EventState, desktop};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionEvent {
    session_id: u64,
    seq: u64,
    kind: &'static str,
    payload: Value,
}

pub fn spawn(
    app: AppHandle,
    session_id: u64,
    events: Arc<EventState>,
    attachments: Arc<AttachmentStore>,
    mut receiver: mpsc::UnboundedReceiver<ConnectionEvent>,
) {
    tauri::async_runtime::spawn(async move {
        while let Some(event) = receiver.recv().await {
            let seq = events.seq.fetch_add(1, Ordering::Relaxed) + 1;
            if let Some(status) = status_for(&event) {
                *events
                    .status
                    .lock()
                    .unwrap_or_else(|error| error.into_inner()) = status;
            }
            let session_ended = matches!(event, ConnectionEvent::Disconnected { .. });
            // 正在独立窗口中预览的图片被撤回时同步关闭预览
            if let ConnectionEvent::Recall { uid } = &event {
                crate::preview::close_if_uid(&app, uid);
            }
            match &event {
                ConnectionEvent::Message { from, .. } => desktop::notify_incoming(&app, from),
                ConnectionEvent::AttachmentStarted {
                    direction, from, ..
                } if direction == "inbound" => desktop::notify_incoming(&app, from),
                _ => {}
            }
            let (kind, payload) = convert(event, &attachments);
            let _ = app.emit(
                "session-event",
                SessionEvent {
                    session_id,
                    seq,
                    kind,
                    payload,
                },
            );
            if session_ended {
                crate::preview::close(&app);
            }
        }
        attachments.clear();
    });
}

fn status_for(event: &ConnectionEvent) -> Option<String> {
    match event {
        ConnectionEvent::Listening { port } => {
            Some(format!("房间已创建，正在监听端口 {port}，等待对方加入…"))
        }
        ConnectionEvent::Connecting { host, port } => Some(format!("正在连接 {host}:{port}…")),
        ConnectionEvent::Handshaking => Some("正在协商端到端加密密钥…".into()),
        ConnectionEvent::Established { .. } => Some("安全会话已建立（端到端加密）".into()),
        ConnectionEvent::Disconnected { reason } => Some(format!("已断开：{reason}")),
        _ => None,
    }
}

fn convert(event: ConnectionEvent, attachments: &AttachmentStore) -> (&'static str, Value) {
    match event {
        ConnectionEvent::Listening { .. } => (
            "state",
            state_payload("listening", "房间已创建，等待对方加入…", 0, "", None),
        ),
        ConnectionEvent::Connecting { host, port } => (
            "state",
            state_payload(
                "connecting",
                &format!("正在连接 {host}:{port}…"),
                0,
                "",
                None,
            ),
        ),
        ConnectionEvent::Handshaking => (
            "state",
            state_payload("handshaking", "正在协商端到端加密密钥…", 0, "", None),
        ),
        ConnectionEvent::Established {
            epoch,
            fingerprint,
            next_rotation_unix_ms,
        } => (
            "state",
            state_payload(
                "established",
                "安全会话已建立（端到端加密）",
                epoch,
                &fingerprint,
                Some(next_rotation_unix_ms),
            ),
        ),
        ConnectionEvent::Message {
            uid,
            from,
            content,
            timestamp_unix_ms,
            epoch: _,
            reply_to,
        } => (
            "message",
            json!({
                "uid": uid,
                "sender": from,
                "content": content,
                "sentAtUnixMs": timestamp_unix_ms,
                "replyTo": reply_to,
            }),
        ),
        ConnectionEvent::PeerName {
            name,
            supports_recall,
            supports_file,
            recall_unknown,
            supports_receipt,
            supports_typing,
            supports_presence,
            ..
        } => (
            "peer-name",
            json!({
                "name": name,
                "supportsRecall": supports_recall,
                "supportsFile": supports_file,
                "recallUnknown": recall_unknown,
                "supportsReceipt": supports_receipt,
                "supportsTyping": supports_typing,
                "supportsPresence": supports_presence,
            }),
        ),
        ConnectionEvent::Receipt { uids, kind } => {
            ("receipt", json!({ "uids": uids, "kind": kind }))
        }
        ConnectionEvent::Typing { active } => ("typing", json!({ "active": active })),
        ConnectionEvent::Presence { focused } => ("presence", json!({ "focused": focused })),
        ConnectionEvent::KeyRotated {
            epoch,
            fingerprint,
            next_rotation_unix_ms,
        } => (
            "key-rotated",
            json!({
                "epoch": epoch,
                "fingerprint": fingerprint,
                "nextRotationUnixMs": next_rotation_unix_ms,
            }),
        ),
        ConnectionEvent::Over { kind } => ("over", json!({ "kind": kind })),
        ConnectionEvent::Reaction { uid, reaction } => {
            ("reaction", json!({ "uid": uid, "reaction": reaction }))
        }
        ConnectionEvent::AttachmentStarted {
            uid,
            mime,
            size,
            chunks,
            direction,
            from,
            name,
        } => (
            "attachment-started",
            json!({
                "uid": uid,
                "mime": mime,
                "size": size,
                "chunks": chunks,
                "direction": direction,
                "from": from,
                "name": name,
            }),
        ),
        ConnectionEvent::AttachmentProgress {
            uid,
            transferred,
            total,
        } => (
            "attachment-progress",
            json!({
                "uid": uid,
                "transferred": transferred,
                "total": total,
            }),
        ),
        ConnectionEvent::AttachmentSent { uid } => ("attachment-sent", json!({ "uid": uid })),
        ConnectionEvent::AttachmentReceived {
            uid,
            mime,
            size,
            width,
            height,
            bytes,
            name,
            path,
        } => {
            let is_file = path.is_some();
            attachments.insert(uid.clone(), StoredAttachment { bytes, path });
            (
                "attachment-ready",
                json!({
                    "uid": uid,
                    "mime": mime,
                    "size": size,
                    "width": width,
                    "height": height,
                    "name": name,
                    "file": is_file,
                }),
            )
        }
        ConnectionEvent::AttachmentFailed { uid, reason } => {
            ("attachment-failed", json!({ "uid": uid, "reason": reason }))
        }
        ConnectionEvent::Recall { uid } => {
            attachments.take(&uid);
            ("recall", json!({ "uid": uid }))
        }
        ConnectionEvent::Disconnected { reason } => ("disconnected", json!({ "reason": reason })),
    }
}

fn state_payload(
    state: &'static str,
    status: &str,
    epoch: u32,
    fingerprint: &str,
    next_rotation_unix_ms: Option<i64>,
) -> Value {
    json!({
        "state": state,
        "status": status,
        "epoch": epoch,
        "fingerprint": fingerprint,
        "nextRotationUnixMs": next_rotation_unix_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> AttachmentStore {
        AttachmentStore::default()
    }

    #[test]
    fn message_event_does_not_change_shape_or_include_epoch() {
        let (kind, payload) = convert(
            ConnectionEvent::Message {
                uid: "uid-1".into(),
                from: "peer".into(),
                content: "secret".into(),
                timestamp_unix_ms: 42,
                epoch: 3,
                reply_to: None,
            },
            &store(),
        );
        assert_eq!(kind, "message");
        assert_eq!(
            payload,
            json!({"uid": "uid-1", "sender": "peer", "content": "secret", "sentAtUnixMs": 42, "replyTo": null})
        );
    }

    #[test]
    fn reply_reference_is_forwarded_to_the_frontend() {
        let (kind, payload) = convert(
            ConnectionEvent::Message {
                uid: "uid-2".into(),
                from: "peer".into(),
                content: "reply".into(),
                timestamp_unix_ms: 42,
                epoch: 3,
                reply_to: Some("uid-1".into()),
            },
            &store(),
        );
        assert_eq!(kind, "message");
        assert_eq!(payload["replyTo"], json!("uid-1"));
    }

    #[test]
    fn over_event_preserves_v1_kind() {
        let (kind, payload) = convert(
            ConnectionEvent::Over {
                kind: "request".into(),
            },
            &store(),
        );
        assert_eq!(kind, "over");
        assert_eq!(payload, json!({"kind": "request"}));
    }

    #[test]
    fn peer_name_event_forwards_recall_support() {
        let (kind, payload) = convert(
            ConnectionEvent::PeerName {
                name: "peer".into(),
                supports_recall: true,
                recall_unknown: false,
                supports_file: true,
                supports_receipt: true,
                supports_typing: true,
                supports_presence: true,
            },
            &store(),
        );
        assert_eq!(kind, "peer-name");
        assert_eq!(payload["supportsRecall"], json!(true));
        assert_eq!(payload["recallUnknown"], json!(false));
        assert_eq!(payload["supportsPresence"], json!(true));
    }

    #[test]
    fn attachment_received_is_stored_and_metadata_is_emitted() {
        let store = store();
        let (kind, payload) = convert(
            ConnectionEvent::AttachmentReceived {
                uid: "img-1".into(),
                mime: "image/png".into(),
                size: 3,
                width: 1,
                height: 2,
                bytes: vec![1, 2, 3],
                name: None,
                path: None,
            },
            &store,
        );
        assert_eq!(kind, "attachment-ready");
        assert_eq!(
            payload,
            json!({
                "uid": "img-1",
                "mime": "image/png",
                "size": 3,
                "width": 1,
                "height": 2,
                "name": null,
                "file": false,
            })
        );
        assert_eq!(store.take("img-1").unwrap().bytes, vec![1, 2, 3]);
        assert!(store.take("img-1").is_none());
    }

    #[test]
    fn received_file_keeps_its_temp_path_out_of_the_payload() {
        let store = store();
        let temp = std::env::temp_dir().join("securechat-bridge-test-file.part");
        let (kind, payload) = convert(
            ConnectionEvent::AttachmentReceived {
                uid: "file-1".into(),
                mime: "application/pdf".into(),
                size: 3,
                width: 0,
                height: 0,
                bytes: Vec::new(),
                name: Some("a.pdf".into()),
                path: Some(temp.clone()),
            },
            &store,
        );
        assert_eq!(kind, "attachment-ready");
        assert_eq!(
            payload,
            json!({
                "uid": "file-1",
                "mime": "application/pdf",
                "size": 3,
                "width": 0,
                "height": 0,
                "name": "a.pdf",
                "file": true,
            })
        );
        // 路径只留在 Rust 侧，前端拿不到，也不需要
        assert!(payload.get("path").is_none());
        assert_eq!(store.path("file-1"), Some(temp));
    }
}

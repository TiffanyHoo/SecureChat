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
        let mut session_over = false;
        while let Some(event) = receiver.recv().await {
            let seq = events.seq.fetch_add(1, Ordering::Relaxed) + 1;
            if let Some(status) = status_for(&event) {
                *events
                    .status
                    .lock()
                    .unwrap_or_else(|error| error.into_inner()) = status;
            }
            let session_ended = matches!(event, ConnectionEvent::Disconnected { .. });
            match &event {
                ConnectionEvent::Message { from, .. } => desktop::notify_incoming(&app, from),
                ConnectionEvent::AttachmentStarted {
                    direction, from, ..
                } if direction == "inbound" => desktop::notify_incoming(&app, from),
                ConnectionEvent::Established { .. } => {
                    desktop::notify_connection(&app, "安全会话已建立");
                }
                ConnectionEvent::Over { .. } => session_over = true,
                ConnectionEvent::Recall { uid } => crate::preview::close_if_uid(&app, uid),
                ConnectionEvent::Disconnected { reason } if !session_over => {
                    // OVER 流程已有独立处理，避免重复打扰；本地主动断开无需提醒
                    if let Some(body) = disconnect_notify_body(reason) {
                        desktop::notify_connection(&app, &body);
                    }
                }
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

/// 本地主动断开不提醒；其余区分对方断开与异常掉线，文案不含消息内容
fn disconnect_notify_body(reason: &str) -> Option<String> {
    match reason {
        "本地主动断开"
        | "OVER 结束"
        | "应用退出"
        | "local disconnect"
        | "connection handle dropped" => None,
        "peer ended the session" => Some("对方已断开安全会话".into()),
        _ => Some(format!("连接异常断开：{reason}")),
    }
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
        } => (
            "peer-name",
            json!({ "name": name, "supportsRecall": supports_recall }),
        ),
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
        ConnectionEvent::Recall { uid } => {
            attachments.take(&uid);
            ("recall", json!({ "uid": uid }))
        }
        ConnectionEvent::AttachmentStarted {
            uid,
            mime,
            size,
            chunks,
            direction,
            from,
        } => (
            "attachment-started",
            json!({
                "uid": uid,
                "mime": mime,
                "size": size,
                "chunks": chunks,
                "direction": direction,
                "from": from,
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
        } => {
            attachments.insert(uid.clone(), StoredAttachment { bytes });
            (
                "attachment-ready",
                json!({
                    "uid": uid,
                    "mime": mime,
                    "size": size,
                    "width": width,
                    "height": height,
                }),
            )
        }
        ConnectionEvent::AttachmentFailed { uid, reason } => {
            ("attachment-failed", json!({ "uid": uid, "reason": reason }))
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
    fn recall_event_forwards_uid_and_releases_pending_attachment() {
        let attachments = store();
        attachments.insert(
            "uid-img".into(),
            StoredAttachment {
                bytes: vec![1, 2, 3],
            },
        );
        let (kind, payload) = convert(
            ConnectionEvent::Recall {
                uid: "uid-img".into(),
            },
            &attachments,
        );
        assert_eq!(kind, "recall");
        assert_eq!(payload, json!({ "uid": "uid-img" }));
        assert!(attachments.take("uid-img").is_none());
    }

    #[test]
    fn local_disconnects_do_not_notify() {
        for reason in [
            "本地主动断开",
            "OVER 结束",
            "应用退出",
            "local disconnect",
            "connection handle dropped",
        ] {
            assert!(disconnect_notify_body(reason).is_none(), "{reason}");
        }
    }

    #[test]
    fn peer_and_error_disconnects_are_distinguished() {
        assert_eq!(
            disconnect_notify_body("peer ended the session").as_deref(),
            Some("对方已断开安全会话")
        );
        assert_eq!(
            disconnect_notify_body("operation timed out: connection dead timeout").as_deref(),
            Some("连接异常断开：operation timed out: connection dead timeout")
        );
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
            },
            &store,
        );
        assert_eq!(kind, "attachment-ready");
        assert_eq!(
            payload,
            json!({"uid": "img-1", "mime": "image/png", "size": 3, "width": 1, "height": 2})
        );
        assert_eq!(store.take("img-1").unwrap().bytes, vec![1, 2, 3]);
        assert!(store.take("img-1").is_none());
    }
}

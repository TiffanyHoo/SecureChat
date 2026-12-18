use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};

use securechat_core::{
    candidate_host_ips, create_room_code, generate_psk, parse_room_code, psk_to_text, ConnState,
    SecureChatOptions, SecureConnection,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

use crate::attachment_store::AttachmentStore;
use crate::bridge;

#[derive(Default)]
pub struct AppState {
    current: Mutex<Option<Arc<Session>>>,
    next_session_id: AtomicU64,
}

pub struct Session {
    pub id: u64,
    pub connection: Arc<SecureConnection>,
    pub events: Arc<EventState>,
    pub attachments: Arc<AttachmentStore>,
}

#[derive(Default)]
pub struct EventState {
    pub seq: AtomicU64,
    pub status: Mutex<String>,
}

impl AppState {
    fn ensure_startable(&self) -> Result<(), String> {
        let current = lock(&self.current);
        if current
            .as_ref()
            .is_some_and(|session| session.connection.state() != ConnState::Closed)
        {
            return Err("当前会话尚未结束，请先断开".into());
        }
        Ok(())
    }

    fn install(&self, app: &AppHandle, session: Arc<Session>) {
        if let Some(previous) = lock(&self.current).replace(session) {
            previous.attachments.clear();
        }
        // 新会话开始时旧会话的图片预览已无意义
        crate::preview::close(app);
    }

    fn get(&self, session_id: u64) -> Result<Arc<Session>, String> {
        lock(&self.current)
            .as_ref()
            .filter(|session| session.id == session_id)
            .cloned()
            .ok_or_else(|| "会话不存在或已结束".into())
    }

    fn current(&self) -> Option<Arc<Session>> {
        lock(&self.current).clone()
    }

    fn take(&self) -> Option<Arc<Session>> {
        lock(&self.current).take()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRoomParams {
    display_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinRoomParams {
    room_code: String,
    display_name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRoomResult {
    session_id: u64,
    room_code: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinRoomResult {
    session_id: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    session_id: Option<u64>,
    seq: u64,
    state: ConnState,
    status: String,
    peer_name: String,
    peer_supports_recall: bool,
    epoch: u32,
    fingerprint: String,
    next_rotation_unix_ms: Option<i64>,
}

impl Default for SessionSnapshot {
    fn default() -> Self {
        Self {
            session_id: None,
            seq: 0,
            state: ConnState::Idle,
            status: "未连接".into(),
            peer_name: String::new(),
            peer_supports_recall: false,
            epoch: 0,
            fingerprint: String::new(),
            next_rotation_unix_ms: None,
        }
    }
}

#[tauri::command]
pub async fn create_room(
    app: AppHandle,
    state: State<'_, AppState>,
    params: CreateRoomParams,
) -> Result<CreateRoomResult, String> {
    state.ensure_startable()?;
    let host_ip = candidate_host_ips()
        .into_iter()
        .next()
        .unwrap_or_else(|| "127.0.0.1".into());
    let psk = Zeroizing::new(generate_psk());
    let psk_text = Zeroizing::new(psk_to_text(psk.as_slice()));
    let session_id = state.next_session_id.fetch_add(1, Ordering::Relaxed) + 1;
    let events = Arc::new(EventState::default());
    *lock(&events.status) = "房间已创建，正在监听端口，等待对方加入…".into();
    let (sender, receiver) = mpsc::unbounded_channel();
    // 端口传 0 由操作系统自动分配空闲端口（探测），换钥时间使用默认值。
    let connection = SecureConnection::listen(
        0,
        psk_text.as_str(),
        params.display_name,
        SecureChatOptions::default(),
        sender,
    )
    .await
    .map_err(to_message)?;
    let connection = Arc::new(connection);
    let port = connection
        .snapshot()
        .local_port
        .ok_or_else(|| "监听端口获取失败".to_string())?;
    let room_code = create_room_code(
        &host_ip,
        port,
        SecureChatOptions::default().rotation_minutes,
        psk.as_slice(),
    )
    .map_err(to_message)?;
    *lock(&events.status) = format!("房间已创建，正在监听端口 {port}，等待对方加入…");
    let attachments = Arc::new(AttachmentStore::default());
    bridge::spawn(
        app.clone(),
        session_id,
        Arc::clone(&events),
        Arc::clone(&attachments),
        receiver,
    );
    state.install(
        &app,
        Arc::new(Session {
            id: session_id,
            connection,
            events,
            attachments,
        }),
    );
    Ok(CreateRoomResult {
        session_id,
        room_code,
    })
}

#[tauri::command]
pub async fn join_room(
    app: AppHandle,
    state: State<'_, AppState>,
    params: JoinRoomParams,
) -> Result<JoinRoomResult, String> {
    state.ensure_startable()?;
    let room = parse_room_code(&params.room_code).map_err(to_message)?;
    let psk_text = Zeroizing::new(room.psk_text);
    let session_id = state.next_session_id.fetch_add(1, Ordering::Relaxed) + 1;
    let events = Arc::new(EventState::default());
    *lock(&events.status) = format!("正在连接 {}:{}…", room.host, room.port);
    let (sender, receiver) = mpsc::unbounded_channel();
    let connection = SecureConnection::connect(
        room.host,
        room.port,
        psk_text.as_str(),
        params.display_name,
        SecureChatOptions {
            rotation_minutes: room.rotation_minutes,
            ..SecureChatOptions::default()
        },
        sender,
    )
    .await
    .map_err(to_message)?;
    let connection = Arc::new(connection);
    let attachments = Arc::new(AttachmentStore::default());
    bridge::spawn(
        app.clone(),
        session_id,
        Arc::clone(&events),
        Arc::clone(&attachments),
        receiver,
    );
    state.install(
        &app,
        Arc::new(Session {
            id: session_id,
            connection,
            events,
            attachments,
        }),
    );
    Ok(JoinRoomResult { session_id })
}

#[tauri::command]
pub fn get_snapshot(state: State<'_, AppState>) -> SessionSnapshot {
    let Some(session) = state.current() else {
        return SessionSnapshot::default();
    };
    let snapshot = session.connection.snapshot();
    let status = lock(&session.events.status).clone();
    SessionSnapshot {
        session_id: Some(session.id),
        seq: session.events.seq.load(Ordering::Relaxed),
        state: snapshot.state,
        status,
        peer_name: snapshot.peer_name.unwrap_or_default(),
        peer_supports_recall: snapshot.peer_supports_recall,
        epoch: snapshot.epoch,
        fingerprint: snapshot.fingerprint,
        next_rotation_unix_ms: snapshot.next_rotation_unix_ms,
    }
}

#[tauri::command]
pub async fn disconnect(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: u64,
    reason: Option<String>,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    let result = session
        .connection
        .disconnect_with_reason(reason.unwrap_or_else(|| "本地主动断开".into()))
        .await
        .map_err(to_message);
    session.attachments.clear();
    crate::preview::close(&app);
    result
}

#[tauri::command]
pub async fn send_message(
    state: State<'_, AppState>,
    session_id: u64,
    uid: String,
    content: String,
    reply_to: Option<String>,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    let sent = match reply_to {
        Some(reply_to) => {
            if reply_to.trim().is_empty() {
                return Err("无效的引用消息标识".into());
            }
            session.connection.send_reply(uid, content, reply_to).await
        }
        None => session.connection.send_message(uid, content).await,
    };
    sent.map_err(to_message)
}

#[tauri::command]
pub async fn send_image(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("图片请求必须使用原始字节载荷".into());
    };
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    };
    let session_id: u64 = header("x-session-id")
        .ok_or_else(|| "缺少会话标识".to_string())?
        .parse()
        .map_err(|_| "无效的会话标识".to_string())?;
    let uid = header("x-uid").ok_or_else(|| "缺少图片标识".to_string())?;
    let mime = header("x-mime").ok_or_else(|| "缺少图片类型".to_string())?;
    let width = header("x-width")
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let height = header("x-height")
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let session = state.get(session_id)?;
    session
        .connection
        .send_attachment(uid, mime, width, height, bytes.clone())
        .await
        .map_err(to_message)
}

#[tauri::command]
pub async fn cancel_image(
    state: State<'_, AppState>,
    session_id: u64,
    uid: String,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    session
        .connection
        .cancel_attachment(uid)
        .await
        .map_err(to_message)
}

#[tauri::command]
pub fn get_attachment(
    state: State<'_, AppState>,
    session_id: u64,
    attachment_id: String,
) -> Result<tauri::ipc::Response, String> {
    let session = state.get(session_id)?;
    let stored = session
        .attachments
        .take(&attachment_id)
        .ok_or_else(|| "图片不存在或已释放".to_string())?;
    Ok(tauri::ipc::Response::new(stored.bytes))
}

#[tauri::command]
pub fn open_image_preview(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("预览请求必须使用原始字节载荷".into());
    };
    if bytes.is_empty() {
        return Err("图片内容为空".into());
    }
    let uid = request
        .headers()
        .get("x-uid")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    // 同步命令运行在 IPC 回调线程（Windows 下为主线程），在此直接创建窗口会让
    // 新窗口停在白屏且不响应关闭；把窗口创建挪到异步任务里执行。
    let bytes = bytes.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = crate::preview::open(&app, uid, bytes) {
            eprintln!("failed to open image preview: {error}");
        }
    });
    Ok(())
}

#[tauri::command]
pub fn get_preview_image(app: AppHandle) -> Result<tauri::ipc::Response, String> {
    let bytes = crate::preview::snapshot(&app).ok_or_else(|| "预览图片不存在".to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub fn close_image_preview(app: AppHandle) {
    crate::preview::close(&app);
}

#[tauri::command]
pub async fn send_reaction(
    state: State<'_, AppState>,
    session_id: u64,
    uid: String,
    reaction: String,
) -> Result<(), String> {
    if !matches!(reaction.as_str(), "like" | "heart" | "copythat") {
        return Err("无效的表情回应".into());
    }
    if uid.trim().is_empty() {
        return Err("无效的消息标识".into());
    }
    let session = state.get(session_id)?;
    session
        .connection
        .send_reaction(uid, reaction)
        .await
        .map_err(to_message)
}

#[tauri::command]
pub async fn recall_message(
    state: State<'_, AppState>,
    session_id: u64,
    uid: String,
) -> Result<(), String> {
    if uid.trim().is_empty() {
        return Err("无效的消息标识".into());
    }
    let session = state.get(session_id)?;
    session
        .connection
        .recall_message(uid)
        .await
        .map_err(to_message)
}

#[tauri::command]
pub async fn rekey_now(state: State<'_, AppState>, session_id: u64) -> Result<(), String> {
    let session = state.get(session_id)?;
    session.connection.rekey_now().await.map_err(to_message)
}

#[tauri::command]
pub async fn send_over(
    state: State<'_, AppState>,
    session_id: u64,
    kind: String,
) -> Result<(), String> {
    if !matches!(kind.as_str(), "request" | "accept" | "reject" | "cancel") {
        return Err("无效的 OVER 操作".into());
    }
    let session = state.get(session_id)?;
    session.connection.send_over(kind).await.map_err(to_message)
}

pub fn shutdown(app: &AppHandle) {
    let session = app.state::<AppState>().take();
    if let Some(session) = session {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = session.connection.disconnect_with_reason("应用退出").await;
            app.exit(0);
        });
    } else {
        app.exit(0);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

fn to_message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

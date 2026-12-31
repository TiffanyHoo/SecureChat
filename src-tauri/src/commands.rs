use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex,
};

use securechat_core::{
    candidate_host_ips, create_room_code, generate_psk, parse_room_code, psk_from_text,
    psk_to_text, ConnState, SecureChatOptions, SecureConnection,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

use crate::attachment_store::AttachmentStore;
use crate::bridge;
use crate::session_restore::{self, RestorePlan, Role};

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
    /// 进入房间时使用的显示名与房间码（创建方为生成的房间码，加入方为对方提供的房间码），
    /// 供安装更新前保存恢复上下文（issue #47）
    pub display_name: String,
    pub room_code: Zeroizing<String>,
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

    /// 升级前保存的恢复上下文（issue #47）：仅会话仍在进行中时提供。
    /// 创建方在监听端口，`local_port` 非空；加入方主动连接，`local_port` 为空。
    pub(crate) fn restore_plan(&self) -> Option<RestorePlan> {
        let session = self.current()?;
        if matches!(
            session.connection.state(),
            ConnState::Idle | ConnState::Closed
        ) {
            return None;
        }
        let role = if session.connection.local_port().is_some() {
            Role::Host
        } else {
            Role::Join
        };
        Some(RestorePlan {
            role,
            room_code: session.room_code.to_string(),
            display_name: session.display_name.clone(),
            saved_at_unix_ms: unix_ms_now(),
        })
    }
}

fn unix_ms_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRoomParams {
    display_name: String,
    /// 升级重启后恢复原房间（issue #47）：按该房间码在同一端口用同一 PSK 重新监听
    #[serde(default)]
    restore_room_code: Option<String>,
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
    peer_recall_unknown: bool,
    peer_supports_receipt: bool,
    peer_supports_typing: bool,
    peer_supports_presence: bool,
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
            peer_recall_unknown: false,
            peer_supports_receipt: false,
            peer_supports_typing: false,
            peer_supports_presence: false,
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
    // 恢复升级前的房间（issue #47）：沿用原房间码的端口、换钥周期与 PSK，
    // 重新监听后房间码保持不变，对方凭原房间码即可重新加入；新建房间则由系统分配端口
    let (psk, port, rotation_minutes) = match &params.restore_room_code {
        Some(code) => {
            let room = parse_room_code(code).map_err(to_message)?;
            let psk = psk_from_text(&room.psk_text).map_err(to_message)?;
            (Zeroizing::new(psk), room.port, room.rotation_minutes)
        }
        None => (
            Zeroizing::new(generate_psk()),
            0,
            SecureChatOptions::default().rotation_minutes,
        ),
    };
    let psk_text = Zeroizing::new(psk_to_text(psk.as_slice()));
    let session_id = state.next_session_id.fetch_add(1, Ordering::Relaxed) + 1;
    let events = Arc::new(EventState::default());
    *lock(&events.status) = "房间已创建，正在监听端口，等待对方加入…".into();
    let (sender, receiver) = mpsc::unbounded_channel();
    let connection = SecureConnection::listen(
        port,
        psk_text.as_str(),
        params.display_name.clone(),
        SecureChatOptions {
            rotation_minutes,
            ..SecureChatOptions::default()
        },
        sender,
    )
    .await
    .map_err(to_message)?;
    let connection = Arc::new(connection);
    let port = connection
        .snapshot()
        .local_port
        .ok_or_else(|| "监听端口获取失败".to_string())?;
    let room_code =
        create_room_code(&host_ip, port, rotation_minutes, psk.as_slice()).map_err(to_message)?;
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
            display_name: params.display_name,
            room_code: Zeroizing::new(room_code.clone()),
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
        params.display_name.clone(),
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
            display_name: params.display_name,
            room_code: Zeroizing::new(params.room_code.trim().to_owned()),
        }),
    );
    Ok(JoinRoomResult { session_id })
}

/// 升级重启后取出恢复上下文（issue #47）；取出即删除，只会返回一次
#[tauri::command]
pub fn take_session_restore(app: AppHandle) -> Option<RestorePlan> {
    session_restore::take(&app)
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
        peer_recall_unknown: snapshot.peer_recall_unknown,
        peer_supports_receipt: snapshot.peer_supports_receipt,
        peer_supports_typing: snapshot.peer_supports_typing,
        peer_supports_presence: snapshot.peer_supports_presence,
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

#[derive(serde::Serialize)]
pub struct PickedFile {
    pub path: String,
    pub name: String,
    pub size: u64,
}

/// 通过系统对话框选择一个本地文件；返回真实路径，内容后续由核心层按分片读盘
#[tauri::command]
pub async fn pick_file(app: AppHandle) -> Result<Option<PickedFile>, String> {
    use tauri_plugin_dialog::DialogExt;
    // blocking_* 不能在主线程调用；异步命令运行在运行时线程上
    let Some(picked) = app
        .dialog()
        .file()
        .set_title("选择要发送的图片或文件")
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|error| error.to_string())?;
    let metadata = std::fs::metadata(&path).map_err(|error| format!("无法读取文件：{error}"))?;
    if !metadata.is_file() {
        return Err("请选择文件".into());
    }
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .map(securechat_core::attachment::sanitize_file_name)
        .filter(|name| securechat_core::attachment::is_valid_file_name(name))
        .ok_or_else(|| "文件名无效".to_string())?;
    Ok(Some(PickedFile {
        path: path.to_string_lossy().into_owned(),
        name: name.to_string(),
        size: metadata.len(),
    }))
}

/// 读取所选图片的内容，供前端预览并按图片通道发送。
/// 仅接受不超过单条附件上限的常见图片格式，其它路径一律拒绝。
#[tauri::command]
pub fn read_image_file(path: String) -> Result<tauri::ipc::Response, String> {
    let path = std::path::PathBuf::from(path);
    let is_image = path
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| {
            matches!(
                value.to_ascii_lowercase().as_str(),
                "png" | "jpg" | "jpeg" | "gif" | "webp"
            )
        });
    let metadata = std::fs::metadata(&path).map_err(|error| format!("无法读取文件：{error}"))?;
    if !is_image || !metadata.is_file() {
        return Err("不是可发送的图片".into());
    }
    if metadata.len() > securechat_core::attachment::MAX_ATTACHMENT_SIZE as u64 {
        return Err("图片超过单条附件大小上限".into());
    }
    let bytes = std::fs::read(&path).map_err(|error| format!("读取图片失败：{error}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn send_file(
    state: State<'_, AppState>,
    session_id: u64,
    uid: String,
    mime: String,
    name: String,
    path: String,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    session
        .connection
        .send_file(uid, mime, name, std::path::PathBuf::from(path))
        .await
        .map_err(to_message)
}

/// 把已接收的暂存文件保存到用户选择的位置；成功后临时文件不再保留
#[tauri::command]
pub async fn save_file(
    app: AppHandle,
    state: State<'_, AppState>,
    session_id: u64,
    attachment_id: String,
    file_name: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let session = state.get(session_id)?;
    let Some(source) = session.attachments.path(&attachment_id) else {
        return Err("文件不存在或已清理".into());
    };
    let file_name = securechat_core::attachment::sanitize_file_name(&file_name);
    let Some(target) = app
        .dialog()
        .file()
        .set_title("保存接收的文件")
        .set_file_name(&file_name)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let target = target.into_path().map_err(|error| error.to_string())?;
    let saved = tauri::async_runtime::spawn_blocking(move || {
        // 临时目录与目标可能不在同一卷，rename 失败时退回复制
        if std::fs::rename(&source, &target).is_err() {
            std::fs::copy(&source, &target).map_err(|error| format!("保存失败：{error}"))?;
            let _ = std::fs::remove_file(&source);
        }
        Ok::<_, String>(target.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| error.to_string())??;
    session.attachments.remove(&attachment_id);
    Ok(Some(saved))
}

#[tauri::command]
pub fn get_attachment(
    state: State<'_, AppState>,
    session_id: u64,
    attachment_id: String,
) -> Result<tauri::ipc::Response, String> {
    let session = state.get(session_id)?;
    let source = session
        .attachments
        .take(&attachment_id)
        .ok_or_else(|| "图片不存在或已释放".to_string())?;
    Ok(tauri::ipc::Response::new(source.bytes))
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
    // 对端能力未知（可能是 1.9.0）时，用户确认后置为 true 强制发送
    force: Option<bool>,
) -> Result<(), String> {
    if uid.trim().is_empty() {
        return Err("无效的消息标识".into());
    }
    let session = state.get(session_id)?;
    session
        .connection
        .recall_message(uid, force.unwrap_or(false))
        .await
        .map_err(to_message)
}

/// 开关本端的消息回执（送达 / 已读），issue #25
#[tauri::command]
pub async fn set_receipts_enabled(
    state: State<'_, AppState>,
    session_id: u64,
    enabled: bool,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    session
        .connection
        .set_receipts_enabled(enabled)
        .await
        .map_err(to_message)
}

/// 通知对端本端的输入状态，issue #25
#[tauri::command]
pub async fn send_typing(
    state: State<'_, AppState>,
    session_id: u64,
    active: bool,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    session
        .connection
        .send_typing(active)
        .await
        .map_err(to_message)
}

/// 通知对端本端窗口是否在前台
#[tauri::command]
pub async fn send_presence(
    state: State<'_, AppState>,
    session_id: u64,
    focused: bool,
) -> Result<(), String> {
    let session = state.get(session_id)?;
    session
        .connection
        .send_presence(focused)
        .await
        .map_err(to_message)
}

/// 发送送达 / 已读回执，载荷只含消息标识，issue #25
#[tauri::command]
pub async fn send_receipt(
    state: State<'_, AppState>,
    session_id: u64,
    kind: String,
    uids: Vec<String>,
) -> Result<(), String> {
    // `reading` 表示对端正在解读（鼠标停在消息上），`read` 表示已读
    if !matches!(kind.as_str(), "delivered" | "reading" | "read") {
        return Err("无效的回执类型".into());
    }
    if uids.is_empty() || uids.iter().any(|uid| uid.trim().is_empty()) {
        return Err("无效的消息标识".into());
    }
    let session = state.get(session_id)?;
    session
        .connection
        .send_receipt(kind, uids)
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
    // 退出不等待任何通知：丢弃待弹出的系统通知，断开流程限时完成
    crate::desktop::discard_pending_toasts(app);
    let session = app.state::<AppState>().take();
    if let Some(session) = session {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(1500),
                session.connection.disconnect_with_reason("应用退出"),
            )
            .await;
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

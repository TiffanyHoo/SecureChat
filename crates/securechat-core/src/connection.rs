use std::collections::HashMap;
use std::collections::HashSet;
use std::future::pending;
use std::net::Ipv4Addr;
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio::time::{Instant, MissedTickBehavior};
use zeroize::Zeroizing;

use crate::attachment::{
    self, AttachmentAbort, AttachmentAbortReason, AttachmentMeta, ATTACHMENT_CHUNK_SIZE,
    ATTACHMENT_STALL_TIMEOUT_SECS, MAX_ACTIVE_INBOUND_ATTACHMENTS, MAX_ATTACHMENT_META_SIZE,
    MAX_ATTACHMENT_SIZE,
};
use crate::crypto::{
    build_confirm_mac, build_next_transcript, build_transcript, derive_material, open,
    parse_hello_payload, seal, verify_confirm_mac, EphemeralKey, SessionKeys, CONFIRM_MAC_SIZE,
    TIEBREAK_SIZE,
};
use crate::diag::{self, DiagLevel};
use crate::protocol::{
    read_frame, recall_support, write_frame, ChatMessage, Frame, FrameType, OverMessage,
    PresenceMessage, ProfileMessage, ReactionMessage, RecallMessage, RecallSupport, ReceiptMessage,
    TypingMessage, FEATURE_FILE, FEATURE_PRESENCE, FEATURE_RECALL, FEATURE_RECEIPT, FEATURE_TYPING,
    FILE_RECALL_ENABLED,
};
use crate::{Error, Result};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const REKEY_TIMEOUT: Duration = Duration::from_secs(10);
const DISCONNECT_WRITE_TIMEOUT: Duration = Duration::from_secs(2);
/// 对端“正在输入”帧的最小处理间隔，避免对端高频发送时界面反复刷新（issue #25）
const TYPING_MIN_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConnState {
    Idle,
    Listening,
    Connecting,
    Handshaking,
    Established,
    Closed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecureChatOptions {
    pub rotation_minutes: u16,
    pub keep_alive_seconds: u64,
    pub dead_seconds: u64,
}

impl Default for SecureChatOptions {
    fn default() -> Self {
        Self {
            rotation_minutes: 10,
            keep_alive_seconds: 25,
            dead_seconds: 90,
        }
    }
}

impl SecureChatOptions {
    fn validate(&self) -> Result<()> {
        if !(1..=720).contains(&self.rotation_minutes) {
            return Err(Error::InvalidInput(
                "rotation minutes must be in 1..=720".into(),
            ));
        }
        if self.keep_alive_seconds == 0 || self.dead_seconds == 0 {
            return Err(Error::InvalidInput(
                "keepalive and dead timeouts must be positive".into(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ConnectionEvent {
    Listening {
        port: u16,
    },
    Connecting {
        host: String,
        port: u16,
    },
    Handshaking,
    Established {
        epoch: u32,
        fingerprint: String,
        next_rotation_unix_ms: i64,
    },
    Message {
        uid: String,
        from: String,
        content: String,
        timestamp_unix_ms: i64,
        epoch: u32,
        reply_to: Option<String>,
    },
    PeerName {
        name: String,
        /// 对端是否可确认支持撤回（已声明能力，或按版本推断支持）
        supports_recall: bool,
        /// 对端是否支持撤回无法确认：未声明能力且未上报版本
        recall_unknown: bool,
        /// 对端是否声明支持通用文件传输（旧版未声明时为 false）
        supports_file: bool,
        /// 对端是否声明支持消息回执（issue #25）
        supports_receipt: bool,
        /// 对端是否声明支持输入状态指示（issue #25）
        supports_typing: bool,
        /// 对端是否声明支持窗口焦点状态
        supports_presence: bool,
    },
    /// 对端发来的回执；`uids` 仅含本端发送过的消息标识（issue #25）
    Receipt {
        uids: Vec<String>,
        /// `delivered` 或 `read`
        kind: String,
    },
    /// 对端输入状态变化（issue #25）
    Typing {
        active: bool,
    },
    /// 对端窗口焦点变化
    Presence {
        focused: bool,
    },
    KeyRotated {
        epoch: u32,
        fingerprint: String,
        next_rotation_unix_ms: i64,
    },
    Over {
        kind: String,
    },
    Reaction {
        uid: String,
        reaction: String,
    },
    Recall {
        uid: String,
    },
    AttachmentStarted {
        uid: String,
        mime: String,
        size: u64,
        chunks: u32,
        direction: String,
        from: String,
        /// 文件名；图片为 None
        name: Option<String>,
    },
    AttachmentProgress {
        uid: String,
        transferred: u64,
        total: u64,
    },
    AttachmentSent {
        uid: String,
    },
    AttachmentReceived {
        uid: String,
        mime: String,
        size: u64,
        width: u32,
        height: u32,
        /// 图片内容；通用文件为空，内容在 `path`
        bytes: Vec<u8>,
        name: Option<String>,
        /// 通用文件落盘的临时文件路径；图片为 None
        path: Option<std::path::PathBuf>,
    },
    AttachmentFailed {
        uid: String,
        reason: String,
    },
    Disconnected {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSnapshot {
    pub state: ConnState,
    pub epoch: u32,
    pub fingerprint: String,
    pub peer_name: Option<String>,
    pub next_rotation_unix_ms: Option<i64>,
    pub local_port: Option<u16>,
    /// 对端可确认支持撤回（已声明能力，或按版本推断支持）；其余情况为 false
    pub peer_supports_recall: bool,
    /// 对端是否支持撤回无法确认：未声明能力且未上报版本（可能是 1.9.0，也可能是更早的不支持版本）
    pub peer_recall_unknown: bool,
    /// 对端通过 Profile 声明支持通用文件传输；未声明（含旧版）时为 false
    pub peer_supports_file: bool,
    /// 对端通过 Profile 声明支持消息回执；未声明时为 false，此时不发送回执帧
    pub peer_supports_receipt: bool,
    /// 对端通过 Profile 声明支持输入状态指示；未声明时为 false，此时不发送输入状态帧
    pub peer_supports_typing: bool,
    /// 对端通过 Profile 声明支持窗口焦点状态；未声明时为 false，此时不发送焦点状态帧
    pub peer_supports_presence: bool,
}

impl ConnectionSnapshot {
    fn new(state: ConnState, local_port: Option<u16>) -> Self {
        Self {
            state,
            epoch: 0,
            fingerprint: String::new(),
            peer_name: None,
            next_rotation_unix_ms: None,
            local_port,
            peer_supports_recall: false,
            peer_recall_unknown: false,
            peer_supports_file: false,
            peer_supports_receipt: false,
            peer_supports_typing: false,
            peer_supports_presence: false,
        }
    }
}

type Response = oneshot::Sender<Result<()>>;

enum Command {
    SendMessage {
        uid: String,
        content: String,
        reply_to: Option<String>,
        response: Response,
    },
    SendOver {
        kind: String,
        response: Response,
    },
    SendReaction {
        uid: String,
        reaction: String,
        response: Response,
    },
    SendRecall {
        uid: String,
        /// 对端能力未知时由用户确认后强制发送
        force: bool,
        response: Response,
    },
    SendAttachment {
        uid: String,
        mime: String,
        width: u32,
        height: u32,
        bytes: Vec<u8>,
        response: Response,
    },
    /// 发送本地文件：内容按分片从磁盘读取，不整体载入内存（issue #24）
    SendFile {
        uid: String,
        mime: String,
        name: String,
        path: std::path::PathBuf,
        response: Response,
    },
    CancelAttachment {
        uid: String,
        response: Response,
    },
    SetDisplayName {
        name: String,
        response: Response,
    },
    /// 发送输入状态（issue #25）
    SendTyping {
        active: bool,
        response: Response,
    },
    /// 发送本端窗口焦点状态
    SendPresence {
        focused: bool,
        response: Response,
    },
    /// 发送送达 / 已读回执（issue #25）
    SendReceipt {
        kind: String,
        uids: Vec<String>,
        response: Response,
    },
    /// 开关本端回执：关闭后不发送回执，对端的消息状态停留在已发送
    SetReceiptsEnabled {
        enabled: bool,
        response: Response,
    },
    Rekey {
        response: Response,
    },
    Disconnect {
        reason: String,
        response: Option<Response>,
    },
}

pub struct SecureConnection {
    commands: mpsc::Sender<Command>,
    snapshot: Arc<RwLock<ConnectionSnapshot>>,
    local_port: Option<u16>,
}

impl SecureConnection {
    pub async fn listen(
        port: u16,
        psk_text: impl Into<String>,
        display_name: impl Into<String>,
        options: SecureChatOptions,
        event_sender: mpsc::UnboundedSender<ConnectionEvent>,
    ) -> Result<Self> {
        options.validate()?;
        let psk_text = Zeroizing::new(psk_text.into());
        validate_psk(&psk_text)?;
        let listener = match TcpListener::bind((Ipv4Addr::UNSPECIFIED, port)).await {
            Ok(listener) => listener,
            Err(error) => {
                diag::emit(DiagLevel::Warn, "listen_failed", error.to_string());
                return Err(error.into());
            }
        };
        let local_port = listener.local_addr()?.port();
        diag::emit(
            DiagLevel::Info,
            "listen_started",
            format!("port={local_port}"),
        );
        let snapshot = Arc::new(RwLock::new(ConnectionSnapshot::new(
            ConnState::Listening,
            Some(local_port),
        )));
        let _ = event_sender.send(ConnectionEvent::Listening { port: local_port });
        let (commands, receiver) = mpsc::channel(64);
        let actor = Actor::new(
            psk_text,
            display_name.into(),
            options,
            event_sender,
            Arc::clone(&snapshot),
            receiver,
        );
        spawn_actor(actor, StartMode::Listen(listener));
        Ok(Self {
            commands,
            snapshot,
            local_port: Some(local_port),
        })
    }

    pub async fn connect(
        host: impl Into<String>,
        port: u16,
        psk_text: impl Into<String>,
        display_name: impl Into<String>,
        options: SecureChatOptions,
        event_sender: mpsc::UnboundedSender<ConnectionEvent>,
    ) -> Result<Self> {
        options.validate()?;
        let psk_text = Zeroizing::new(psk_text.into());
        validate_psk(&psk_text)?;
        let host = host.into();
        if host.trim().is_empty() || port == 0 {
            return Err(Error::InvalidInput(
                "host must be nonempty and port must be in 1..=65535".into(),
            ));
        }
        let snapshot = Arc::new(RwLock::new(ConnectionSnapshot::new(
            ConnState::Connecting,
            None,
        )));
        let _ = event_sender.send(ConnectionEvent::Connecting {
            host: host.clone(),
            port,
        });
        let (commands, receiver) = mpsc::channel(64);
        let actor = Actor::new(
            psk_text,
            display_name.into(),
            options,
            event_sender,
            Arc::clone(&snapshot),
            receiver,
        );
        spawn_actor(actor, StartMode::Connect { host, port });
        Ok(Self {
            commands,
            snapshot,
            local_port: None,
        })
    }

    pub fn snapshot(&self) -> ConnectionSnapshot {
        read_snapshot(&self.snapshot).clone()
    }

    pub fn state(&self) -> ConnState {
        read_snapshot(&self.snapshot).state
    }

    pub fn epoch(&self) -> u32 {
        read_snapshot(&self.snapshot).epoch
    }

    pub fn fingerprint(&self) -> String {
        read_snapshot(&self.snapshot).fingerprint.clone()
    }

    pub fn peer_name(&self) -> Option<String> {
        read_snapshot(&self.snapshot).peer_name.clone()
    }

    pub fn next_rotation_unix_ms(&self) -> Option<i64> {
        read_snapshot(&self.snapshot).next_rotation_unix_ms
    }

    pub fn local_port(&self) -> Option<u16> {
        self.local_port
    }

    pub async fn send_message(
        &self,
        uid: impl Into<String>,
        content: impl Into<String>,
    ) -> Result<()> {
        self.send_chat_message(uid, content, None).await
    }

    /// 发送一条引用回复；`reply_to` 为被回复消息的 uid
    pub async fn send_reply(
        &self,
        uid: impl Into<String>,
        content: impl Into<String>,
        reply_to: impl Into<String>,
    ) -> Result<()> {
        self.send_chat_message(uid, content, Some(reply_to.into()))
            .await
    }

    async fn send_chat_message(
        &self,
        uid: impl Into<String>,
        content: impl Into<String>,
        reply_to: Option<String>,
    ) -> Result<()> {
        let (response, result) = oneshot::channel();
        self.commands
            .send(Command::SendMessage {
                uid: uid.into(),
                content: content.into(),
                reply_to,
                response,
            })
            .await
            .map_err(|_| Error::Closed)?;
        result.await.map_err(|_| Error::Closed)?
    }

    pub async fn send_over(&self, kind: impl Into<String>) -> Result<()> {
        let (response, result) = oneshot::channel();
        self.commands
            .send(Command::SendOver {
                kind: kind.into(),
                response,
            })
            .await
            .map_err(|_| Error::Closed)?;
        result.await.map_err(|_| Error::Closed)?
    }

    pub async fn send_reaction(
        &self,
        uid: impl Into<String>,
        reaction: impl Into<String>,
    ) -> Result<()> {
        let (response, result) = oneshot::channel();
        self.commands
            .send(Command::SendReaction {
                uid: uid.into(),
                reaction: reaction.into(),
                response,
            })
            .await
            .map_err(|_| Error::Closed)?;
        result.await.map_err(|_| Error::Closed)?
    }

    /// `force` 仅在 [`crate::protocol::RecallSupport::Unknown`] 时生效，
    /// 用于对端可能是 1.9.0（支持撤回但未声明）的场景。
    pub async fn recall_message(&self, uid: impl Into<String>, force: bool) -> Result<()> {
        let (response, result) = oneshot::channel();
        self.commands
            .send(Command::SendRecall {
                uid: uid.into(),
                force,
                response,
            })
            .await
            .map_err(|_| Error::Closed)?;
        result.await.map_err(|_| Error::Closed)?
    }

    pub async fn send_attachment(
        &self,
        uid: impl Into<String>,
        mime: impl Into<String>,
        width: u32,
        height: u32,
        bytes: Vec<u8>,
    ) -> Result<()> {
        let (response, result) = oneshot::channel();
        self.commands
            .send(Command::SendAttachment {
                uid: uid.into(),
                mime: mime.into(),
                width,
                height,
                bytes,
                response,
            })
            .await
            .map_err(|_| Error::Closed)?;
        result.await.map_err(|_| Error::Closed)?
    }

    pub async fn send_file(
        &self,
        uid: impl Into<String>,
        mime: impl Into<String>,
        name: impl Into<String>,
        path: impl Into<std::path::PathBuf>,
    ) -> Result<()> {
        let (response, result) = oneshot::channel();
        self.commands
            .send(Command::SendFile {
                uid: uid.into(),
                mime: mime.into(),
                name: name.into(),
                path: path.into(),
                response,
            })
            .await
            .map_err(|_| Error::Closed)?;
        result.await.map_err(|_| Error::Closed)?
    }

    pub async fn cancel_attachment(&self, uid: impl Into<String>) -> Result<()> {
        let (response, result) = oneshot::channel();
        self.commands
            .send(Command::CancelAttachment {
                uid: uid.into(),
                response,
            })
            .await
            .map_err(|_| Error::Closed)?;
        result.await.map_err(|_| Error::Closed)?
    }

    pub async fn set_display_name(&self, name: impl Into<String>) -> Result<()> {
        self.respond(|response| Command::SetDisplayName {
            name: name.into(),
            response,
        })
        .await
    }

    /// 通知对端本端正在输入或已停止输入；对端未声明 `typing` 能力时不发送任何帧
    pub async fn send_typing(&self, active: bool) -> Result<()> {
        self.respond(|response| Command::SendTyping { active, response })
            .await
    }

    /// 通知对端本端窗口是否在前台；对端未声明 `presence` 能力时不发送任何帧
    pub async fn send_presence(&self, focused: bool) -> Result<()> {
        self.respond(|response| Command::SendPresence { focused, response })
            .await
    }

    /// 发送送达或已读回执；对端未声明 `receipt` 能力时不发送任何帧
    pub async fn send_receipt(&self, kind: impl Into<String>, uids: Vec<String>) -> Result<()> {
        self.respond(|response| Command::SendReceipt {
            kind: kind.into(),
            uids,
            response,
        })
        .await
    }

    pub async fn set_receipts_enabled(&self, enabled: bool) -> Result<()> {
        self.respond(|response| Command::SetReceiptsEnabled { enabled, response })
            .await
    }

    /// 发送只带响应通道、载荷固定的命令
    async fn respond(&self, make: impl FnOnce(Response) -> Command) -> Result<()> {
        let (response, result) = oneshot::channel();
        self.commands
            .send(make(response))
            .await
            .map_err(|_| Error::Closed)?;
        result.await.map_err(|_| Error::Closed)?
    }

    pub async fn rekey_now(&self) -> Result<()> {
        let (response, result) = oneshot::channel();
        self.commands
            .send(Command::Rekey { response })
            .await
            .map_err(|_| Error::Closed)?;
        result.await.map_err(|_| Error::Closed)?
    }

    pub async fn disconnect(&self) -> Result<()> {
        self.disconnect_with_reason("local disconnect").await
    }

    pub async fn disconnect_with_reason(&self, reason: impl Into<String>) -> Result<()> {
        if self.state() == ConnState::Closed {
            return Ok(());
        }
        let (response, result) = oneshot::channel();
        if self
            .commands
            .send(Command::Disconnect {
                reason: reason.into(),
                response: Some(response),
            })
            .await
            .is_err()
        {
            return Ok(());
        }
        let _ = result.await;
        Ok(())
    }
}

impl Drop for SecureConnection {
    fn drop(&mut self) {
        let _ = self.commands.try_send(Command::Disconnect {
            reason: "connection handle dropped".into(),
            response: None,
        });
    }
}

fn validate_psk(psk: &str) -> Result<()> {
    if psk.is_empty() {
        Err(Error::InvalidInput("PSK must not be empty".into()))
    } else {
        Ok(())
    }
}

fn read_snapshot(
    snapshot: &RwLock<ConnectionSnapshot>,
) -> std::sync::RwLockReadGuard<'_, ConnectionSnapshot> {
    snapshot.read().unwrap_or_else(|error| error.into_inner())
}

fn update_snapshot(
    snapshot: &RwLock<ConnectionSnapshot>,
    update: impl FnOnce(&mut ConnectionSnapshot),
) {
    let mut guard = snapshot.write().unwrap_or_else(|error| error.into_inner());
    update(&mut guard);
}

enum StartMode {
    Listen(TcpListener),
    Connect { host: String, port: u16 },
}

enum StartupStep {
    Stream(TcpStream, bool),
    End(SessionEnd),
}

enum HandshakeStep {
    Keys(SessionKeys),
    End(SessionEnd),
}

enum ReaderEvent {
    Frame(Frame),
    Closed,
    Error(Error),
}

struct SessionEnd {
    reason: String,
    notify_peer: bool,
    response: Option<Response>,
}

impl SessionEnd {
    fn local(reason: String, response: Option<Response>) -> Self {
        Self {
            reason,
            notify_peer: true,
            response,
        }
    }

    fn peer(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
            notify_peer: false,
            response: None,
        }
    }
}

enum OutboundSource {
    Memory(Vec<u8>),
    File(tokio::fs::File),
}

struct OutboundAttachment {
    meta: AttachmentMeta,
    source: OutboundSource,
    meta_payload: Vec<u8>,
    next_chunk: u32,
    meta_sent: bool,
    last_progress_chunk: u32,
}

enum InboundSink {
    Memory(Vec<u8>),
    /// 通用文件直接写入临时文件，边写边算哈希，不在内存中重组（issue #24）
    File(Box<InboundFile>),
}

struct InboundFile {
    file: tokio::fs::File,
    hasher: Sha256,
    path: std::path::PathBuf,
}

struct InboundAttachment {
    meta: AttachmentMeta,
    sink: InboundSink,
    next_chunk: u32,
    last_at: Instant,
    last_progress_chunk: u32,
}

struct RekeyState {
    start_epoch: u32,
    driver: bool,
    ephemeral: Option<EphemeralKey>,
    my_hello: Vec<u8>,
    deadline: Instant,
    switched: bool,
    waiters: Vec<Response>,
}

impl RekeyState {
    fn new(start_epoch: u32, driver: bool, waiter: Option<Response>) -> Result<Self> {
        let ephemeral = EphemeralKey::generate()?;
        let my_hello = ephemeral.hello_payload()?;
        Ok(Self {
            start_epoch,
            driver,
            ephemeral: Some(ephemeral),
            my_hello,
            deadline: Instant::now() + REKEY_TIMEOUT,
            switched: false,
            waiters: waiter.into_iter().collect(),
        })
    }
}

struct Actor {
    psk: Zeroizing<String>,
    my_name: String,
    peer_name: Option<String>,
    peer_features: Vec<String>,
    /// 对端上报的应用版本；1.9.1 及之前的版本不会上报
    peer_app_version: Option<String>,
    options: SecureChatOptions,
    events: mpsc::UnboundedSender<ConnectionEvent>,
    snapshot: Arc<RwLock<ConnectionSnapshot>>,
    commands: mpsc::Receiver<Command>,
    reader: Option<mpsc::Receiver<ReaderEvent>>,
    reader_task: Option<JoinHandle<()>>,
    writer: Option<OwnedWriteHalf>,
    keys: Option<SessionKeys>,
    previous_recv_keys: Option<SessionKeys>,
    send_counter: u32,
    recv_counters: HashMap<u32, u32>,
    outbound_attachment: Option<OutboundAttachment>,
    inbound_attachments: HashMap<String, InboundAttachment>,
    inbound_uids: HashSet<String>,
    /// 本会话已落盘的入站文件字节数，超过 [`attachment::MAX_SESSION_FILE_BYTES`] 后拒绝新的文件
    inbound_file_bytes: u64,
    /// 入站文件的临时目录，首次收到文件时创建
    temp_dir: Option<std::path::PathBuf>,
    /// 本端发送的文本消息标识，用于过滤对端回执（issue #25）
    outbound_uids: HashSet<String>,
    /// 本端是否发送送达 / 已读回执
    receipts_enabled: bool,
    /// 对端是否正在输入
    peer_typing: bool,
    /// 对端最近一次输入状态帧的时刻，用于限制处理频率
    peer_typing_at: Option<Instant>,
    /// 对端最近一次告知的窗口焦点状态；尚未收到焦点帧时为 None
    peer_focused: Option<bool>,
    rekey: Option<RekeyState>,
    last_receive: Instant,
    last_send: Instant,
    established_at: Option<Instant>,
    rotation_deadline: Instant,
    next_rotation_unix_ms: i64,
}

impl Actor {
    fn new(
        psk: Zeroizing<String>,
        my_name: String,
        options: SecureChatOptions,
        events: mpsc::UnboundedSender<ConnectionEvent>,
        snapshot: Arc<RwLock<ConnectionSnapshot>>,
        commands: mpsc::Receiver<Command>,
    ) -> Self {
        Self {
            psk,
            my_name,
            peer_name: None,
            peer_features: Vec::new(),
            peer_app_version: None,
            options,
            events,
            snapshot,
            commands,
            reader: None,
            reader_task: None,
            writer: None,
            keys: None,
            previous_recv_keys: None,
            send_counter: 0,
            recv_counters: HashMap::new(),
            outbound_attachment: None,
            inbound_attachments: HashMap::new(),
            inbound_uids: HashSet::new(),
            inbound_file_bytes: 0,
            temp_dir: None,
            outbound_uids: HashSet::new(),
            receipts_enabled: true,
            peer_typing: false,
            peer_typing_at: None,
            peer_focused: None,
            rekey: None,
            last_receive: Instant::now(),
            last_send: Instant::now(),
            established_at: None,
            rotation_deadline: Instant::now(),
            next_rotation_unix_ms: 0,
        }
    }

    async fn start(&mut self, mode: StartMode) -> Result<SessionEnd> {
        let step = match mode {
            StartMode::Listen(listener) => self.accept(listener).await?,
            StartMode::Connect { host, port } => self.connect(host, port).await?,
        };
        let (mut stream, i_am_a) = match step {
            StartupStep::Stream(stream, i_am_a) => (stream, i_am_a),
            StartupStep::End(end) => return Ok(end),
        };
        stream.set_nodelay(true)?;
        update_snapshot(&self.snapshot, |snapshot| {
            snapshot.state = ConnState::Handshaking;
        });
        let _ = self.events.send(ConnectionEvent::Handshaking);
        diag::emit(
            DiagLevel::Info,
            "handshake_started",
            format!("role={}", if i_am_a { "a" } else { "b" }),
        );
        let keys = match self.handshake(&mut stream, i_am_a).await? {
            HandshakeStep::Keys(keys) => keys,
            HandshakeStep::End(end) => return Ok(end),
        };
        self.keys = Some(keys);
        self.send_counter = 0;
        self.last_receive = Instant::now();
        self.last_send = Instant::now();
        self.reset_rotation();
        update_snapshot(&self.snapshot, |snapshot| {
            snapshot.state = ConnState::Established;
            snapshot.epoch = 0;
            snapshot.fingerprint = self.keys.as_ref().expect("keys set").fingerprint();
            snapshot.next_rotation_unix_ms = Some(self.next_rotation_unix_ms);
        });

        let (reader, writer) = stream.into_split();
        let (reader_sender, reader_receiver) = mpsc::channel(64);
        self.reader_task = Some(tokio::spawn(reader_loop(reader, reader_sender)));
        self.reader = Some(reader_receiver);
        self.writer = Some(writer);

        // 没有显示名也要发送，用于向对端声明本端能力
        self.send_profile().await?;
        let _ = self.events.send(ConnectionEvent::Established {
            epoch: 0,
            fingerprint: self.keys.as_ref().expect("keys set").fingerprint(),
            next_rotation_unix_ms: self.next_rotation_unix_ms,
        });
        self.established_at = Some(Instant::now());
        diag::emit(
            DiagLevel::Info,
            "session_established",
            format!(
                "keepalive={}s dead={}s rotation={}min",
                self.options.keep_alive_seconds,
                self.options.dead_seconds,
                self.options.rotation_minutes
            ),
        );
        self.session_loop().await
    }

    async fn accept(&mut self, listener: TcpListener) -> Result<StartupStep> {
        loop {
            tokio::select! {
                accepted = listener.accept() => {
                    return Ok(StartupStep::Stream(accepted?.0, false));
                }
                command = self.commands.recv() => {
                    if let Some(end) = self.preestablish_command(command) {
                        return Ok(StartupStep::End(end));
                    }
                }
            }
        }
    }

    async fn connect(&mut self, host: String, port: u16) -> Result<StartupStep> {
        let connecting = TcpStream::connect((host.as_str(), port));
        tokio::pin!(connecting);
        loop {
            tokio::select! {
                connected = &mut connecting => {
                    return Ok(StartupStep::Stream(connected?, true));
                }
                command = self.commands.recv() => {
                    if let Some(end) = self.preestablish_command(command) {
                        return Ok(StartupStep::End(end));
                    }
                }
            }
        }
    }

    fn preestablish_command(&mut self, command: Option<Command>) -> Option<SessionEnd> {
        match command {
            Some(Command::Disconnect { reason, response }) => {
                Some(SessionEnd::local(reason, response))
            }
            Some(Command::SendMessage { response, .. })
            | Some(Command::SendOver { response, .. })
            | Some(Command::SendReaction { response, .. })
            | Some(Command::SendRecall { response, .. })
            | Some(Command::SendAttachment { response, .. })
            | Some(Command::SendFile { response, .. })
            | Some(Command::CancelAttachment { response, .. })
            | Some(Command::SetDisplayName { response, .. })
            | Some(Command::SendTyping { response, .. })
            | Some(Command::SendPresence { response, .. })
            | Some(Command::SendReceipt { response, .. })
            | Some(Command::Rekey { response }) => {
                let _ = response.send(Err(Error::NotEstablished));
                None
            }
            // 偏好在会话建立前保存，建立后立即生效
            Some(Command::SetReceiptsEnabled { enabled, response }) => {
                self.receipts_enabled = enabled;
                let _ = response.send(Ok(()));
                None
            }
            None => Some(SessionEnd::local("connection handle dropped".into(), None)),
        }
    }

    async fn handshake(&mut self, stream: &mut TcpStream, i_am_a: bool) -> Result<HandshakeStep> {
        // 握手期间仍需可变借用 self 处理命令，因此不把 self.psk 的借用带进选择循环
        let psk = self.psk.clone();
        let handshake =
            tokio::time::timeout(HANDSHAKE_TIMEOUT, perform_handshake(stream, &psk, i_am_a));
        tokio::pin!(handshake);
        loop {
            tokio::select! {
                result = &mut handshake => {
                    let keys = result.map_err(|_| Error::Timeout("handshake"))??;
                    return Ok(HandshakeStep::Keys(keys));
                }
                command = self.commands.recv() => {
                    if let Some(end) = self.preestablish_command(command) {
                        return Ok(HandshakeStep::End(end));
                    }
                }
            }
        }
    }

    async fn session_loop(&mut self) -> Result<SessionEnd> {
        let mut maintenance = tokio::time::interval_at(
            Instant::now() + Duration::from_secs(1),
            Duration::from_secs(1),
        );
        maintenance.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut attachment_tick = tokio::time::interval(Duration::from_millis(2));
        attachment_tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            let rekey_deadline = self.rekey.as_ref().map(|state| state.deadline);
            let rotation_deadline = self.rotation_deadline;
            tokio::select! {
                reader_event = async {
                    match self.reader.as_mut() {
                        Some(reader) => reader.recv().await,
                        None => pending().await,
                    }
                } => {
                    match reader_event {
                        Some(ReaderEvent::Frame(frame)) => {
                            self.last_receive = Instant::now();
                            if let Some(end) = self.handle_frame(frame).await? {
                                return Ok(end);
                            }
                        }
                        Some(ReaderEvent::Closed) | None => {
                            return Err(Error::Protocol("peer closed the connection".into()));
                        }
                        Some(ReaderEvent::Error(error)) => return Err(error),
                    }
                }
                command = self.commands.recv() => {
                    if let Some(end) = self.handle_command(command).await? {
                        return Ok(end);
                    }
                }
                _ = maintenance.tick() => {
                    self.maintenance().await?;
                }
                _ = attachment_tick.tick(), if self.outbound_attachment.is_some() && self.rekey.is_none() => {
                    self.pump_outbound_attachment(4).await?;
                }
                _ = tokio::time::sleep_until(rotation_deadline) => {
                    self.rotation_deadline = Instant::now() + self.rotation_period();
                    if self.rekey.is_none() {
                        self.begin_rekey(None).await?;
                    }
                }
                _ = async {
                    match rekey_deadline {
                        Some(deadline) => tokio::time::sleep_until(deadline).await,
                        None => pending().await,
                    }
                } => {
                    self.expire_rekey();
                }
            }
        }
    }

    async fn handle_command(&mut self, command: Option<Command>) -> Result<Option<SessionEnd>> {
        match command {
            Some(Command::SendMessage {
                uid,
                content,
                reply_to,
                response,
            }) => {
                let payload = serde_json::to_vec(&ChatMessage {
                    uid: uid.clone(),
                    content,
                    reply_to,
                })
                .map_err(|error| Error::Protocol(error.to_string()))?;
                let result = self.send_encrypted(FrameType::Data, &payload).await;
                if let Err(error) = result {
                    let reason = error.to_string();
                    let _ = response.send(Err(error));
                    return Err(Error::Protocol(reason));
                }
                // 只登记本端发送的文本消息，对端回执中其它标识一律忽略
                self.outbound_uids.insert(uid);
                let _ = response.send(Ok(()));
            }
            Some(Command::SendOver { kind, response }) => {
                let payload = serde_json::to_vec(&OverMessage { kind })
                    .map_err(|error| Error::Protocol(error.to_string()))?;
                let result = self.send_encrypted(FrameType::Over, &payload).await;
                if let Err(error) = result {
                    let reason = error.to_string();
                    let _ = response.send(Err(error));
                    return Err(Error::Protocol(reason));
                }
                let _ = response.send(Ok(()));
            }
            Some(Command::SendReaction {
                uid,
                reaction,
                response,
            }) => {
                let payload = serde_json::to_vec(&ReactionMessage { uid, reaction })
                    .map_err(|error| Error::Protocol(error.to_string()))?;
                let result = self.send_encrypted(FrameType::Reaction, &payload).await;
                if let Err(error) = result {
                    let reason = error.to_string();
                    let _ = response.send(Err(error));
                    return Err(Error::Protocol(reason));
                }
                let _ = response.send(Ok(()));
            }
            Some(Command::SendRecall {
                uid,
                force,
                response,
            }) => {
                // 明确不支持的对端会因无法识别撤回帧而断开会话，始终拒绝。
                // 能力未知（可能是 1.9.0）时需用户确认后强制发送。
                if !(self.peer_supports_recall() || force && self.peer_recall_unknown()) {
                    let _ = response.send(Err(Error::Unsupported(
                        "peer does not support recall".into(),
                    )));
                } else {
                    let payload = serde_json::to_vec(&RecallMessage { uid })
                        .map_err(|error| Error::Protocol(error.to_string()))?;
                    let result = self.send_encrypted(FrameType::Recall, &payload).await;
                    if let Err(error) = result {
                        let reason = error.to_string();
                        let _ = response.send(Err(error));
                        return Err(Error::Protocol(reason));
                    }
                    let _ = response.send(Ok(()));
                }
            }
            Some(Command::SendAttachment {
                uid,
                mime,
                width,
                height,
                bytes,
                response,
            }) => match self.enqueue_attachment(uid, mime, width, height, bytes) {
                Ok(()) => {
                    let _ = response.send(Ok(()));
                }
                Err(error) => {
                    let _ = response.send(Err(error));
                }
            },
            Some(Command::SendFile {
                uid,
                mime,
                name,
                path,
                response,
            }) => {
                let result = self.enqueue_file(uid, mime, name, path).await;
                let _ = response.send(result);
            }
            Some(Command::CancelAttachment { uid, response }) => {
                let result = self.cancel_attachment(uid).await;
                let _ = response.send(result);
            }
            Some(Command::SetDisplayName { name, response }) => {
                self.my_name = name;
                if let Err(error) = self.send_profile().await {
                    let reason = error.to_string();
                    let _ = response.send(Err(error));
                    return Err(Error::Protocol(reason));
                }
                let _ = response.send(Ok(()));
            }
            // 以下命令只有在对端声明对应能力时才发帧；旧版收到未知帧类型会中止会话
            Some(Command::SendTyping { active, response }) => {
                let result = if self.peer_supports_typing() {
                    self.send_json(FrameType::Typing, &TypingMessage { active })
                        .await
                } else {
                    Ok(())
                };
                let _ = response.send(result);
            }
            Some(Command::SendPresence { focused, response }) => {
                let result = if self.peer_supports_presence() {
                    self.send_json(FrameType::Presence, &PresenceMessage { focused })
                        .await
                } else {
                    Ok(())
                };
                let _ = response.send(result);
            }
            Some(Command::SendReceipt {
                kind,
                uids,
                response,
            }) => {
                let uids: Vec<String> = uids
                    .into_iter()
                    .filter(|uid| self.inbound_uids.contains(uid))
                    .collect();
                let result = if uids.is_empty() || !self.peer_supports_receipt() {
                    Ok(())
                } else {
                    self.send_json(FrameType::Receipt, &ReceiptMessage { kind, uids })
                        .await
                };
                let _ = response.send(result);
            }
            Some(Command::SetReceiptsEnabled { enabled, response }) => {
                self.receipts_enabled = enabled;
                let _ = response.send(Ok(()));
            }
            Some(Command::Rekey { response }) => {
                if let Some(rekey) = self.rekey.as_mut() {
                    rekey.waiters.push(response);
                } else {
                    self.begin_rekey(Some(response)).await?;
                }
            }
            Some(Command::Disconnect { reason, response }) => {
                return Ok(Some(SessionEnd::local(reason, response)));
            }
            None => {
                return Ok(Some(SessionEnd::local(
                    "connection handle dropped".into(),
                    None,
                )));
            }
        }
        Ok(None)
    }

    fn peer_supports_recall(&self) -> bool {
        recall_support(&self.peer_features, self.peer_app_version.as_deref())
            == RecallSupport::Supported
    }

    fn peer_recall_unknown(&self) -> bool {
        recall_support(&self.peer_features, self.peer_app_version.as_deref())
            == RecallSupport::Unknown
    }

    fn peer_supports_receipt(&self) -> bool {
        self.peer_features.iter().any(|f| f == FEATURE_RECEIPT)
    }

    fn peer_supports_typing(&self) -> bool {
        self.peer_features.iter().any(|f| f == FEATURE_TYPING)
    }

    fn peer_supports_presence(&self) -> bool {
        self.peer_features.iter().any(|f| f == FEATURE_PRESENCE)
    }

    /// 序列化并加密发送一个 JSON 载荷
    async fn send_json<T: Serialize>(&mut self, frame_type: FrameType, message: &T) -> Result<()> {
        let payload =
            serde_json::to_vec(message).map_err(|error| Error::Protocol(error.to_string()))?;
        self.send_encrypted(frame_type, &payload).await
    }

    /// 发送携带显示名和能力声明的 Profile
    async fn send_profile(&mut self) -> Result<()> {
        self.send_json(
            FrameType::Profile,
            &ProfileMessage {
                name: self.my_name.clone(),
                features: vec![
                    FEATURE_RECALL.to_string(),
                    FEATURE_FILE.to_string(),
                    FEATURE_RECEIPT.to_string(),
                    FEATURE_TYPING.to_string(),
                    FEATURE_PRESENCE.to_string(),
                ],
                app_version: Some(env!("CARGO_PKG_VERSION").to_string()),
            },
        )
        .await
    }

    async fn handle_frame(&mut self, frame: Frame) -> Result<Option<SessionEnd>> {
        match frame.frame_type {
            FrameType::Data => {
                let epoch = frame.epoch;
                let plaintext = self.decrypt_incoming(&frame)?;
                let message: ChatMessage = serde_json::from_slice(&plaintext)
                    .map_err(|_| Error::Protocol("malformed chat message JSON".into()))?;
                if !message.uid.is_empty() {
                    self.inbound_uids.insert(message.uid.clone());
                }
                // 送达回执：收到即回复，与窗口是否在前台无关（issue #25）
                let ack_uid = (self.receipts_enabled && self.peer_supports_receipt())
                    .then(|| message.uid.clone())
                    .filter(|uid| !uid.is_empty());
                if let Some(uid) = ack_uid {
                    self.send_json(
                        FrameType::Receipt,
                        &ReceiptMessage {
                            kind: "delivered".to_string(),
                            uids: vec![uid],
                        },
                    )
                    .await?;
                }
                let _ = self.events.send(ConnectionEvent::Message {
                    uid: message.uid,
                    from: self.peer_name.clone().unwrap_or_else(|| "对方".into()),
                    content: message.content,
                    timestamp_unix_ms: unix_time_ms(),
                    epoch,
                    reply_to: message.reply_to,
                });
            }
            FrameType::Profile => {
                let plaintext = self.decrypt_incoming(&frame)?;
                let profile: ProfileMessage = serde_json::from_slice(&plaintext)
                    .map_err(|_| Error::Protocol("malformed profile JSON".into()))?;
                let support = recall_support(&profile.features, profile.app_version.as_deref());
                let peer_supports_recall = support == RecallSupport::Supported;
                let peer_recall_unknown = support == RecallSupport::Unknown;
                let peer_supports_file = profile.features.iter().any(|f| f == FEATURE_FILE);
                let peer_supports_receipt = profile.features.iter().any(|f| f == FEATURE_RECEIPT);
                let peer_supports_typing = profile.features.iter().any(|f| f == FEATURE_TYPING);
                let peer_supports_presence = profile.features.iter().any(|f| f == FEATURE_PRESENCE);
                self.peer_features = profile.features;
                self.peer_app_version = profile.app_version;
                update_snapshot(&self.snapshot, |snapshot| {
                    snapshot.peer_supports_recall = peer_supports_recall;
                    snapshot.peer_recall_unknown = peer_recall_unknown;
                    snapshot.peer_supports_file = peer_supports_file;
                    snapshot.peer_supports_receipt = peer_supports_receipt;
                    snapshot.peer_supports_typing = peer_supports_typing;
                    snapshot.peer_supports_presence = peer_supports_presence;
                });
                if profile.name.is_empty() {
                    return Ok(None);
                }
                self.peer_name = Some(profile.name.clone());
                update_snapshot(&self.snapshot, |snapshot| {
                    snapshot.peer_name = Some(profile.name.clone());
                });
                let _ = self.events.send(ConnectionEvent::PeerName {
                    name: profile.name,
                    supports_recall: peer_supports_recall,
                    recall_unknown: peer_recall_unknown,
                    supports_file: peer_supports_file,
                    supports_receipt: peer_supports_receipt,
                    supports_typing: peer_supports_typing,
                    supports_presence: peer_supports_presence,
                });
            }
            // 回执只接受本端发送过的消息标识，其余静默忽略（issue #25）
            FrameType::Receipt => {
                let plaintext = self.decrypt_incoming(&frame)?;
                let Ok(receipt) = serde_json::from_slice::<ReceiptMessage>(&plaintext) else {
                    return Ok(None);
                };
                let uids: Vec<String> = receipt
                    .uids
                    .into_iter()
                    .filter(|uid| self.outbound_uids.contains(uid))
                    .collect();
                if !uids.is_empty() {
                    let _ = self.events.send(ConnectionEvent::Receipt {
                        uids,
                        kind: receipt.kind,
                    });
                }
            }
            FrameType::Typing => {
                let plaintext = self.decrypt_incoming(&frame)?;
                let Ok(typing) = serde_json::from_slice::<TypingMessage>(&plaintext) else {
                    return Ok(None);
                };
                // 限频：停止输入始终生效，开始输入每秒最多处理一次
                let now = Instant::now();
                let limited = typing.active
                    && self
                        .peer_typing_at
                        .is_some_and(|at| now.saturating_duration_since(at) < TYPING_MIN_INTERVAL);
                if limited || typing.active == self.peer_typing {
                    return Ok(None);
                }
                self.peer_typing_at = Some(now);
                self.peer_typing = typing.active;
                let _ = self.events.send(ConnectionEvent::Typing {
                    active: typing.active,
                });
            }
            FrameType::Presence => {
                let plaintext = self.decrypt_incoming(&frame)?;
                let Ok(presence) = serde_json::from_slice::<PresenceMessage>(&plaintext) else {
                    return Ok(None);
                };
                // 焦点状态是电平信号：与上次相同则不重复通知
                if self.peer_focused == Some(presence.focused) {
                    return Ok(None);
                }
                self.peer_focused = Some(presence.focused);
                let _ = self.events.send(ConnectionEvent::Presence {
                    focused: presence.focused,
                });
            }
            FrameType::Rekey => self.handle_rekey(frame).await?,
            FrameType::RekeyRequest => {
                self.decrypt_incoming(&frame)?;
                if self
                    .keys
                    .as_ref()
                    .expect("session keys")
                    .i_am_low_tiebreak()
                    && self.rekey.is_none()
                {
                    self.begin_rekey(None).await?;
                }
            }
            FrameType::Ping => {
                self.decrypt_incoming(&frame)?;
                let should_finish = self.rekey.as_ref().is_some_and(|state| {
                    state.switched && !state.driver && frame.epoch == state.start_epoch + 1
                });
                if should_finish {
                    self.finish_rekey();
                }
            }
            FrameType::Over => {
                let plaintext = self.decrypt_incoming(&frame)?;
                let over: OverMessage = serde_json::from_slice(&plaintext)
                    .map_err(|_| Error::Protocol("malformed OVER JSON".into()))?;
                let _ = self.events.send(ConnectionEvent::Over { kind: over.kind });
            }
            FrameType::Reaction => {
                let plaintext = self.decrypt_incoming(&frame)?;
                let reaction: ReactionMessage = serde_json::from_slice(&plaintext)
                    .map_err(|_| Error::Protocol("malformed reaction JSON".into()))?;
                let _ = self.events.send(ConnectionEvent::Reaction {
                    uid: reaction.uid,
                    reaction: reaction.reaction,
                });
            }
            FrameType::Recall => {
                let plaintext = self.decrypt_incoming(&frame)?;
                let recall: RecallMessage = serde_json::from_slice(&plaintext)
                    .map_err(|_| Error::Protocol("malformed recall JSON".into()))?;
                // 未登记的 uid（不存在或为通用文件）直接忽略，不回任何事件
                if self.inbound_uids.remove(&recall.uid) {
                    self.take_inbound(&recall.uid);
                    let _ = self
                        .events
                        .send(ConnectionEvent::Recall { uid: recall.uid });
                }
            }
            FrameType::AttachmentMeta => self.handle_attachment_meta(frame).await?,
            FrameType::AttachmentChunk => self.handle_attachment_chunk(frame).await?,
            FrameType::AttachmentAbort => self.handle_attachment_abort(frame).await?,
            FrameType::Bye => return Ok(Some(SessionEnd::peer("peer ended the session"))),
            FrameType::Hello | FrameType::Confirm => {
                return Err(Error::Protocol(format!(
                    "unexpected {:?} frame in established session",
                    frame.frame_type
                )));
            }
        }
        Ok(None)
    }

    fn enqueue_attachment(
        &mut self,
        uid: String,
        mime: String,
        width: u32,
        height: u32,
        bytes: Vec<u8>,
    ) -> Result<()> {
        if self.outbound_attachment.is_some() {
            return Err(Error::InvalidInput("已有图片正在发送".into()));
        }
        if bytes.is_empty() || bytes.len() > MAX_ATTACHMENT_SIZE {
            return Err(Error::InvalidInput("图片大小超出限制".into()));
        }
        let size = bytes.len() as u64;
        let chunks = attachment::expected_chunks(size)
            .ok_or_else(|| Error::InvalidInput("图片分片数超出限制".into()))?;
        let meta = AttachmentMeta {
            uid,
            mime,
            size,
            chunks,
            sha256: attachment::sha256_hex(&bytes),
            width,
            height,
            name: None,
        };
        meta.validate()
            .map_err(|error| Error::InvalidInput(error.to_string()))?;
        let meta_payload =
            serde_json::to_vec(&meta).map_err(|error| Error::Protocol(error.to_string()))?;
        if meta_payload.len() > MAX_ATTACHMENT_META_SIZE {
            return Err(Error::InvalidInput("图片元数据过大".into()));
        }
        let event = ConnectionEvent::AttachmentStarted {
            uid: meta.uid.clone(),
            mime: meta.mime.clone(),
            size: meta.size,
            chunks: meta.chunks,
            direction: "outbound".into(),
            from: self.my_name.clone(),
            name: None,
        };
        self.outbound_attachment = Some(OutboundAttachment {
            meta,
            source: OutboundSource::Memory(bytes),
            meta_payload,
            next_chunk: 0,
            meta_sent: false,
            last_progress_chunk: 0,
        });
        let _ = self.events.send(event);
        Ok(())
    }

    /// 通用文件：边读边算哈希，仅保留一个分片在内存中（issue #24）
    async fn enqueue_file(
        &mut self,
        uid: String,
        mime: String,
        name: String,
        path: std::path::PathBuf,
    ) -> Result<()> {
        if self.outbound_attachment.is_some() {
            return Err(Error::InvalidInput("已有附件正在发送".into()));
        }
        let name = attachment::sanitize_file_name(&name);
        if !attachment::is_valid_file_name(&name) {
            return Err(Error::InvalidInput("文件名无效".into()));
        }
        let mime = if attachment::is_valid_file_mime(&mime) {
            mime
        } else {
            "application/octet-stream".to_string()
        };
        let mut file = tokio::fs::File::open(&path)
            .await
            .map_err(|error| Error::InvalidInput(format!("无法读取文件：{error}")))?;
        let size = file
            .metadata()
            .await
            .map_err(|error| Error::InvalidInput(format!("无法读取文件：{error}")))?
            .len();
        if size == 0 || size > attachment::MAX_FILE_SIZE as u64 {
            return Err(Error::InvalidInput("文件为空或超过 200 MB".into()));
        }
        let mut hasher = Sha256::new();
        let mut buffer = vec![0_u8; ATTACHMENT_CHUNK_SIZE];
        let mut remaining = size;
        while remaining > 0 {
            let target = remaining.min(ATTACHMENT_CHUNK_SIZE as u64) as usize;
            file.read_exact(&mut buffer[..target])
                .await
                .map_err(|error| Error::InvalidInput(format!("读取文件失败：{error}")))?;
            hasher.update(&buffer[..target]);
            remaining -= target as u64;
        }
        let file = tokio::fs::File::open(&path)
            .await
            .map_err(|error| Error::InvalidInput(format!("无法读取文件：{error}")))?;
        let chunks = attachment::expected_chunks(size)
            .ok_or_else(|| Error::InvalidInput("文件分片数超出限制".into()))?;
        let meta = AttachmentMeta {
            uid,
            mime,
            size,
            chunks,
            sha256: attachment::hex_digest(hasher.finalize().into()),
            width: 0,
            height: 0,
            name: Some(name),
        };
        meta.validate()
            .map_err(|error| Error::InvalidInput(error.to_string()))?;
        let meta_payload =
            serde_json::to_vec(&meta).map_err(|error| Error::Protocol(error.to_string()))?;
        if meta_payload.len() > MAX_ATTACHMENT_META_SIZE {
            return Err(Error::InvalidInput("文件元数据过大".into()));
        }
        let event = ConnectionEvent::AttachmentStarted {
            uid: meta.uid.clone(),
            mime: meta.mime.clone(),
            size: meta.size,
            chunks: meta.chunks,
            direction: "outbound".into(),
            from: self.my_name.clone(),
            name: meta.name.clone(),
        };
        self.outbound_attachment = Some(OutboundAttachment {
            meta,
            source: OutboundSource::File(file),
            meta_payload,
            next_chunk: 0,
            meta_sent: false,
            last_progress_chunk: 0,
        });
        let _ = self.events.send(event);
        Ok(())
    }

    async fn cancel_attachment(&mut self, uid: String) -> Result<()> {
        if self
            .outbound_attachment
            .as_ref()
            .is_some_and(|attachment| attachment.meta.uid == uid)
        {
            let attachment = self.outbound_attachment.take().expect("checked");
            if attachment.meta_sent {
                let _ = self
                    .send_abort(&uid, AttachmentAbortReason::Cancelled)
                    .await;
            }
            self.emit_attachment_failed(&uid, AttachmentAbortReason::Cancelled);
            return Ok(());
        }
        if self.take_inbound(&uid).is_some() {
            let _ = self
                .send_abort(&uid, AttachmentAbortReason::Cancelled)
                .await;
            self.emit_attachment_failed(&uid, AttachmentAbortReason::Cancelled);
            return Ok(());
        }
        Err(Error::InvalidInput("附件不存在或已结束".into()))
    }

    /// 移除入站附件并删除其临时文件
    fn take_inbound(&mut self, uid: &str) -> Option<InboundAttachment> {
        let mut inbound = self.inbound_attachments.remove(uid)?;
        // 未完成的图片缓冲属于明文，移除前覆写（issue #26）
        if let InboundSink::Memory(buffer) = &mut inbound.sink {
            use zeroize::Zeroize;
            buffer.zeroize();
        }
        if let InboundSink::File(state) = &inbound.sink {
            let path = state.path.clone();
            tokio::spawn(async move {
                let _ = tokio::fs::remove_file(path).await;
            });
        }
        Some(inbound)
    }

    /// 会话结束时删除本连接的入站文件临时目录
    async fn cleanup_temp_files(&self) {
        if let Some(dir) = &self.temp_dir {
            let _ = tokio::fs::remove_dir_all(dir).await;
        }
    }

    /// 为入站通用文件创建临时文件；目录按进程 + 连接隔离，互不影响
    async fn open_temp_file(&mut self, uid: &str) -> Result<(tokio::fs::File, std::path::PathBuf)> {
        if self.temp_dir.is_none() {
            let dir = attachment::temp_dir().join(rand::random::<u64>().to_string());
            tokio::fs::create_dir_all(&dir).await?;
            self.temp_dir = Some(dir);
        }
        let path = self
            .temp_dir
            .as_ref()
            .expect("temp dir")
            .join(format!("{uid}.part"));
        // 同一 uid 不可能并存，残留文件直接覆盖
        let file = tokio::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&path)
            .await?;
        Ok((file, path))
    }

    async fn pump_outbound_attachment(&mut self, max_chunks: usize) -> Result<()> {
        for _ in 0..max_chunks {
            let Some(state) = self.outbound_attachment.as_ref() else {
                return Ok(());
            };
            if !state.meta_sent {
                let payload = state.meta_payload.clone();
                self.send_encrypted(FrameType::AttachmentMeta, &payload)
                    .await?;
                if let Some(state) = self.outbound_attachment.as_mut() {
                    state.meta_sent = true;
                }
                continue;
            }

            let (uid, index, chunk_len, size, chunks) = {
                let state = self.outbound_attachment.as_ref().expect("checked");
                let start = state.next_chunk as usize * ATTACHMENT_CHUNK_SIZE;
                let end = (start + ATTACHMENT_CHUNK_SIZE).min(state.meta.size as usize);
                (
                    state.meta.uid.clone(),
                    state.next_chunk,
                    end - start,
                    state.meta.size,
                    state.meta.chunks,
                )
            };
            let payload = {
                let state = self.outbound_attachment.as_mut().expect("checked");
                let mut chunk = vec![0_u8; chunk_len];
                match &mut state.source {
                    OutboundSource::Memory(bytes) => {
                        let start = index as usize * ATTACHMENT_CHUNK_SIZE;
                        chunk.copy_from_slice(&bytes[start..start + chunk_len]);
                    }
                    OutboundSource::File(file) => {
                        if let Err(error) = file.read_exact(&mut chunk).await {
                            // 发送过程中文件被删除或改动：按本地取消处理，并通知对端
                            self.outbound_attachment = None;
                            let _ = self
                                .send_abort(&uid, AttachmentAbortReason::Cancelled)
                                .await;
                            self.emit_attachment_failed(&uid, AttachmentAbortReason::Cancelled);
                            return Err(Error::InvalidInput(format!("读取发送文件失败：{error}")));
                        }
                    }
                }
                attachment::encode_attachment_chunk(&uid, index, &chunk)?
            };
            self.send_encrypted(FrameType::AttachmentChunk, &payload)
                .await?;

            let (finished, progress) = {
                let state = self.outbound_attachment.as_mut().expect("checked");
                state.next_chunk += 1;
                let finished = state.next_chunk >= chunks;
                let progress = if !finished && state.next_chunk - state.last_progress_chunk >= 8 {
                    state.last_progress_chunk = state.next_chunk;
                    Some(((state.next_chunk as u64) * ATTACHMENT_CHUNK_SIZE as u64).min(size))
                } else {
                    None
                };
                (finished, progress)
            };
            if let Some(transferred) = progress {
                let _ = self.events.send(ConnectionEvent::AttachmentProgress {
                    uid: uid.clone(),
                    transferred,
                    total: size,
                });
            }
            if finished {
                self.outbound_attachment = None;
                let _ = self.events.send(ConnectionEvent::AttachmentSent { uid });
                return Ok(());
            }
        }
        Ok(())
    }

    async fn handle_attachment_meta(&mut self, frame: Frame) -> Result<()> {
        let plaintext = self.decrypt_incoming(&frame)?;
        if plaintext.len() > MAX_ATTACHMENT_META_SIZE {
            diag::emit(DiagLevel::Warn, "attachment_meta_ignored", "too large");
            return Ok(());
        }
        let Ok(meta) = serde_json::from_slice::<AttachmentMeta>(&plaintext) else {
            diag::emit(DiagLevel::Warn, "attachment_meta_ignored", "malformed");
            return Ok(());
        };
        if !attachment::validate_attachment_uid(&meta.uid) {
            diag::emit(DiagLevel::Warn, "attachment_meta_ignored", "invalid uid");
            return Ok(());
        }
        if meta.validate().is_err() {
            let reason = Self::meta_error_reason(&meta);
            let _ = self.send_abort(&meta.uid, reason).await;
            self.emit_attachment_failed(&meta.uid, reason);
            return Ok(());
        }
        if self.inbound_attachments.contains_key(&meta.uid) {
            let _ = self
                .send_abort(&meta.uid, AttachmentAbortReason::Duplicate)
                .await;
            self.emit_attachment_failed(&meta.uid, AttachmentAbortReason::Duplicate);
            return Ok(());
        }
        if self.inbound_attachments.len() >= MAX_ACTIVE_INBOUND_ATTACHMENTS {
            let _ = self
                .send_abort(&meta.uid, AttachmentAbortReason::Busy)
                .await;
            self.emit_attachment_failed(&meta.uid, AttachmentAbortReason::Busy);
            return Ok(());
        }

        let uid = meta.uid.clone();
        // 图片始终可撤回；通用文件由 FILE_RECALL_ENABLED 开关控制（当前关闭）。
        // 未登记的 uid 收到的撤回请求会被忽略。
        if meta.is_image() || FILE_RECALL_ENABLED {
            self.inbound_uids.insert(uid.clone());
        }
        let mime = meta.mime.clone();
        let name = meta.name.clone();
        let size = meta.size;
        let chunks = meta.chunks;
        let sink = if meta.is_image() {
            let capacity = (meta.size as usize).min(1024 * 1024);
            InboundSink::Memory(Vec::with_capacity(capacity))
        } else {
            let next = self.inbound_file_bytes.saturating_add(meta.size);
            if next > attachment::MAX_SESSION_FILE_BYTES {
                let _ = self
                    .send_abort(&uid, AttachmentAbortReason::StorageUnavailable)
                    .await;
                self.emit_attachment_failed(&uid, AttachmentAbortReason::StorageUnavailable);
                return Ok(());
            }
            self.inbound_file_bytes = next;
            match self.open_temp_file(&uid).await {
                Ok((file, path)) => InboundSink::File(Box::new(InboundFile {
                    file,
                    hasher: Sha256::new(),
                    path,
                })),
                Err(_) => {
                    // 临时目录不可写：不中断会话，只拒绝这一个文件
                    let _ = self
                        .send_abort(&uid, AttachmentAbortReason::StorageUnavailable)
                        .await;
                    self.emit_attachment_failed(&uid, AttachmentAbortReason::StorageUnavailable);
                    return Ok(());
                }
            }
        };
        self.inbound_attachments.insert(
            uid.clone(),
            InboundAttachment {
                meta,
                sink,
                next_chunk: 0,
                last_at: Instant::now(),
                last_progress_chunk: 0,
            },
        );
        let _ = self.events.send(ConnectionEvent::AttachmentStarted {
            uid,
            mime,
            size,
            chunks,
            direction: "inbound".into(),
            from: self.peer_name.clone().unwrap_or_else(|| "对方".into()),
            name,
        });
        Ok(())
    }

    async fn handle_attachment_chunk(&mut self, frame: Frame) -> Result<()> {
        let plaintext = self.decrypt_incoming(&frame)?;
        let Ok(chunk) = attachment::parse_attachment_chunk(&plaintext) else {
            diag::emit(DiagLevel::Warn, "attachment_chunk_ignored", "malformed");
            return Ok(());
        };
        let uid = chunk.uid.to_string();
        let index = chunk.index;
        let data_len = chunk.data.len();
        if !self.inbound_attachments.contains_key(&uid) {
            diag::emit(
                DiagLevel::Warn,
                "attachment_chunk_unexpected",
                "no active inbound attachment",
            );
            let _ = self.send_abort(&uid, AttachmentAbortReason::Protocol).await;
            return Ok(());
        }

        let mut failure = None;
        let mut progress = None;
        let mut completed = false;
        {
            let inbound = self.inbound_attachments.get_mut(&uid).expect("checked");
            if index != inbound.next_chunk || inbound.meta.validate_chunk(index, data_len).is_err()
            {
                failure = Some(AttachmentAbortReason::Protocol);
            } else if index == 0 && matches!(inbound.sink, InboundSink::Memory(_)) {
                match attachment::sniff_image_mime(chunk.data) {
                    Some(mime) => inbound.meta.mime = mime.to_string(),
                    None => failure = Some(AttachmentAbortReason::UnsupportedType),
                }
            }
            if failure.is_none() {
                let append = match &mut inbound.sink {
                    InboundSink::Memory(buffer) => {
                        buffer.extend_from_slice(chunk.data);
                        Ok(())
                    }
                    InboundSink::File(state) => match state.file.write_all(chunk.data).await {
                        Ok(()) => {
                            state.hasher.update(chunk.data);
                            Ok(())
                        }
                        Err(_) => Err(()),
                    },
                };
                if append.is_err() {
                    failure = Some(AttachmentAbortReason::Protocol);
                } else {
                    inbound.next_chunk += 1;
                    inbound.last_at = Instant::now();
                    if inbound.next_chunk == inbound.meta.chunks {
                        completed = true;
                    } else if inbound.next_chunk - inbound.last_progress_chunk >= 8 {
                        inbound.last_progress_chunk = inbound.next_chunk;
                        progress = Some((
                            ((inbound.next_chunk as u64) * ATTACHMENT_CHUNK_SIZE as u64)
                                .min(inbound.meta.size),
                            inbound.meta.size,
                        ));
                    }
                }
            }
        }

        if let Some(reason) = failure {
            self.take_inbound(&uid);
            let _ = self.send_abort(&uid, reason).await;
            self.emit_attachment_failed(&uid, reason);
            return Ok(());
        }
        if let Some((transferred, total)) = progress {
            let _ = self.events.send(ConnectionEvent::AttachmentProgress {
                uid: uid.clone(),
                transferred,
                total,
            });
        }
        if completed {
            // 接收完成：直接移出表，临时文件保留给用户保存（校验失败时下面另行删除）
            let inbound = self.inbound_attachments.remove(&uid).expect("checked");
            let (valid, path, bytes) = match inbound.sink {
                InboundSink::Memory(buffer) => {
                    let valid = buffer.len() as u64 == inbound.meta.size
                        && attachment::sha256_hex(&buffer) == inbound.meta.sha256;
                    (valid, None, buffer)
                }
                InboundSink::File(mut state) => {
                    let flushed = state.file.flush().await.is_ok();
                    let valid = flushed
                        && attachment::hex_digest(state.hasher.finalize().into())
                            == inbound.meta.sha256;
                    (valid, Some(state.path), Vec::new())
                }
            };
            if !valid {
                if let Some(path) = &path {
                    let _ = tokio::fs::remove_file(path).await;
                }
                let _ = self
                    .send_abort(&uid, AttachmentAbortReason::HashMismatch)
                    .await;
                self.emit_attachment_failed(&uid, AttachmentAbortReason::HashMismatch);
            } else {
                let _ = self.events.send(ConnectionEvent::AttachmentReceived {
                    uid,
                    mime: inbound.meta.mime,
                    size: inbound.meta.size,
                    width: inbound.meta.width,
                    height: inbound.meta.height,
                    bytes,
                    name: inbound.meta.name,
                    path,
                });
            }
        }
        Ok(())
    }

    async fn handle_attachment_abort(&mut self, frame: Frame) -> Result<()> {
        let plaintext = self.decrypt_incoming(&frame)?;
        let Ok(abort) = serde_json::from_slice::<AttachmentAbort>(&plaintext) else {
            return Ok(());
        };
        if self
            .outbound_attachment
            .as_ref()
            .is_some_and(|attachment| attachment.meta.uid == abort.uid)
        {
            self.outbound_attachment = None;
            self.emit_attachment_failed(&abort.uid, abort.reason);
        } else if self.take_inbound(&abort.uid).is_some() {
            self.emit_attachment_failed(&abort.uid, abort.reason);
        }
        Ok(())
    }

    async fn send_abort(&mut self, uid: &str, reason: AttachmentAbortReason) -> Result<()> {
        if self.keys.is_none() || self.writer.is_none() {
            return Ok(());
        }
        let payload = serde_json::to_vec(&AttachmentAbort {
            uid: uid.to_string(),
            reason,
        })
        .map_err(|error| Error::Protocol(error.to_string()))?;
        self.send_encrypted(FrameType::AttachmentAbort, &payload)
            .await
    }

    fn emit_attachment_failed(&self, uid: &str, reason: AttachmentAbortReason) {
        diag::emit(DiagLevel::Warn, "attachment_failed", reason.as_str());
        let _ = self.events.send(ConnectionEvent::AttachmentFailed {
            uid: uid.to_string(),
            reason: reason.as_str().to_string(),
        });
    }

    fn meta_error_reason(meta: &AttachmentMeta) -> AttachmentAbortReason {
        let limit = if meta.is_image() {
            MAX_ATTACHMENT_SIZE as u64
        } else {
            attachment::MAX_FILE_SIZE as u64
        };
        if meta.size == 0 || meta.size > limit {
            AttachmentAbortReason::TooLarge
        } else if !meta.is_image()
            && (!attachment::is_valid_file_mime(&meta.mime)
                || !meta
                    .name
                    .as_deref()
                    .is_some_and(attachment::is_valid_file_name))
        {
            AttachmentAbortReason::UnsupportedType
        } else {
            AttachmentAbortReason::Protocol
        }
    }

    fn decrypt_incoming(&mut self, frame: &Frame) -> Result<Vec<u8>> {
        let current = self.keys.as_ref().ok_or(Error::NotEstablished)?;
        let keys = if frame.epoch == current.epoch {
            current
        } else if self
            .previous_recv_keys
            .as_ref()
            .is_some_and(|previous| previous.epoch == frame.epoch)
        {
            self.previous_recv_keys.as_ref().expect("previous keys")
        } else {
            return Err(Error::Protocol(format!(
                "unknown key epoch {}",
                frame.epoch
            )));
        };
        let plaintext = open(
            keys.peer_key(),
            keys.peer_nonce_base(),
            frame.frame_type,
            frame.epoch,
            &frame.payload,
        )?;
        let counter = u32::from_be_bytes(frame.payload[..4].try_into().expect("open checked size"));
        let last = self.recv_counters.get(&frame.epoch).copied().unwrap_or(0);
        if counter <= last {
            return Err(Error::Protocol(
                "replayed or out-of-order encrypted frame".into(),
            ));
        }
        self.recv_counters.insert(frame.epoch, counter);
        Ok(plaintext)
    }

    async fn send_encrypted(&mut self, frame_type: FrameType, plaintext: &[u8]) -> Result<()> {
        let keys = self.keys.as_ref().ok_or(Error::NotEstablished)?;
        let counter = self
            .send_counter
            .checked_add(1)
            .ok_or_else(|| Error::Protocol("send counter exhausted; rekey required".into()))?;
        let payload = seal(
            keys.my_key(),
            keys.my_nonce_base(),
            counter,
            frame_type,
            keys.epoch,
            plaintext,
        )?;
        let frame = Frame::new(frame_type, keys.epoch, payload)?;
        let writer = self.writer.as_mut().ok_or(Error::Closed)?;
        self.send_counter = counter;
        write_frame(writer, &frame).await?;
        self.last_send = Instant::now();
        Ok(())
    }

    async fn begin_rekey(&mut self, waiter: Option<Response>) -> Result<()> {
        let keys = self.keys.as_ref().ok_or(Error::NotEstablished)?;
        let epoch = keys.epoch;
        let driver = keys.i_am_low_tiebreak();
        let state = RekeyState::new(epoch, driver, waiter)?;
        let hello = state.my_hello.clone();
        self.rekey = Some(state);
        if driver {
            self.send_encrypted(FrameType::Rekey, &hello).await?;
        } else {
            self.send_encrypted(FrameType::RekeyRequest, &[]).await?;
        }
        Ok(())
    }

    async fn handle_rekey(&mut self, frame: Frame) -> Result<()> {
        let current_epoch = self.keys.as_ref().ok_or(Error::NotEstablished)?.epoch;
        if frame.epoch < current_epoch {
            let duplicate_previous = self
                .previous_recv_keys
                .as_ref()
                .is_some_and(|keys| keys.epoch == frame.epoch)
                && frame.epoch.checked_add(1) == Some(current_epoch);
            if duplicate_previous {
                diag::emit(
                    DiagLevel::Warn,
                    "rekey_ignored",
                    format!("duplicate Rekey from previous epoch {}", frame.epoch),
                );
                return Ok(());
            }
        }
        if frame.epoch != current_epoch {
            return Err(Error::Protocol(format!(
                "invalid Rekey epoch {}",
                frame.epoch
            )));
        }
        let plaintext = self.decrypt_incoming(&frame)?;
        let peer = parse_hello_payload(&plaintext)?;
        if self.rekey.is_none() {
            let driver = self
                .keys
                .as_ref()
                .expect("session keys")
                .i_am_low_tiebreak();
            self.rekey = Some(RekeyState::new(current_epoch, driver, None)?);
        }

        let (next, my_hello, driver) = {
            let current = self.keys.as_ref().expect("session keys");
            let rekey = self.rekey.as_mut().expect("rekey state");
            if rekey.start_epoch != current_epoch || rekey.switched {
                return Err(Error::Protocol("conflicting Rekey state".into()));
            }
            let ephemeral = rekey
                .ephemeral
                .take()
                .ok_or_else(|| Error::Protocol("duplicate current-epoch Rekey".into()))?;
            let own = parse_hello_payload(&rekey.my_hello)?;
            let shared = ephemeral.shared_secret(&peer.public_spki)?;
            let transcript = build_next_transcript(
                current,
                &own.public_spki,
                &own.nonce,
                &peer.public_spki,
                &peer.nonce,
            );
            let material = derive_material(&shared, &self.psk, &transcript, current_epoch + 1)?;
            let next = SessionKeys::new(
                material,
                current_epoch + 1,
                transcript,
                current.i_am_a,
                current.my_tiebreak,
                current.peer_tiebreak,
            );
            (next, rekey.my_hello.clone(), rekey.driver)
        };

        if !driver {
            self.send_encrypted(FrameType::Rekey, &my_hello).await?;
        }
        let previous = self.keys.take().expect("session keys");
        let previous_epoch = previous.epoch;
        self.previous_recv_keys = Some(previous);
        self.recv_counters
            .retain(|epoch, _| *epoch == previous_epoch || *epoch == current_epoch + 1);
        self.keys = Some(next);
        self.send_counter = 0;
        self.reset_rotation();
        if let Some(rekey) = self.rekey.as_mut() {
            rekey.switched = true;
        }
        let keys = self.keys.as_ref().expect("next keys");
        let epoch = keys.epoch;
        let fingerprint = keys.fingerprint();
        let next_rotation_unix_ms = self.next_rotation_unix_ms;
        update_snapshot(&self.snapshot, |snapshot| {
            snapshot.epoch = epoch;
            snapshot.fingerprint = fingerprint.clone();
            snapshot.next_rotation_unix_ms = Some(next_rotation_unix_ms);
        });
        let _ = self.events.send(ConnectionEvent::KeyRotated {
            epoch,
            fingerprint,
            next_rotation_unix_ms,
        });

        if driver {
            self.send_encrypted(FrameType::Ping, &[]).await?;
            self.finish_rekey();
        }
        Ok(())
    }

    fn finish_rekey(&mut self) {
        if let Some(mut rekey) = self.rekey.take() {
            for waiter in rekey.waiters.drain(..) {
                let _ = waiter.send(Ok(()));
            }
            diag::emit(
                DiagLevel::Info,
                "rekey_finished",
                format!("epoch={}", self.keys.as_ref().map_or(0, |keys| keys.epoch)),
            );
        }
    }

    fn expire_rekey(&mut self) {
        if let Some(mut rekey) = self.rekey.take() {
            for waiter in rekey.waiters.drain(..) {
                let _ = waiter.send(Err(Error::Timeout("rekey")));
            }
            diag::emit(
                DiagLevel::Warn,
                "rekey_expired",
                format!("epoch={}", rekey.start_epoch),
            );
        }
    }

    async fn maintenance(&mut self) -> Result<()> {
        if self.last_receive.elapsed() > Duration::from_secs(self.options.dead_seconds) {
            return Err(Error::Timeout("connection dead timeout"));
        }
        if self.rekey.is_none() {
            let stalled: Vec<String> = self
                .inbound_attachments
                .iter()
                .filter(|(_, attachment)| {
                    attachment.last_at.elapsed()
                        > Duration::from_secs(ATTACHMENT_STALL_TIMEOUT_SECS)
                })
                .map(|(uid, _)| uid.clone())
                .collect();
            for uid in stalled {
                self.take_inbound(&uid);
                let _ = self.send_abort(&uid, AttachmentAbortReason::Timeout).await;
                self.emit_attachment_failed(&uid, AttachmentAbortReason::Timeout);
            }
        }
        // Ping 没有应答帧，所以保活必须以“本端多久没发”为准，两侧各自独立保活，
        // 不能依赖“多久没收到”，否则持续 ping 的一方会把对方的接收时间不断刷新，
        // 对方永远不需要 ping，而自己最终触发 dead timeout。
        if self.last_send.elapsed() >= Duration::from_secs(self.options.keep_alive_seconds) {
            self.send_encrypted(FrameType::Ping, &[]).await?;
        }
        Ok(())
    }

    fn rotation_period(&self) -> Duration {
        Duration::from_secs(u64::from(self.options.rotation_minutes) * 60)
    }

    fn reset_rotation(&mut self) {
        self.rotation_deadline = Instant::now() + self.rotation_period();
        self.next_rotation_unix_ms = unix_time_ms()
            .saturating_add((self.rotation_period().as_millis()).min(i64::MAX as u128) as i64);
    }

    // 诊断字段只包含数值和枚举，不得加入消息内容、昵称、房间码等会话数据。
    fn diag_context(&self) -> String {
        let epoch = self.keys.as_ref().map(|keys| keys.epoch);
        let recv_frames = epoch
            .and_then(|epoch| self.recv_counters.get(&epoch))
            .copied()
            .unwrap_or(0);
        format!(
            "established_ms={} epoch={} since_rx_ms={} since_tx_ms={} sent_frames={} recv_frames={} rekey_in_progress={}",
            self.established_at.map_or(-1, |at| at.elapsed().as_millis() as i64),
            epoch.map_or(-1, |epoch| epoch as i64),
            self.last_receive.elapsed().as_millis(),
            self.last_send.elapsed().as_millis(),
            self.send_counter,
            recv_frames,
            self.rekey.is_some()
        )
    }

    fn report_session_end(&self, result: &Result<SessionEnd>) {
        let (level, source, reason) = match result {
            Ok(end) => (
                DiagLevel::Info,
                if end.notify_peer { "local" } else { "peer" },
                end.reason.clone(),
            ),
            Err(error) => (DiagLevel::Warn, "error", error.to_string()),
        };
        diag::emit(
            level,
            "session_ended",
            format!("source={source} reason={reason} {}", self.diag_context()),
        );
    }

    async fn finalize(&mut self, end: SessionEnd) {
        if end.notify_peer && self.writer.is_some() && self.keys.is_some() {
            let _ = tokio::time::timeout(
                DISCONNECT_WRITE_TIMEOUT,
                self.send_encrypted(FrameType::Bye, &[]),
            )
            .await;
        }
        if let Some(task) = self.reader_task.take() {
            task.abort();
            let _ = task.await;
        }
        self.reader = None;
        if let Some(writer) = self.writer.as_mut() {
            let _ = tokio::time::timeout(DISCONNECT_WRITE_TIMEOUT, writer.shutdown()).await;
        }
        self.writer = None;
        self.rekey = None;
        self.outbound_attachment = None;
        self.inbound_attachments.clear();
        self.inbound_uids.clear();
        // 回执与输入状态都是会话内的临时状态，断开后不得影响下一次会话
        self.outbound_uids.clear();
        self.peer_typing = false;
        self.peer_typing_at = None;
        self.peer_focused = None;
        self.cleanup_temp_files().await;
        self.keys = None;
        self.previous_recv_keys = None;
        self.recv_counters.clear();
        update_snapshot(&self.snapshot, |snapshot| {
            snapshot.state = ConnState::Closed;
            snapshot.next_rotation_unix_ms = None;
        });
        let _ = self
            .events
            .send(ConnectionEvent::Disconnected { reason: end.reason });
        if let Some(response) = end.response {
            let _ = response.send(Ok(()));
        }
    }
}

fn spawn_actor(actor: Actor, mode: StartMode) {
    let task = tokio::spawn(run_actor(actor, mode));
    // 连接任务 panic 时事件流会无声中断，界面停在旧状态，只能靠日志发现。
    tokio::spawn(async move {
        if task.await.is_err() {
            diag::emit(DiagLevel::Error, "actor_panic", "connection task panicked");
        }
    });
}

async fn run_actor(mut actor: Actor, mode: StartMode) {
    let result = actor.start(mode).await;
    actor.report_session_end(&result);
    let end = match result {
        Ok(end) => end,
        Err(error) => SessionEnd::peer(error.to_string()),
    };
    actor.finalize(end).await;
}

async fn reader_loop(mut reader: OwnedReadHalf, sender: mpsc::Sender<ReaderEvent>) {
    loop {
        match read_frame(&mut reader).await {
            Ok(Some(frame)) => {
                if sender.send(ReaderEvent::Frame(frame)).await.is_err() {
                    return;
                }
            }
            Ok(None) => {
                let _ = sender.send(ReaderEvent::Closed).await;
                return;
            }
            Err(error) => {
                let _ = sender.send(ReaderEvent::Error(error)).await;
                return;
            }
        }
    }
}

async fn perform_handshake(stream: &mut TcpStream, psk: &str, i_am_a: bool) -> Result<SessionKeys> {
    let ephemeral = EphemeralKey::generate()?;
    let hello = ephemeral.hello_payload()?;
    let peer_frame = if i_am_a {
        write_frame(stream, &Frame::new(FrameType::Hello, 0, hello.clone())?).await?;
        expect_frame(stream, FrameType::Hello).await?
    } else {
        let peer = expect_frame(stream, FrameType::Hello).await?;
        write_frame(stream, &Frame::new(FrameType::Hello, 0, hello.clone())?).await?;
        peer
    };
    let peer = parse_hello_payload(&peer_frame.payload)?;
    let transcript = build_transcript(
        ephemeral.public_spki(),
        ephemeral.nonce(),
        &peer.public_spki,
        &peer.nonce,
        i_am_a,
    );
    let shared = ephemeral.shared_secret(&peer.public_spki)?;
    let material = derive_material(&shared, psk, &transcript, 0)?;

    let mut my_tiebreak = [0_u8; TIEBREAK_SIZE];
    OsRng.fill_bytes(&mut my_tiebreak);
    let my_mac = build_confirm_mac(&material.confirm_key, &transcript, i_am_a);
    let mut confirm = [0_u8; CONFIRM_MAC_SIZE + TIEBREAK_SIZE];
    confirm[..CONFIRM_MAC_SIZE].copy_from_slice(&my_mac);
    confirm[CONFIRM_MAC_SIZE..].copy_from_slice(&my_tiebreak);

    let peer_tiebreak = if i_am_a {
        write_frame(
            stream,
            &Frame::new(FrameType::Confirm, 0, confirm.to_vec())?,
        )
        .await?;
        let peer = expect_frame(stream, FrameType::Confirm).await?;
        verify_peer_confirm(&peer, &material.confirm_key, &transcript, i_am_a)?
    } else {
        let peer = expect_frame(stream, FrameType::Confirm).await?;
        let peer_tiebreak = verify_peer_confirm(&peer, &material.confirm_key, &transcript, i_am_a)?;
        write_frame(
            stream,
            &Frame::new(FrameType::Confirm, 0, confirm.to_vec())?,
        )
        .await?;
        peer_tiebreak
    };
    Ok(SessionKeys::new(
        material,
        0,
        transcript,
        i_am_a,
        my_tiebreak,
        peer_tiebreak,
    ))
}

async fn expect_frame(stream: &mut TcpStream, frame_type: FrameType) -> Result<Frame> {
    let frame = read_frame(stream)
        .await?
        .ok_or_else(|| Error::Protocol("peer closed during handshake".into()))?;
    if frame.frame_type != frame_type {
        return Err(Error::Protocol(format!(
            "expected {frame_type:?}, received {:?}",
            frame.frame_type
        )));
    }
    Ok(frame)
}

fn verify_peer_confirm(
    frame: &Frame,
    confirm_key: &[u8; 32],
    transcript: &[u8; 32],
    i_am_a: bool,
) -> Result<[u8; TIEBREAK_SIZE]> {
    if frame.payload.len() != CONFIRM_MAC_SIZE + TIEBREAK_SIZE {
        return Err(Error::Protocol("invalid Confirm payload length".into()));
    }
    verify_confirm_mac(
        confirm_key,
        transcript,
        !i_am_a,
        &frame.payload[..CONFIRM_MAC_SIZE],
    )?;
    Ok(frame.payload[CONFIRM_MAC_SIZE..]
        .try_into()
        .expect("checked tiebreak length"))
}

fn unix_time_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_keys(epoch: u32) -> SessionKeys {
        let material = derive_material(&[7; 32], "test-psk", &[9; 32], epoch).unwrap();
        SessionKeys::new(material, epoch, [9; 32], true, [1; 8], [2; 8])
    }

    fn test_actor() -> Actor {
        test_actor_with_events().0
    }

    fn test_actor_with_events() -> (Actor, mpsc::UnboundedReceiver<ConnectionEvent>) {
        let (events, receiver) = mpsc::unbounded_channel();
        let (_, commands) = mpsc::channel(1);
        let snapshot = Arc::new(RwLock::new(ConnectionSnapshot::new(
            ConnState::Established,
            None,
        )));
        let mut actor = Actor::new(
            Zeroizing::new("test-psk".into()),
            "test".into(),
            SecureChatOptions::default(),
            events,
            snapshot,
            commands,
        );
        actor.keys = Some(test_keys(0));
        (actor, receiver)
    }

    fn sealed(actor: &Actor, frame_type: FrameType, counter: u32, payload: &[u8]) -> Frame {
        let keys = actor.keys.as_ref().unwrap();
        let payload = seal(
            keys.peer_key(),
            keys.peer_nonce_base(),
            counter,
            frame_type,
            keys.epoch,
            payload,
        )
        .unwrap();
        Frame::new(frame_type, keys.epoch, payload).unwrap()
    }

    /// 解密本端发出的帧，用于断言载荷内容
    fn outgoing_plaintext(actor: &Actor, frame: &Frame) -> String {
        let keys = actor.keys.as_ref().unwrap();
        String::from_utf8(
            open(
                keys.my_key(),
                keys.my_nonce_base(),
                frame.frame_type,
                frame.epoch,
                &frame.payload,
            )
            .unwrap(),
        )
        .unwrap()
    }

    /// 读取对端（测试中的本地 TCP 服务端）在限时内收到的下一帧；超时返回 `Ok(None)`
    async fn next_wire_frame(read: &mut OwnedReadHalf) -> Result<Option<Frame>> {
        match tokio::time::timeout(Duration::from_millis(500), read_frame(read)).await {
            Ok(result) => result,
            Err(_) => Ok(None),
        }
    }

    /// 在 attach_writer 基础上返回服务端读写半部，用于读取本端实际发出的帧
    async fn attach_writer_and_peer(actor: &mut Actor) -> (OwnedWriteHalf, OwnedReadHalf) {
        let (server, _client_read) = attach_writer(actor).await;
        let (peer_read, peer_write) = server.into_split();
        (peer_write, peer_read)
    }

    #[tokio::test]
    async fn receipt_and_typing_frames_require_peer_capability() {
        let (mut actor, mut events) = test_actor_with_events();
        let (_peer_write, mut peer_read) = attach_writer_and_peer(&mut actor).await;

        // 对端尚未声明能力：不发送任何帧，旧版对端不会因未知帧类型断开
        actor
            .handle_command(Some(Command::SendTyping {
                active: true,
                response: oneshot::channel().0,
            }))
            .await
            .unwrap();
        assert!(
            next_wire_frame(&mut peer_read).await.unwrap().is_none(),
            "未声明能力时不应发出任何帧"
        );

        actor
            .handle_frame(sealed(
                &actor,
                FrameType::Profile,
                1,
                br#"{"name":"peer","features":["receipt","typing"]}"#,
            ))
            .await
            .unwrap();
        {
            let snapshot = actor.snapshot.read().unwrap();
            assert!(snapshot.peer_supports_receipt && snapshot.peer_supports_typing);
        }

        // 声明能力后：输入状态帧正常发出
        actor
            .handle_command(Some(Command::SendTyping {
                active: true,
                response: oneshot::channel().0,
            }))
            .await
            .unwrap();
        assert_eq!(
            next_wire_frame(&mut peer_read)
                .await
                .unwrap()
                .map(|frame| frame.frame_type),
            Some(FrameType::Typing)
        );
        actor
            .handle_command(Some(Command::SendMessage {
                uid: "own-1".to_string(),
                content: "hello".to_string(),
                reply_to: None,
                response: oneshot::channel().0,
            }))
            .await
            .unwrap();
        assert_eq!(
            next_wire_frame(&mut peer_read)
                .await
                .unwrap()
                .map(|frame| frame.frame_type),
            Some(FrameType::Data)
        );

        // 收到消息后自动回复送达回执，且只含消息标识
        actor
            .handle_frame(sealed(
                &actor,
                FrameType::Data,
                2,
                br#"{"uid":"m-1","content":"hi"}"#,
            ))
            .await
            .unwrap();
        let ack = next_wire_frame(&mut peer_read)
            .await
            .unwrap()
            .expect("delivered receipt");
        assert_eq!(ack.frame_type, FrameType::Receipt);
        let ack_plaintext = outgoing_plaintext(&actor, &ack);
        assert!(ack_plaintext.contains(r#""delivered""#));
        assert!(ack_plaintext.contains("m-1"));
        assert!(!ack_plaintext.contains("hi"));

        // 对端回执：只接受本端发送过的消息标识
        actor
            .handle_frame(sealed(
                &actor,
                FrameType::Receipt,
                3,
                br#"{"kind":"read","uids":["bogus","own-1"]}"#,
            ))
            .await
            .unwrap();
        // 输入状态：开始输入限频，停止输入始终生效
        actor
            .handle_frame(sealed(&actor, FrameType::Typing, 4, br#"{"active":true}"#))
            .await
            .unwrap();
        actor
            .handle_frame(sealed(&actor, FrameType::Typing, 5, br#"{"active":true}"#))
            .await
            .unwrap();
        actor
            .handle_frame(sealed(&actor, FrameType::Typing, 6, br#"{"active":false}"#))
            .await
            .unwrap();

        let mut kinds = Vec::new();
        while let Ok(event) = events.try_recv() {
            // Profile 带来的昵称事件与本测试无关
            if matches!(event, ConnectionEvent::PeerName { .. }) {
                continue;
            }
            kinds.push(match event {
                ConnectionEvent::Receipt { uids, kind } => format!("receipt:{kind}:{uids:?}"),
                ConnectionEvent::Typing { active } => format!("typing:{active}"),
                ConnectionEvent::Message { uid, .. } => format!("message:{uid}"),
                other => format!("{other:?}"),
            });
        }
        assert_eq!(
            kinds,
            [
                "message:m-1".to_string(),
                r#"receipt:read:["own-1"]"#.to_string(),
                "typing:true".to_string(),
                "typing:false".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn presence_frames_require_peer_capability_and_ignore_repeated_state() {
        let (mut actor, mut events) = test_actor_with_events();
        let (_peer_write, mut peer_read) = attach_writer_and_peer(&mut actor).await;

        // 对端尚未声明能力：不发送任何帧，旧版对端不会因未知帧类型断开
        actor
            .handle_command(Some(Command::SendPresence {
                focused: true,
                response: oneshot::channel().0,
            }))
            .await
            .unwrap();
        assert!(
            next_wire_frame(&mut peer_read).await.unwrap().is_none(),
            "未声明能力时不应发出任何帧"
        );

        actor
            .handle_frame(sealed(
                &actor,
                FrameType::Profile,
                1,
                br#"{"name":"peer","features":["presence"]}"#,
            ))
            .await
            .unwrap();
        assert!(actor.snapshot.read().unwrap().peer_supports_presence);

        // 声明能力后：焦点状态帧正常发出，载荷只含焦点状态
        actor
            .handle_command(Some(Command::SendPresence {
                focused: true,
                response: oneshot::channel().0,
            }))
            .await
            .unwrap();
        let frame = next_wire_frame(&mut peer_read)
            .await
            .unwrap()
            .expect("presence frame");
        assert_eq!(frame.frame_type, FrameType::Presence);
        assert_eq!(outgoing_plaintext(&actor, &frame), r#"{"focused":true}"#);

        // 与上次相同的焦点状态不重复产生事件，变化时才通知
        actor
            .handle_frame(sealed(
                &actor,
                FrameType::Presence,
                2,
                br#"{"focused":true}"#,
            ))
            .await
            .unwrap();
        actor
            .handle_frame(sealed(
                &actor,
                FrameType::Presence,
                3,
                br#"{"focused":true}"#,
            ))
            .await
            .unwrap();
        actor
            .handle_frame(sealed(
                &actor,
                FrameType::Presence,
                4,
                br#"{"focused":false}"#,
            ))
            .await
            .unwrap();

        let mut kinds = Vec::new();
        while let Ok(event) = events.try_recv() {
            // Profile 带来的昵称事件与本测试无关
            if matches!(event, ConnectionEvent::PeerName { .. }) {
                continue;
            }
            kinds.push(match event {
                ConnectionEvent::Presence { focused } => format!("presence:{focused}"),
                other => format!("{other:?}"),
            });
        }
        assert_eq!(kinds, ["presence:true", "presence:false"]);
    }

    #[tokio::test]
    async fn delivered_receipt_is_skipped_when_receipts_are_disabled() {
        let mut actor = test_actor();
        let (_peer_write, mut peer_read) = attach_writer_and_peer(&mut actor).await;
        actor
            .handle_frame(sealed(
                &actor,
                FrameType::Profile,
                1,
                br#"{"name":"peer","features":["receipt"]}"#,
            ))
            .await
            .unwrap();
        actor
            .handle_command(Some(Command::SetReceiptsEnabled {
                enabled: false,
                response: oneshot::channel().0,
            }))
            .await
            .unwrap();
        actor
            .handle_frame(sealed(
                &actor,
                FrameType::Data,
                2,
                br#"{"uid":"m-2","content":"hi"}"#,
            ))
            .await
            .unwrap();
        assert!(next_wire_frame(&mut peer_read).await.unwrap().is_none());
    }

    fn incoming_data(actor: &Actor, counter: u32) -> Frame {
        let keys = actor.keys.as_ref().unwrap();
        let payload = seal(
            keys.peer_key(),
            keys.peer_nonce_base(),
            counter,
            FrameType::Data,
            keys.epoch,
            b"payload",
        )
        .unwrap();
        Frame::new(FrameType::Data, keys.epoch, payload).unwrap()
    }

    fn sealed_profile(actor: &Actor, counter: u32, payload: &[u8]) -> Frame {
        let keys = actor.keys.as_ref().unwrap();
        let payload = seal(
            keys.peer_key(),
            keys.peer_nonce_base(),
            counter,
            FrameType::Profile,
            keys.epoch,
            payload,
        )
        .unwrap();
        Frame::new(FrameType::Profile, keys.epoch, payload).unwrap()
    }

    /// 发送撤回命令并返回结果
    async fn send_recall(actor: &mut Actor, uid: &str, force: bool) -> Result<()> {
        let (response, result) = oneshot::channel();
        actor
            .handle_command(Some(Command::SendRecall {
                uid: uid.into(),
                force,
                response,
            }))
            .await
            .unwrap();
        result.await.unwrap()
    }

    fn recall_flags(actor: &Actor) -> (bool, bool) {
        let snapshot = read_snapshot(&actor.snapshot);
        (snapshot.peer_supports_recall, snapshot.peer_recall_unknown)
    }

    /// 为 actor 接上一条本地 TCP 连接的写半边，使测试中的发送可以成功；
    /// 返回值需在测试期间保持存活
    async fn attach_writer(actor: &mut Actor) -> (TcpStream, OwnedReadHalf) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (server, _) = listener.accept().await.unwrap();
        let (read, write) = client.into_split();
        actor.writer = Some(write);
        (server, read)
    }

    #[tokio::test]
    async fn recall_is_refused_until_peer_support_is_known() {
        let mut actor = test_actor();
        let _keep = attach_writer(&mut actor).await;
        // 尚未收到 Profile：普通发送被拒绝
        assert!(matches!(
            send_recall(&mut actor, "uid-1", false).await,
            Err(Error::Unsupported(_))
        ));
        assert_eq!(recall_flags(&actor), (false, false));

        // 1.9.0：支持撤回但既不声明能力也不上报版本，判定为未知
        actor
            .handle_frame(sealed_profile(&actor, 1, br#"{"name":"legacy-peer"}"#))
            .await
            .unwrap();
        assert_eq!(actor.peer_name.as_deref(), Some("legacy-peer"));
        assert_eq!(recall_flags(&actor), (false, true));
        assert!(matches!(
            send_recall(&mut actor, "uid-1", false).await,
            Err(Error::Unsupported(_))
        ));
        // 用户确认后可以强制发送
        send_recall(&mut actor, "uid-1", true).await.unwrap();

        // 上报版本低于 1.9.0：明确不支持，强制发送也被拒绝
        actor
            .handle_frame(sealed_profile(
                &actor,
                2,
                br#"{"name":"","appVersion":"1.8.0"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(recall_flags(&actor), (false, false));
        assert!(matches!(
            send_recall(&mut actor, "uid-1", true).await,
            Err(Error::Unsupported(_))
        ));

        // 空显示名的 Profile 只携带能力声明，不覆盖已有名称
        actor
            .handle_frame(sealed_profile(
                &actor,
                3,
                br#"{"name":"","features":["recall"]}"#,
            ))
            .await
            .unwrap();
        assert_eq!(actor.peer_name.as_deref(), Some("legacy-peer"));
        assert_eq!(recall_flags(&actor), (true, false));
        send_recall(&mut actor, "uid-1", false).await.unwrap();
    }

    #[tokio::test]
    async fn recall_is_allowed_when_peer_version_implies_support() {
        let mut actor = test_actor();
        let _keep = attach_writer(&mut actor).await;
        actor
            .handle_frame(sealed_profile(
                &actor,
                1,
                br#"{"name":"peer","appVersion":"1.10.2"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(recall_flags(&actor), (true, false));
        send_recall(&mut actor, "uid-1", false).await.unwrap();
    }

    #[test]
    fn recall_support_resolves_features_and_versions() {
        use crate::protocol::{recall_support as resolve, RecallSupport as S};
        let none: Vec<String> = Vec::new();
        assert_eq!(resolve(&none, None), S::Unknown);
        assert_eq!(resolve(&none, Some("garbage")), S::Unknown);
        assert_eq!(resolve(&none, Some("1.8.0")), S::Unsupported);
        assert_eq!(resolve(&none, Some("1.9.0")), S::Supported);
        assert_eq!(resolve(&none, Some("1.9.0-beta")), S::Supported);
        assert_eq!(resolve(&none, Some("2.0")), S::Unknown);
        assert_eq!(resolve(&none, Some("2.0.0")), S::Supported);
        let declared = vec!["recall".to_string()];
        assert_eq!(resolve(&declared, Some("1.8.0")), S::Supported);
        assert!(crate::protocol::version_at_least("1.10.0", (1, 9, 0)));
        assert!(!crate::protocol::version_at_least("1.9.9", (1, 10, 0)));
    }

    #[test]
    fn replay_is_rejected_and_failed_authentication_does_not_advance_counter() {
        let mut actor = test_actor();
        let first = incoming_data(&actor, 1);
        assert_eq!(actor.decrypt_incoming(&first).unwrap(), b"payload");
        assert!(matches!(
            actor.decrypt_incoming(&first),
            Err(Error::Protocol(_))
        ));

        let mut tampered = incoming_data(&actor, 2);
        tampered.payload[5] ^= 1;
        assert!(matches!(
            actor.decrypt_incoming(&tampered),
            Err(Error::Authentication(_))
        ));
        let legitimate_second = incoming_data(&actor, 2);
        assert_eq!(
            actor.decrypt_incoming(&legitimate_second).unwrap(),
            b"payload"
        );
    }

    #[test]
    fn only_current_and_previous_receive_epochs_are_accepted() {
        let mut actor = test_actor();
        let old_frame = incoming_data(&actor, 1);
        actor.previous_recv_keys = actor.keys.take();
        actor.keys = Some(test_keys(1));
        assert_eq!(actor.decrypt_incoming(&old_frame).unwrap(), b"payload");
        assert!(matches!(
            actor.decrypt_incoming(&old_frame),
            Err(Error::Protocol(_))
        ));
        let mut unknown = incoming_data(&actor, 1);
        unknown.epoch = 2;
        assert!(actor.decrypt_incoming(&unknown).is_err());
    }

    #[tokio::test]
    async fn duplicate_rekey_from_previous_epoch_is_ignored() {
        let mut actor = test_actor();
        actor.previous_recv_keys = actor.keys.take();
        actor.keys = Some(test_keys(1));
        let duplicate = Frame::new(FrameType::Rekey, 0, Vec::new()).unwrap();
        actor.handle_rekey(duplicate).await.unwrap();
        assert_eq!(actor.keys.as_ref().unwrap().epoch, 1);
    }

    #[test]
    fn rekey_state_uses_a_ten_second_deadline() {
        let state = RekeyState::new(0, true, None).unwrap();
        let remaining = state.deadline.duration_since(Instant::now());
        assert!(remaining <= REKEY_TIMEOUT);
        assert!(remaining > REKEY_TIMEOUT - Duration::from_secs(1));
    }

    // 诊断回调是进程级全局状态，涉及它的断言集中在同一个测试里，避免并行测试互相覆盖。
    #[tokio::test]
    async fn diagnostics_report_anomalies_but_never_chat_content() {
        let captured = Arc::new(std::sync::Mutex::new(Vec::new()));
        let target = Arc::clone(&captured);
        diag::set_sink(Arc::new(move |level, event, message| {
            target
                .lock()
                .unwrap()
                .push(format!("{level} {event} {message}"));
        }));
        let mut actor = test_actor();

        let keys = actor.keys.as_ref().unwrap();
        let payload = seal(
            keys.peer_key(),
            keys.peer_nonce_base(),
            1,
            FrameType::Data,
            keys.epoch,
            br#"{"uid":"message-uid-1","content":"top-secret-body"}"#,
        )
        .unwrap();
        actor
            .handle_frame(Frame::new(FrameType::Data, keys.epoch, payload).unwrap())
            .await
            .unwrap();

        actor.rekey = Some(RekeyState::new(0, true, None).unwrap());
        actor.expire_rekey();
        actor.emit_attachment_failed("attachment-uid-1", AttachmentAbortReason::Timeout);
        let context = actor.diag_context();
        actor.report_session_end(&Err(Error::Timeout("connection dead timeout")));

        let lines = captured.lock().unwrap().join("\n");
        assert!(lines.contains("rekey_expired"), "{lines}");
        assert!(lines.contains("attachment_failed timeout"), "{lines}");
        assert!(
            lines.contains("source=error reason=operation timed out: connection dead timeout"),
            "{lines}"
        );
        assert!(context.contains("rekey_in_progress=false"), "{context}");
        assert!(context.contains("epoch=0"), "{context}");
        for private in ["top-secret-body", "message-uid-1", "attachment-uid-1"] {
            assert!(!lines.contains(private), "{lines}");
            assert!(!context.contains(private), "{context}");
        }
    }
}

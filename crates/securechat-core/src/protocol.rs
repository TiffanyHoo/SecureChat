use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::{Error, Result};

pub const HEADER_SIZE: usize = 9;
pub const MAX_PAYLOAD_SIZE: usize = 1 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
#[serde(try_from = "u8", into = "u8")]
pub enum FrameType {
    Hello = 1,
    Confirm = 2,
    Data = 3,
    Profile = 4,
    Rekey = 5,
    Ping = 6,
    Bye = 7,
    RekeyRequest = 8,
    Over = 9,
    Reaction = 10,
    AttachmentMeta = 11,
    AttachmentChunk = 12,
    AttachmentAbort = 13,
    Recall = 14,
    /// 消息回执（送达 / 已读），载荷只含消息标识（issue #25）
    Receipt = 15,
    /// 输入状态指示（issue #25）
    Typing = 16,
    /// 窗口焦点状态：告知对端本端窗口是否在前台
    Presence = 17,
}

impl TryFrom<u8> for FrameType {
    type Error = Error;

    fn try_from(value: u8) -> Result<Self> {
        match value {
            1 => Ok(Self::Hello),
            2 => Ok(Self::Confirm),
            3 => Ok(Self::Data),
            4 => Ok(Self::Profile),
            5 => Ok(Self::Rekey),
            6 => Ok(Self::Ping),
            7 => Ok(Self::Bye),
            8 => Ok(Self::RekeyRequest),
            9 => Ok(Self::Over),
            10 => Ok(Self::Reaction),
            11 => Ok(Self::AttachmentMeta),
            12 => Ok(Self::AttachmentChunk),
            13 => Ok(Self::AttachmentAbort),
            14 => Ok(Self::Recall),
            15 => Ok(Self::Receipt),
            16 => Ok(Self::Typing),
            17 => Ok(Self::Presence),
            _ => Err(Error::InvalidFrame(format!("unknown frame type {value}"))),
        }
    }
}

impl From<FrameType> for u8 {
    fn from(value: FrameType) -> Self {
        value as u8
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub frame_type: FrameType,
    pub epoch: u32,
    pub payload: Vec<u8>,
}

impl Frame {
    pub fn new(frame_type: FrameType, epoch: u32, payload: Vec<u8>) -> Result<Self> {
        if payload.len() > MAX_PAYLOAD_SIZE {
            return Err(Error::InvalidFrame("payload exceeds 1 MiB".into()));
        }
        Ok(Self {
            frame_type,
            epoch,
            payload,
        })
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        if self.payload.len() > MAX_PAYLOAD_SIZE {
            return Err(Error::InvalidFrame("payload exceeds 1 MiB".into()));
        }
        let total = HEADER_SIZE + self.payload.len();
        let mut bytes = Vec::with_capacity(total);
        bytes.extend_from_slice(&(total as u32).to_be_bytes());
        bytes.push(self.frame_type as u8);
        bytes.extend_from_slice(&self.epoch.to_be_bytes());
        bytes.extend_from_slice(&self.payload);
        Ok(bytes)
    }
}

pub fn decode_frame(bytes: &[u8]) -> Result<Option<(Frame, usize)>> {
    if bytes.len() < HEADER_SIZE {
        return Ok(None);
    }
    let total = u32::from_be_bytes(bytes[0..4].try_into().expect("four bytes")) as usize;
    if !(HEADER_SIZE..=HEADER_SIZE + MAX_PAYLOAD_SIZE).contains(&total) {
        return Err(Error::InvalidFrame(format!("invalid total length {total}")));
    }
    let frame_type = FrameType::try_from(bytes[4])?;
    if bytes.len() < total {
        return Ok(None);
    }
    let epoch = u32::from_be_bytes(bytes[5..9].try_into().expect("four bytes"));
    Ok(Some((
        Frame {
            frame_type,
            epoch,
            payload: bytes[HEADER_SIZE..total].to_vec(),
        },
        total,
    )))
}

pub async fn read_frame<R>(reader: &mut R) -> Result<Option<Frame>>
where
    R: AsyncRead + Unpin,
{
    let mut header = [0_u8; HEADER_SIZE];
    if !read_exact_or_eof(reader, &mut header).await? {
        return Ok(None);
    }
    let total = u32::from_be_bytes(header[0..4].try_into().expect("four bytes")) as usize;
    if !(HEADER_SIZE..=HEADER_SIZE + MAX_PAYLOAD_SIZE).contains(&total) {
        return Err(Error::InvalidFrame(format!("invalid total length {total}")));
    }
    let frame_type = FrameType::try_from(header[4])?;
    let epoch = u32::from_be_bytes(header[5..9].try_into().expect("four bytes"));
    let mut payload = vec![0_u8; total - HEADER_SIZE];
    if !read_exact_or_eof(reader, &mut payload).await? {
        return Ok(None);
    }
    Ok(Some(Frame {
        frame_type,
        epoch,
        payload,
    }))
}

pub async fn write_frame<W>(writer: &mut W, frame: &Frame) -> Result<()>
where
    W: AsyncWrite + Unpin,
{
    writer.write_all(&frame.encode()?).await?;
    writer.flush().await?;
    Ok(())
}

async fn read_exact_or_eof<R>(reader: &mut R, mut buffer: &mut [u8]) -> Result<bool>
where
    R: AsyncRead + Unpin,
{
    while !buffer.is_empty() {
        match reader.read(buffer).await {
            Ok(0) => return Ok(false),
            Ok(read) => buffer = &mut buffer[read..],
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(true)
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    #[serde(default)]
    pub uid: String,
    pub content: String,
    /// 被回复消息的 uid；仅传标识，不携带被引用的原文
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReactionMessage {
    pub uid: String,
    pub reaction: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecallMessage {
    pub uid: String,
}

/// Profile 中声明的能力名；对端未声明时由 `recall_support` 结合版本判断。
pub const FEATURE_RECALL: &str = "recall";
/// 通用文件传输能力（issue #24）
pub const FEATURE_FILE: &str = "file";

/// 通用文件是否允许撤回。协议与界面均保留完整的文件撤回链路，
/// 需与前端 `FILE_RECALL_ENABLED` 保持一致；能收发文件的对端必然声明了
/// `file` 与 `recall` 能力，因此文件撤回不会发往不支持撤回的旧版。
pub const FILE_RECALL_ENABLED: bool = true;
/// 消息送达 / 已读回执能力（issue #25）；旧版收到帧类型 15 会中止会话
pub const FEATURE_RECEIPT: &str = "receipt";
/// 输入状态指示能力（issue #25）；旧版收到帧类型 16 会中止会话
pub const FEATURE_TYPING: &str = "typing";
/// 窗口焦点状态能力；旧版收到帧类型 17 会中止会话
pub const FEATURE_PRESENCE: &str = "presence";

/// 回执载荷：只含消息标识与回执类型，不含任何消息正文
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptMessage {
    /// `delivered`（送达）或 `read`（已读）
    pub kind: String,
    pub uids: Vec<String>,
}

/// 输入状态载荷
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypingMessage {
    pub active: bool,
}

/// 窗口焦点状态载荷
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceMessage {
    pub focused: bool,
}

/// 从该版本起支持撤回。1.9.0 已实现撤回但不会声明能力，
/// 因此未声明能力的对端需结合版本判断，见 `recall_support`。
pub const RECALL_MIN_VERSION: (u64, u64, u64) = (1, 9, 0);

/// 撤回能力判定结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecallSupport {
    /// 对端声明了能力，或版本可确认支持
    Supported,
    /// 对端未声明能力且未上报版本：可能是 1.9.0，也可能是 1.8.0 及更早的不支持版本
    Unknown,
    /// 对端上报的版本低于 1.9.0，发送撤回帧会导致其会话异常断开
    Unsupported,
}

/// `value` 形如 "1.9.1"；任一段无法解析时返回 `None`。
fn parse_version(value: &str) -> Option<(u64, u64, u64)> {
    let mut parts = value.split('.');
    let mut out = [0u64; 3];
    for slot in &mut out {
        let part = parts.next()?;
        let digits: String = part.chars().take_while(char::is_ascii_digit).collect();
        *slot = digits.parse().ok()?;
    }
    Some((out[0], out[1], out[2]))
}

pub fn version_at_least(value: &str, min: (u64, u64, u64)) -> bool {
    parse_version(value).is_some_and(|v| v >= min)
}

/// 对端撤回能力判定：已声明能力或版本不低于 1.9.0 为支持；
/// 版本低于 1.9.0 为不支持；未声明且无版本信息为未知。
pub fn recall_support(features: &[String], app_version: Option<&str>) -> RecallSupport {
    if features.iter().any(|f| f == FEATURE_RECALL) {
        return RecallSupport::Supported;
    }
    // 1.9.1 之前的版本不上报版本号，无法区分 1.9.0 与更早版本；版本号无法解析时同样按未知处理
    let Some(version) = app_version.filter(|v| parse_version(v).is_some()) else {
        return RecallSupport::Unknown;
    };
    if version_at_least(version, RECALL_MIN_VERSION) {
        RecallSupport::Supported
    } else {
        RecallSupport::Unsupported
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileMessage {
    pub name: String,
    /// 本端支持的能力，如 [`FEATURE_RECALL`]；旧版会忽略该字段
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub features: Vec<String>,
    /// 本端应用版本，用于推断未声明的能力；1.9.1 及之前的版本不会发送该字段
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverMessage {
    pub kind: String,
}

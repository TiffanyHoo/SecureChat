use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{Error, Result};

pub const ATTACHMENT_CHUNK_SIZE: usize = 64 * 1024;
pub const MAX_ATTACHMENT_SIZE: usize = 20 * 1024 * 1024;
/// 图片最大分片数（20 MiB / 64 KiB）
pub const MAX_ATTACHMENT_CHUNKS: u32 = 320;
/// 通用文件单文件上限（issue #24）
pub const MAX_FILE_SIZE: usize = 200 * 1024 * 1024;
/// 任意附件的最大分片数，按文件上限计算
pub const MAX_FILE_CHUNKS: u32 = MAX_FILE_SIZE as u32 / ATTACHMENT_CHUNK_SIZE as u32;
/// 单个会话内允许落盘的入站文件总字节数
pub const MAX_SESSION_FILE_BYTES: u64 = 1024 * 1024 * 1024;
pub const MAX_ATTACHMENT_UID_LEN: usize = 64;
pub const MAX_ATTACHMENT_META_SIZE: usize = 4 * 1024;
pub const MAX_ACTIVE_INBOUND_ATTACHMENTS: usize = 2;
pub const ATTACHMENT_STALL_TIMEOUT_SECS: u64 = 60;
pub const MAX_FILE_NAME_LEN: usize = 255;
const MAX_MIME_LEN: usize = 127;
const FALLBACK_MIME: &str = "application/octet-stream";

pub const ALLOWED_IMAGE_MIME_TYPES: [&str; 4] =
    ["image/png", "image/jpeg", "image/gif", "image/webp"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentMeta {
    pub uid: String,
    pub mime: String,
    pub size: u64,
    pub chunks: u32,
    pub sha256: String,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    /// 文件名；仅通用文件携带，图片为空。旧版会忽略该字段
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

impl AttachmentMeta {
    pub fn is_image(&self) -> bool {
        is_allowed_image_mime(&self.mime)
    }

    pub fn validate(&self) -> Result<()> {
        if !validate_attachment_uid(&self.uid) {
            return Err(Error::Protocol("invalid attachment uid".into()));
        }
        let limit = if self.is_image() {
            MAX_ATTACHMENT_SIZE as u64
        } else {
            if !is_valid_file_mime(&self.mime) {
                return Err(Error::Protocol("unsupported attachment mime type".into()));
            }
            let Some(name) = self.name.as_deref().filter(|name| is_valid_file_name(name)) else {
                return Err(Error::Protocol("invalid attachment file name".into()));
            };
            if name.len() != sanitize_file_name(name).len() || !is_valid_file_name(name) {
                return Err(Error::Protocol("invalid attachment file name".into()));
            }
            MAX_FILE_SIZE as u64
        };
        if self.size == 0 || self.size > limit {
            return Err(Error::Protocol("attachment size is out of range".into()));
        }
        let expected = expected_chunks(self.size)
            .ok_or_else(|| Error::Protocol("attachment chunk count is out of range".into()))?;
        if self.chunks != expected {
            return Err(Error::Protocol(
                "attachment chunk count does not match size".into(),
            ));
        }
        if !is_valid_sha256_hex(&self.sha256) {
            return Err(Error::Protocol("invalid attachment sha256".into()));
        }
        if self.width > 100_000 || self.height > 100_000 {
            return Err(Error::Protocol(
                "attachment dimensions are out of range".into(),
            ));
        }
        Ok(())
    }

    pub fn validate_chunk(&self, index: u32, data_len: usize) -> Result<()> {
        let expected = expected_chunk_len(self.size, index)
            .ok_or_else(|| Error::Protocol("attachment chunk index is out of range".into()))?;
        if data_len != expected {
            return Err(Error::Protocol("attachment chunk length is invalid".into()));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AttachmentAbortReason {
    TooLarge,
    Busy,
    Duplicate,
    UnsupportedType,
    Cancelled,
    HashMismatch,
    Protocol,
    Timeout,
    /// 临时目录不可写或本会话落盘预算已用尽（issue #24）；旧版会归为 Unknown
    StorageUnavailable,
    #[serde(other)]
    Unknown,
}

impl AttachmentAbortReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TooLarge => "too-large",
            Self::Busy => "busy",
            Self::Duplicate => "duplicate",
            Self::UnsupportedType => "unsupported-type",
            Self::Cancelled => "cancelled",
            Self::HashMismatch => "hash-mismatch",
            Self::Protocol => "protocol",
            Self::Timeout => "timeout",
            Self::StorageUnavailable => "storage-unavailable",
            Self::Unknown => "protocol",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentAbort {
    pub uid: String,
    pub reason: AttachmentAbortReason,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AttachmentChunk<'a> {
    pub uid: &'a str,
    pub index: u32,
    pub data: &'a [u8],
}

pub fn expected_chunks(size: u64) -> Option<u32> {
    if size == 0 || size > MAX_FILE_SIZE as u64 {
        return None;
    }
    let chunks = size.div_ceil(ATTACHMENT_CHUNK_SIZE as u64);
    if chunks == 0 || chunks > MAX_FILE_CHUNKS as u64 {
        return None;
    }
    Some(chunks as u32)
}

pub fn expected_chunk_len(size: u64, index: u32) -> Option<usize> {
    let chunks = expected_chunks(size)?;
    if index >= chunks {
        return None;
    }
    let offset = u64::from(index) * ATTACHMENT_CHUNK_SIZE as u64;
    Some((size - offset).min(ATTACHMENT_CHUNK_SIZE as u64) as usize)
}

pub fn validate_attachment_uid(uid: &str) -> bool {
    !uid.is_empty()
        && uid.len() <= MAX_ATTACHMENT_UID_LEN
        && uid
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

pub fn is_allowed_image_mime(mime: &str) -> bool {
    ALLOWED_IMAGE_MIME_TYPES.contains(&mime)
}

/// 文件 MIME 仅作展示用途：限定为 `type/subtype` 记号，不参与任何解析
pub fn is_valid_file_mime(mime: &str) -> bool {
    if mime.is_empty() || mime.len() > MAX_MIME_LEN {
        return false;
    }
    let mut parts = mime.splitn(2, '/');
    let token = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"!#$&.+-^_".contains(&byte))
    };
    match (parts.next(), parts.next()) {
        (Some(kind), Some(sub)) => token(kind) && token(sub) && parts.next().is_none(),
        _ => false,
    }
}

/// 文件名不得为空、不得仅由空白或点组成，且在清洗后保持不变
pub fn is_valid_file_name(name: &str) -> bool {
    let trimmed = name.trim();
    !trimmed.is_empty()
        && !trimmed.chars().all(|ch| ch == '.')
        && name.len() <= MAX_FILE_NAME_LEN
        && sanitize_file_name(name) == name
}

/// 去掉控制字符与路径分隔符，截断到长度上限；返回值可安全用作文件名
pub fn sanitize_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|ch| {
            !ch.is_control() && !matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
        .collect();
    let mut cleaned = cleaned.trim().to_string();
    let mut end = cleaned.len().min(MAX_FILE_NAME_LEN);
    while !cleaned.is_char_boundary(end) {
        end -= 1;
    }
    cleaned.truncate(end);
    cleaned.trim_end_matches('.').trim_end().to_string()
}

/// 依据扩展名推断展示用 MIME；未知类型回退为 `application/octet-stream`
pub fn mime_for_file_name(name: &str) -> &'static str {
    let extension = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase());
    match extension.as_deref() {
        Some("txt" | "log" | "md") => "text/plain",
        Some("pdf") => "application/pdf",
        Some("zip") => "application/zip",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("json") => "application/json",
        Some("mp3") => "audio/mpeg",
        Some("mp4") => "video/mp4",
        _ => FALLBACK_MIME,
    }
}

/// 入站文件的临时目录（issue #24）：按进程隔离，其下每个连接再建随机子目录；
/// 进程崩溃遗留的目录交由系统临时目录清理
pub fn temp_dir() -> std::path::PathBuf {
    std::env::temp_dir()
        .join("securechat-files")
        .join(std::process::id().to_string())
}

/// 清洗后的文件名；清洗后为空时回退为 uid
pub fn safe_display_name(name: &str, uid: &str) -> String {
    let sanitized = sanitize_file_name(name);
    if sanitized.is_empty() {
        uid.to_string()
    } else {
        sanitized
    }
}

pub fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex_digest(Sha256::digest(bytes).into())
}

pub fn hex_digest(digest: [u8; 32]) -> String {
    let mut output = String::with_capacity(64);
    for byte in digest {
        output.push_str(&format!("{byte:02x}"));
    }
    output
}

pub fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

pub fn parse_attachment_chunk(payload: &[u8]) -> Result<AttachmentChunk<'_>> {
    let Some((&uid_len, rest)) = payload.split_first() else {
        return Err(Error::Protocol("attachment chunk is empty".into()));
    };
    let uid_len = uid_len as usize;
    if uid_len == 0 || uid_len > MAX_ATTACHMENT_UID_LEN || rest.len() < uid_len + 4 {
        return Err(Error::Protocol(
            "attachment chunk header is truncated".into(),
        ));
    }
    let (uid_bytes, rest) = rest.split_at(uid_len);
    let uid = std::str::from_utf8(uid_bytes)
        .map_err(|_| Error::Protocol("attachment chunk uid is not utf-8".into()))?;
    if !validate_attachment_uid(uid) {
        return Err(Error::Protocol("invalid attachment chunk uid".into()));
    }
    let (index_bytes, data) = rest.split_at(4);
    let index = u32::from_be_bytes(index_bytes.try_into().expect("four bytes"));
    if data.is_empty() || data.len() > ATTACHMENT_CHUNK_SIZE {
        return Err(Error::Protocol(
            "attachment chunk data length is invalid".into(),
        ));
    }
    Ok(AttachmentChunk { uid, index, data })
}

pub fn encode_attachment_chunk(uid: &str, index: u32, data: &[u8]) -> Result<Vec<u8>> {
    if !validate_attachment_uid(uid) {
        return Err(Error::InvalidInput("invalid attachment uid".into()));
    }
    if data.is_empty() || data.len() > ATTACHMENT_CHUNK_SIZE {
        return Err(Error::InvalidInput(
            "attachment chunk data length is invalid".into(),
        ));
    }
    let uid_bytes = uid.as_bytes();
    let mut payload = Vec::with_capacity(1 + uid_bytes.len() + 4 + data.len());
    payload.push(uid_bytes.len() as u8);
    payload.extend_from_slice(uid_bytes);
    payload.extend_from_slice(&index.to_be_bytes());
    payload.extend_from_slice(data);
    Ok(payload)
}

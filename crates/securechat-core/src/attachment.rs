use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{Error, Result};

pub const ATTACHMENT_CHUNK_SIZE: usize = 64 * 1024;
pub const MAX_ATTACHMENT_SIZE: usize = 20 * 1024 * 1024;
pub const MAX_ATTACHMENT_CHUNKS: u32 = 320;
pub const MAX_ATTACHMENT_UID_LEN: usize = 64;
pub const MAX_ATTACHMENT_META_SIZE: usize = 4 * 1024;
pub const MAX_ACTIVE_INBOUND_ATTACHMENTS: usize = 2;
pub const ATTACHMENT_STALL_TIMEOUT_SECS: u64 = 60;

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
}

impl AttachmentMeta {
    pub fn validate(&self) -> Result<()> {
        if !validate_attachment_uid(&self.uid) {
            return Err(Error::Protocol("invalid attachment uid".into()));
        }
        if !is_allowed_image_mime(&self.mime) {
            return Err(Error::Protocol("unsupported attachment mime type".into()));
        }
        if self.size == 0 || self.size > MAX_ATTACHMENT_SIZE as u64 {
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
    if size == 0 || size > MAX_ATTACHMENT_SIZE as u64 {
        return None;
    }
    let chunks = size.div_ceil(ATTACHMENT_CHUNK_SIZE as u64);
    if chunks == 0 || chunks > MAX_ATTACHMENT_CHUNKS as u64 {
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

pub fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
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

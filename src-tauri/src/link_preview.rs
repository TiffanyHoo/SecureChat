//! 链接预览：在本机抓取网页的 Open Graph 标签与预览图。
//! 结果只保存在本端的内存里，不进入通信协议；对端收到同一链接时各自抓取。

use std::time::Duration;

use reqwest::header::CONTENT_TYPE;
use reqwest::Url;
use securechat_core::diag::{self, DiagLevel};
use serde::Serialize;

const USER_AGENT: &str = "Mozilla/5.0 (compatible; SChat-LinkPreview/1.0)";
const TIMEOUT: Duration = Duration::from_secs(10);
/// og 标签都在 head 里，读取前面的少量内容即可
const MAX_HTML_BYTES: usize = 512 * 1024;
const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;
const TITLE_MAX_CHARS: usize = 200;
const DESCRIPTION_MAX_CHARS: usize = 300;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkPreview {
    url: String,
    title: String,
    description: Option<String>,
    site_name: Option<String>,
    image_url: Option<String>,
}

/// 仅允许 http / https，避免把本机文件等其它协议交给抓取器
fn parse_http_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|_| "链接格式无效".to_string())?;
    match url.scheme() {
        "http" | "https" => Ok(url),
        _ => Err("仅支持 http / https 链接".into()),
    }
}

/// 诊断日志只记域名与原因：链接本身属于聊天内容，reqwest 的错误信息里会带完整地址，需要抹掉
fn log(level: DiagLevel, event: &str, url: &str, detail: impl AsRef<str>) {
    let host = Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_string))
        .unwrap_or_default();
    let detail = detail
        .as_ref()
        .replace(url, "<url>")
        .replace(['\r', '\n'], " ");
    diag::emit(level, event, format!("host={host} {detail}"));
}

async fn fetch_limited(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
) -> Result<(String, String, Vec<u8>), String> {
    let mut response = client
        .get(url)
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .map_err(|error| format!("无法访问网页：{error}"))?;
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    // 跳转后的最终地址：相对路径的预览图以它为基准补全
    let final_url = response.url().to_string();
    // 超过 max_bytes 时：网页只取开头（og 标签都在 head 里），预览图截断后无法显示、必须报错
    let truncate = content_type.starts_with("text/html");
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        let remaining = max_bytes.saturating_sub(body.len());
        if chunk.len() > remaining {
            if !truncate {
                return Err("内容超过大小限制".into());
            }
            body.extend_from_slice(&chunk[..remaining]);
            break;
        }
        body.extend_from_slice(&chunk);
    }
    Ok((content_type, final_url, body))
}

/// 解析 `<meta ...>` 标签内的属性；属性名统一小写，值支持单双引号与无引号
fn parse_attributes(tag: &str) -> Vec<(String, String)> {
    let bytes = tag.as_bytes();
    let mut index = 0;
    // 跳过标签名
    while index < bytes.len() && !bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    let mut attributes = Vec::new();
    while index < bytes.len() {
        while index < bytes.len() && (bytes[index].is_ascii_whitespace() || bytes[index] == b'/') {
            index += 1;
        }
        if index >= bytes.len() {
            break;
        }
        let name_start = index;
        while index < bytes.len()
            && bytes[index] != b'='
            && !bytes[index].is_ascii_whitespace()
            && bytes[index] != b'/'
        {
            index += 1;
        }
        let name = tag[name_start..index].to_ascii_lowercase();
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        let value = if bytes.get(index) == Some(&b'=') {
            index += 1;
            while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                index += 1;
            }
            match bytes.get(index) {
                Some(quote @ (b'"' | b'\'')) => {
                    let value_start = index + 1;
                    index = value_start;
                    while index < bytes.len() && bytes[index] != *quote {
                        index += 1;
                    }
                    let value = &tag[value_start..index.min(tag.len())];
                    index = (index + 1).min(tag.len());
                    value
                }
                _ => {
                    let value_start = index;
                    while index < bytes.len() && !bytes[index].is_ascii_whitespace() {
                        index += 1;
                    }
                    &tag[value_start..index]
                }
            }
        } else {
            ""
        };
        attributes.push((name, value.to_string()));
    }
    attributes
}

/// 解码标题与描述里常见的 HTML 实体
fn decode_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    let mut output = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        output.push_str(&rest[..start]);
        rest = &rest[start..];
        let Some(end) = rest[..rest.len().min(12)].find(';') else {
            break;
        };
        let entity = &rest[1..end];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            _ => entity
                .strip_prefix("#x")
                .or_else(|| entity.strip_prefix("#X"))
                .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                .or_else(|| entity.strip_prefix('#').and_then(|dec| dec.parse().ok()))
                .and_then(char::from_u32),
        };
        match decoded {
            Some(character) => {
                output.push(character);
                rest = &rest[end + 1..];
            }
            None => {
                output.push('&');
                rest = &rest[1..];
            }
        }
    }
    output.push_str(rest);
    output
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

/// 从 head 片段里提取 og:title / og:description / og:site_name / og:image，缺失时回退到 title 标签与 meta description
fn extract_meta(html: &str, base: &Url) -> LinkPreview {
    let lower = html.to_ascii_lowercase();
    let head_end = lower.find("</head>").unwrap_or(lower.len());
    let mut tags: Vec<(String, String)> = Vec::new();
    let mut cursor = 0;
    while let Some(offset) = lower[cursor..head_end].find("<meta") {
        let start = cursor + offset;
        // `<meta` 后面必须是空白或 `>`，排除 `<metadata` 之类的标签名
        let after = lower[start + 5..].chars().next();
        if after.is_some_and(|next| !next.is_ascii_whitespace() && next != '>') {
            cursor = start + 5;
            continue;
        }
        let end = lower[start..head_end]
            .find('>')
            .map(|offset| start + offset)
            .unwrap_or(head_end);
        // og 标签的键写在 property（或 name）属性里，值在 content 属性里
        let attributes = parse_attributes(&html[start..end]);
        let value_of = |key: &str| {
            attributes
                .iter()
                .find(|(name, value)| name == key && !value.is_empty())
                .map(|(_, value)| value.as_str())
        };
        if let (Some(key), Some(content)) = (
            value_of("property").or_else(|| value_of("name")),
            value_of("content"),
        ) {
            tags.push((key.to_ascii_lowercase(), content.to_string()));
        }
        cursor = end;
    }
    let find = |keys: &[&str]| {
        tags.iter()
            .find(|(name, value)| keys.contains(&name.as_str()) && !value.trim().is_empty())
            .map(|(_, value)| decode_entities(value.trim()))
    };

    let title = find(&["og:title"])
        .or_else(|| {
            let start = lower.find("<title")? + 6;
            let start = lower[start..].find('>')? + start + 1;
            let end = lower[start..].find("</title>")? + start;
            Some(decode_entities(html[start..end].trim()))
        })
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| base.host_str().unwrap_or("").to_string());
    let normalize = |value: String| value.split_whitespace().collect::<Vec<_>>().join(" ");
    let description = find(&["og:description"])
        .or_else(|| find(&["description"]))
        .map(normalize)
        .map(|value| truncate_chars(&value, DESCRIPTION_MAX_CHARS))
        .filter(|value| !value.is_empty());

    LinkPreview {
        url: base.to_string(),
        title: truncate_chars(&title, TITLE_MAX_CHARS),
        description,
        site_name: find(&["og:site_name"]),
        image_url: find(&["og:image"])
            .and_then(|image| base.join(&image).ok())
            .filter(|image| image.scheme() == "https" || image.scheme() == "http")
            .map(|image| image.to_string()),
    }
}

/// 抓取链接对应的网页并解析 Open Graph 标签
#[tauri::command]
pub async fn fetch_link_preview(url: String) -> Result<LinkPreview, String> {
    if let Err(reason) = parse_http_url(&url) {
        log(DiagLevel::Warn, "link_preview_failed", &url, &reason);
        return Err(reason);
    }
    let client = reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(TIMEOUT)
        .build()
        .map_err(|error| error.to_string())?;
    let (content_type, final_url, body) =
        match fetch_limited(&client, url.as_str(), MAX_HTML_BYTES).await {
            Ok(fetched) => fetched,
            Err(reason) => {
                log(DiagLevel::Warn, "link_preview_failed", &url, &reason);
                return Err(reason);
            }
        };
    if !content_type.contains("text/html") && !content_type.contains("application/xhtml") {
        let reason = "链接不是网页";
        log(
            DiagLevel::Warn,
            "link_preview_failed",
            &url,
            format!("type={content_type}"),
        );
        return Err(reason.into());
    }
    let base = Url::parse(&final_url).map_err(|error| error.to_string())?;
    let html = String::from_utf8_lossy(&body);
    let preview = extract_meta(&html, &base);
    log(
        DiagLevel::Info,
        "link_preview_ok",
        &url,
        format!(
            "bytes={} has_image={}",
            body.len(),
            preview.image_url.is_some()
        ),
    );
    Ok(preview)
}

/// 下载预览图，字节原样交给前端（与 read_image_file 同样走原始 IPC 响应）
#[tauri::command]
pub async fn fetch_link_preview_image(url: String) -> Result<tauri::ipc::Response, String> {
    if let Err(reason) = parse_http_url(&url) {
        log(DiagLevel::Warn, "link_preview_image_failed", &url, &reason);
        return Err(reason);
    }
    let client = reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(TIMEOUT)
        .build()
        .map_err(|error| error.to_string())?;
    let (content_type, _, body) = match fetch_limited(&client, url.as_str(), MAX_IMAGE_BYTES).await
    {
        Ok(fetched) => fetched,
        Err(reason) => {
            log(DiagLevel::Warn, "link_preview_image_failed", &url, &reason);
            return Err(reason);
        }
    };
    if !content_type.starts_with("image/") {
        let reason = "预览图不是图片";
        log(
            DiagLevel::Warn,
            "link_preview_image_failed",
            &url,
            format!("type={content_type}"),
        );
        return Err(reason.into());
    }
    log(
        DiagLevel::Info,
        "link_preview_image_ok",
        &url,
        format!("bytes={}", body.len()),
    );
    Ok(tauri::ipc::Response::new(body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_open_graph_tags() {
        let html = r#"<html><head>
            <title>回退标题</title>
            <meta name="description" content="回退描述">
            <meta content='It&#39;s &quot;quoted&quot;' property="og:title">
            <meta property="og:description" content="第一行
            第二行" />
            <META PROPERTY="og:site_name" CONTENT="Example">
            <meta property="og:image" content="/static/cover.png?v=1&amp;x=2">
            <metadata>not a meta tag</metadata>
        </head><body><meta property="og:title" content="body 里的不算"></body></html>"#;
        let base = Url::parse("https://example.com/post/1").unwrap();
        let preview = extract_meta(html, &base);
        assert_eq!(preview.title, "It's \"quoted\"");
        assert_eq!(preview.description.as_deref(), Some("第一行 第二行"));
        assert_eq!(preview.site_name.as_deref(), Some("Example"));
        assert_eq!(
            preview.image_url.as_deref(),
            Some("https://example.com/static/cover.png?v=1&x=2")
        );
    }

    #[test]
    fn falls_back_to_title_and_host() {
        let base = Url::parse("https://example.org/page").unwrap();
        let preview = extract_meta("<html><head><title>仅有标题</title></head></html>", &base);
        assert_eq!(preview.title, "仅有标题");
        assert!(preview.description.is_none());
        assert!(preview.image_url.is_none());

        let bare = extract_meta("<html></html>", &base);
        assert_eq!(bare.title, "example.org");
    }

    #[test]
    fn truncates_long_text() {
        let base = Url::parse("https://example.org/").unwrap();
        let html = format!(
            "<meta property=\"og:title\" content=\"{}\">",
            "长".repeat(250)
        );
        assert_eq!(
            extract_meta(&html, &base).title.chars().count(),
            TITLE_MAX_CHARS + 1
        );
        assert_eq!(truncate_chars("abc", 3), "abc");
    }

    #[test]
    fn rejects_non_http_urls() {
        assert!(parse_http_url("https://example.com").is_ok());
        assert!(parse_http_url("file:///C:/Windows").is_err());
        assert!(parse_http_url("not a url").is_err());
    }

    #[test]
    fn log_detail_never_contains_the_full_url() {
        let url = "https://example.com/post/1?token=secret";
        let detail = format!("无法访问网页：error sending request for url ({url})\n");
        let redacted = detail.replace(url, "<url>").replace(['\r', '\n'], " ");
        assert!(!redacted.contains("token"));
        assert!(!redacted.contains("post/1"));
        assert_eq!(
            redacted,
            "无法访问网页：error sending request for url (<url>) "
        );
    }
}

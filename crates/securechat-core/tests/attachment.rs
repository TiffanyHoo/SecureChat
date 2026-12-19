use securechat_core::attachment::{
    encode_attachment_chunk, expected_chunk_len, expected_chunks, parse_attachment_chunk,
    sha256_hex, sniff_image_mime, sanitize_file_name, mime_for_file_name, is_valid_file_mime,
    validate_attachment_uid, AttachmentAbort, AttachmentAbortReason,
    AttachmentMeta, ATTACHMENT_CHUNK_SIZE, MAX_ATTACHMENT_CHUNKS, MAX_ATTACHMENT_SIZE,
    MAX_FILE_CHUNKS, MAX_FILE_SIZE,
};

fn meta(size: u64) -> AttachmentMeta {
    AttachmentMeta {
        uid: "8f14e45f-ea3b-4b1a-9f4e-2c0d6a7b8c9d".into(),
        mime: "image/png".into(),
        size,
        chunks: expected_chunks(size).unwrap(),
        sha256: "a".repeat(64),
        width: 10,
        height: 10,
        name: None,
    }
}

fn file_meta(name: &str) -> AttachmentMeta {
    AttachmentMeta {
        mime: "application/pdf".into(),
        name: Some(name.to_string()),
        ..meta(1024)
    }
}

#[test]
fn attachment_size_and_chunk_boundaries_are_exact() {
    assert_eq!(MAX_ATTACHMENT_SIZE, 20 * 1024 * 1024);
    assert_eq!(MAX_ATTACHMENT_CHUNKS, 320);
    assert_eq!(MAX_FILE_SIZE, 200 * 1024 * 1024);
    assert_eq!(MAX_FILE_CHUNKS, 3200);
    assert_eq!(expected_chunks(1), Some(1));
    assert_eq!(expected_chunks(ATTACHMENT_CHUNK_SIZE as u64), Some(1));
    assert_eq!(expected_chunks(ATTACHMENT_CHUNK_SIZE as u64 + 1), Some(2));
    assert_eq!(expected_chunks(MAX_ATTACHMENT_SIZE as u64), Some(320));
    assert_eq!(expected_chunks(0), None);
    assert_eq!(
        expected_chunks(MAX_ATTACHMENT_SIZE as u64 + 1),
        Some(MAX_ATTACHMENT_CHUNKS + 1)
    );
    assert_eq!(expected_chunks(MAX_FILE_SIZE as u64), Some(MAX_FILE_CHUNKS));
    assert_eq!(expected_chunks(MAX_FILE_SIZE as u64 + 1), None);
    assert_eq!(
        expected_chunk_len(MAX_ATTACHMENT_SIZE as u64, 319),
        Some(ATTACHMENT_CHUNK_SIZE)
    );
    assert_eq!(
        expected_chunk_len(ATTACHMENT_CHUNK_SIZE as u64 + 1, 1),
        Some(1)
    );
    assert_eq!(
        expected_chunk_len(ATTACHMENT_CHUNK_SIZE as u64 + 1, 2),
        None
    );
}

#[test]
fn attachment_meta_validates_fields_and_serializes_camel_case() {
    let value = meta(MAX_ATTACHMENT_SIZE as u64);
    value.validate().unwrap();
    let json = serde_json::to_value(&value).unwrap();
    assert_eq!(json["uid"], value.uid);
    assert_eq!(json["mime"], "image/png");
    assert_eq!(json["sha256"], value.sha256);
    assert!(json.get("width").is_some());

    let mut too_large = value.clone();
    too_large.size = MAX_ATTACHMENT_SIZE as u64 + 1;
    assert!(too_large.validate().is_err());

    let mut wrong_chunks = value.clone();
    wrong_chunks.chunks += 1;
    assert!(wrong_chunks.validate().is_err());

    let mut bad_mime = value.clone();
    bad_mime.mime = "image/svg+xml".into();
    assert!(bad_mime.validate().is_err());

    let mut bad_hash = value.clone();
    bad_hash.sha256 = "ABC".into();
    assert!(bad_hash.validate().is_err());

    let mut bad_uid = value;
    bad_uid.uid = "bad uid".into();
    assert!(bad_uid.validate().is_err());
}

#[test]
fn file_meta_requires_valid_name_and_mime_within_file_limit() {
    file_meta("报告 v2.pdf").validate().unwrap();

    let mut missing_name = file_meta("a.txt");
    missing_name.name = None;
    assert!(missing_name.validate().is_err());

    let unsanitized = file_meta("../etc/passwd");
    assert!(unsanitized.validate().is_err());

    let mut bad_mime = file_meta("a.txt");
    bad_mime.mime = "text/plain; charset=utf-8".into();
    assert!(bad_mime.validate().is_err());

    let mut at_limit = file_meta("big.bin");
    at_limit.mime = "application/octet-stream".into();
    at_limit.size = MAX_FILE_SIZE as u64;
    at_limit.chunks = expected_chunks(at_limit.size).unwrap();
    at_limit.validate().unwrap();

    at_limit.size += 1;
    at_limit.chunks = expected_chunks(at_limit.size).unwrap_or(0);
    assert!(at_limit.validate().is_err());

    // 图片超过 20 MiB 仍然被拒绝，即使未超过文件上限
    let mut big_image = meta(MAX_ATTACHMENT_SIZE as u64 + 1);
    big_image.chunks = expected_chunks(big_image.size).unwrap();
    assert!(big_image.validate().is_err());

    // 旧版发来的图片元数据没有 name 字段，应能正常解析
    let legacy = serde_json::to_value(meta(10)).unwrap();
    assert!(legacy.get("name").is_none());
    let parsed: AttachmentMeta = serde_json::from_value(legacy).unwrap();
    assert_eq!(parsed.name, None);
}

#[test]
fn file_names_are_sanitized_for_display_and_mime_is_inferred() {
    assert_eq!(sanitize_file_name("  report/2026:.pdf  "), "report2026.pdf");
    assert_eq!(sanitize_file_name("a/b\\c.txt"), "abc.txt");
    assert_eq!(sanitize_file_name("a\u{7f}b.txt"), "ab.txt");
    assert_eq!(sanitize_file_name("..."), "");
    assert_eq!(sanitize_file_name("报告.pdf"), "报告.pdf");
    assert_eq!(
        sanitize_file_name(&"长".repeat(300)),
        "长".repeat(85)
    );
    assert_eq!(mime_for_file_name("a.PDF"), "application/pdf");
    assert_eq!(mime_for_file_name("archive.tar.gz"), "application/octet-stream");
    assert!(is_valid_file_mime("application/vnd.ms-excel"));
    assert!(!is_valid_file_mime("application"));
    assert!(!is_valid_file_mime("application/octet-stream; x"));
}

#[test]
fn attachment_uid_is_restricted_to_uuid_like_characters() {
    assert!(validate_attachment_uid(
        "8f14e45f-ea3b-4b1a-9f4e-2c0d6a7b8c9d"
    ));
    assert!(!validate_attachment_uid(""));
    assert!(!validate_attachment_uid("has space"));
    assert!(!validate_attachment_uid(&"a".repeat(65)));
}

#[test]
fn chunk_encoding_roundtrips_and_rejects_malformed_headers() {
    let data = vec![7_u8; 1024];
    let payload = encode_attachment_chunk("img-1", 3, &data).unwrap();
    let parsed = parse_attachment_chunk(&payload).unwrap();
    assert_eq!(parsed.uid, "img-1");
    assert_eq!(parsed.index, 3);
    assert_eq!(parsed.data, data.as_slice());

    assert!(parse_attachment_chunk(&[]).is_err());
    assert!(parse_attachment_chunk(&[0]).is_err());
    assert!(parse_attachment_chunk(&[65]).is_err());
    assert!(parse_attachment_chunk(&[1, b'a']).is_err());
    assert!(parse_attachment_chunk(&[1, b'a', 0, 0, 0, 0]).is_err());

    let mut too_long = vec![1_u8, b'a', 0, 0, 0, 0];
    too_long.extend(vec![0_u8; ATTACHMENT_CHUNK_SIZE + 1]);
    assert!(parse_attachment_chunk(&too_long).is_err());
    assert!(encode_attachment_chunk("img-1", 0, &[]).is_err());
}

#[test]
fn abort_reasons_use_kebab_case_and_unknown_is_tolerated() {
    let abort = AttachmentAbort {
        uid: "img-1".into(),
        reason: AttachmentAbortReason::UnsupportedType,
    };
    let json = serde_json::to_value(&abort).unwrap();
    assert_eq!(json["reason"], "unsupported-type");
    let parsed: AttachmentAbort = serde_json::from_value(json).unwrap();
    assert_eq!(parsed.reason, AttachmentAbortReason::UnsupportedType);

    let unknown: AttachmentAbort =
        serde_json::from_str(r#"{"uid":"img-1","reason":"future-reason"}"#).unwrap();
    assert_eq!(unknown.reason, AttachmentAbortReason::Unknown);
    assert_eq!(unknown.reason.as_str(), "protocol");
}

#[test]
fn image_magic_bytes_are_sniffed() {
    assert_eq!(
        sniff_image_mime(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Some("image/png")
    );
    assert_eq!(
        sniff_image_mime(&[0xff, 0xd8, 0xff, 0xe0]),
        Some("image/jpeg")
    );
    assert_eq!(sniff_image_mime(b"GIF89a...."), Some("image/gif"));
    let mut webp = b"RIFF".to_vec();
    webp.extend_from_slice(&[0, 0, 0, 0]);
    webp.extend_from_slice(b"WEBP");
    assert_eq!(sniff_image_mime(&webp), Some("image/webp"));
    assert_eq!(sniff_image_mime(b"not an image"), None);
}

#[test]
fn sha256_hex_is_lowercase_and_matches_known_vector() {
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

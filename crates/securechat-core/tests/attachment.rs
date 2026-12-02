use securechat_core::attachment::{
    encode_attachment_chunk, expected_chunk_len, expected_chunks, parse_attachment_chunk,
    sha256_hex, sniff_image_mime, validate_attachment_uid, AttachmentAbort, AttachmentAbortReason,
    AttachmentMeta, ATTACHMENT_CHUNK_SIZE, MAX_ATTACHMENT_CHUNKS, MAX_ATTACHMENT_SIZE,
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
    }
}

#[test]
fn attachment_size_and_chunk_boundaries_are_exact() {
    assert_eq!(MAX_ATTACHMENT_SIZE, 20 * 1024 * 1024);
    assert_eq!(MAX_ATTACHMENT_CHUNKS, 320);
    assert_eq!(expected_chunks(1), Some(1));
    assert_eq!(expected_chunks(ATTACHMENT_CHUNK_SIZE as u64), Some(1));
    assert_eq!(expected_chunks(ATTACHMENT_CHUNK_SIZE as u64 + 1), Some(2));
    assert_eq!(expected_chunks(MAX_ATTACHMENT_SIZE as u64), Some(320));
    assert_eq!(expected_chunks(0), None);
    assert_eq!(expected_chunks(MAX_ATTACHMENT_SIZE as u64 + 1), None);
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

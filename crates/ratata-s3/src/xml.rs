//! Minimal, zero-dependency, `#![forbid(unsafe_code)]` S3 XML builder and parser.
//!
//! Supports:
//! - Building S3 `LifecycleConfiguration` XML (Soft Delete OFF)
//! - Building S3 `CompleteMultipartUpload` XML
//! - Parsing `ListBucketResult` (`ListObjectsV2` and `ListObjectsV1`),
//!   `InitiateMultipartUploadResult`, `CompleteMultipartUploadResult`, and S3 `<Error>` bodies.

use crate::{BlobStoreError, CompletedPart, ObjectInfo};

/// Parsed page from S3 `ListObjectsV2` or `ListObjectsV1` XML (`<ListBucketResult>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListBucketPage {
    pub is_truncated: bool,
    pub next_continuation_token: Option<String>,
    pub next_marker: Option<String>,
    pub contents: Vec<ObjectInfo>,
}

/// Escapes XML text content (`&`, `<`, `>`, `"`, `'`).
pub fn escape_xml_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

/// Unescapes standard XML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`) and
/// numeric character references (`&#DEC;`, `&#xHEX;`).
pub fn unescape_xml_text(input: &str) -> Result<String, BlobStoreError> {
    if !input.contains('&') {
        return Ok(input.to_owned());
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp_idx) = rest.find('&') {
        out.push_str(&rest[..amp_idx]);
        let after_amp = &rest[amp_idx + 1..];
        let Some(semi_idx) = after_amp.find(';') else {
            return Err(BlobStoreError::Xml(
                "unterminated XML entity reference".to_owned(),
            ));
        };
        let entity = &after_amp[..semi_idx];
        match entity {
            "amp" => out.push('&'),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            num if num.starts_with('#') => {
                let codepoint = if let Some(hex_digits) =
                    num.strip_prefix("#x").or_else(|| num.strip_prefix("#X"))
                {
                    u32::from_str_radix(hex_digits, 16)
                } else {
                    num[1..].parse::<u32>()
                }
                .map_err(|_| {
                    BlobStoreError::Xml(format!("invalid numeric XML entity '&{entity};'"))
                })?;
                let ch = char::from_u32(codepoint).ok_or_else(|| {
                    BlobStoreError::Xml(format!(
                        "invalid Unicode scalar in XML entity '&{entity};'"
                    ))
                })?;
                out.push(ch);
            }
            _ => {
                return Err(BlobStoreError::Xml(format!(
                    "unsupported XML entity '&{entity};'"
                )));
            }
        }
        rest = &after_amp[semi_idx + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

/// Builds a standard S3 `LifecycleConfiguration` XML document expiring objects under `prefix`
/// after `expiration_days` days (Soft Delete intentionally omitted / OFF).
pub fn build_replays_lifecycle_xml(
    prefix: &str,
    expiration_days: u32,
) -> Result<String, BlobStoreError> {
    if expiration_days == 0 {
        return Err(BlobStoreError::InvalidConfig(
            "lifecycle expiration_days must be >= 1".to_owned(),
        ));
    }
    let escaped_prefix = escape_xml_text(prefix);
    Ok(format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <LifecycleConfiguration>\n\
           <Rule>\n\
             <ID>ratata-replays-ttl</ID>\n\
             <Filter>\n\
               <Prefix>{escaped_prefix}</Prefix>\n\
             </Filter>\n\
             <Status>Enabled</Status>\n\
             <Expiration>\n\
               <Days>{expiration_days}</Days>\n\
             </Expiration>\n\
           </Rule>\n\
         </LifecycleConfiguration>\n"
    ))
}

/// Builds a standard S3 `<CompleteMultipartUpload>` XML body from sorted parts.
pub fn build_complete_multipart_xml(parts: &[CompletedPart]) -> String {
    let mut xml =
        String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<CompleteMultipartUpload>\n");
    for part in parts {
        xml.push_str("  <Part>\n    <PartNumber>");
        xml.push_str(&part.part_number.to_string());
        xml.push_str("</PartNumber>\n    <ETag>");
        xml.push_str(&escape_xml_text(&part.etag));
        xml.push_str("</ETag>\n  </Part>\n");
    }
    xml.push_str("</CompleteMultipartUpload>\n");
    xml
}

/// Parses an S3 `ListObjectsV2` or `ListObjectsV1` `<ListBucketResult>` XML payload.
pub fn parse_list_bucket_result(xml: &str) -> Result<ListBucketPage, BlobStoreError> {
    if find_element_inner(xml, "Error").is_some() {
        let (code, message) = parse_s3_error(xml).unwrap_or((None, None));
        return Err(BlobStoreError::Upstream {
            status: 200,
            code,
            message: message.unwrap_or_else(|| "S3 returned an XML error payload".to_owned()),
        });
    }

    let root = find_element_inner(xml, "ListBucketResult").ok_or_else(|| {
        BlobStoreError::Xml("missing <ListBucketResult> root element in list response".to_owned())
    })?;

    let is_truncated = find_element_text(root, "IsTruncated")?
        .map(|s| s.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    let next_continuation_token =
        find_element_text(root, "NextContinuationToken")?.filter(|s| !s.is_empty());

    let next_marker = find_element_text(root, "NextMarker")?.filter(|s| !s.is_empty());

    let mut contents = Vec::new();
    for block in iter_element_inners(root, "Contents") {
        let key = find_element_text(block, "Key")?
            .ok_or_else(|| BlobStoreError::Xml("missing <Key> inside <Contents>".to_owned()))?;
        let size_str = find_element_text(block, "Size")?
            .ok_or_else(|| BlobStoreError::Xml("missing <Size> inside <Contents>".to_owned()))?;
        let size = size_str.trim().parse::<u64>().map_err(|_| {
            BlobStoreError::Xml(format!("invalid <Size> '{size_str}' in <Contents>"))
        })?;
        let etag = find_element_text(block, "ETag")?.filter(|s| !s.is_empty());
        let last_modified = find_element_text(block, "LastModified")?.filter(|s| !s.is_empty());

        contents.push(ObjectInfo {
            key,
            size,
            etag,
            last_modified,
        });
    }

    Ok(ListBucketPage {
        is_truncated,
        next_continuation_token,
        next_marker,
        contents,
    })
}

/// Parses `<UploadId>` from `<InitiateMultipartUploadResult>`.
pub fn parse_initiate_multipart_upload_result(xml: &str) -> Result<String, BlobStoreError> {
    if find_element_inner(xml, "Error").is_some() {
        let (code, message) = parse_s3_error(xml).unwrap_or((None, None));
        return Err(BlobStoreError::Upstream {
            status: 200,
            code,
            message: message.unwrap_or_else(|| "S3 returned an XML error payload".to_owned()),
        });
    }

    let root = find_element_inner(xml, "InitiateMultipartUploadResult").ok_or_else(|| {
        BlobStoreError::Xml(
            "missing <InitiateMultipartUploadResult> root element in multipart initiation response"
                .to_owned(),
        )
    })?;
    let upload_id = find_element_text(root, "UploadId")?
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            BlobStoreError::Xml(
                "missing <UploadId> in InitiateMultipartUploadResult XML".to_owned(),
            )
        })?;
    Ok(upload_id)
}

/// Parses `<CompleteMultipartUploadResult>` (returning optional `<ETag>`), failing if S3 returned
/// an embedded `<Error>` inside an HTTP 200 OK response or omitted the root element.
pub fn parse_complete_multipart_upload_result(xml: &str) -> Result<Option<String>, BlobStoreError> {
    if find_element_inner(xml, "Error").is_some() {
        let (code, message) = parse_s3_error(xml).unwrap_or((None, None));
        return Err(BlobStoreError::Upstream {
            status: 200,
            code,
            message: message.unwrap_or_else(|| {
                "S3 CompleteMultipartUpload failed inside 200 OK body".to_owned()
            }),
        });
    }
    let root = find_element_inner(xml, "CompleteMultipartUploadResult").ok_or_else(|| {
        BlobStoreError::Xml(
            "missing <CompleteMultipartUploadResult> root element in multipart completion response"
                .to_owned(),
        )
    })?;
    Ok(find_element_text(root, "ETag")?.filter(|s| !s.is_empty()))
}

/// Extracts `(<Code>, <Message>)` from an S3 `<Error>` XML payload if present.
pub fn parse_s3_error(xml: &str) -> Option<(Option<String>, Option<String>)> {
    let err_inner = find_element_inner(xml, "Error")?;
    let code = find_element_text(err_inner, "Code")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty());
    let message = find_element_text(err_inner, "Message")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty());
    Some((code, message))
}

/// Extracts and unescapes the text inside the first matching `<tag>` element.
fn find_element_text(xml: &str, local_name: &str) -> Result<Option<String>, BlobStoreError> {
    match find_element_inner(xml, local_name) {
        Some(inner) => Ok(Some(unescape_xml_text(inner)?)),
        None => Ok(None),
    }
}

/// Returns the inner slice between `<[ns:]local_name ...>` and `</[ns:]local_name>`, or `Some("")`
/// for self-closing `<[ns:]local_name .../>`.
fn find_element_inner<'a>(xml: &'a str, local_name: &str) -> Option<&'a str> {
    iter_element_inners(xml, local_name).next()
}

/// Iterates over all top-level occurrences of `<[ns:]local_name ...>...</[ns:]local_name>` in `xml`.
fn iter_element_inners<'a, 'b>(xml: &'a str, local_name: &'b str) -> ElementIter<'a, 'b> {
    ElementIter {
        rest: xml,
        local_name,
    }
}

struct ElementIter<'a, 'b> {
    rest: &'a str,
    local_name: &'b str,
}

impl<'a> Iterator for ElementIter<'a, '_> {
    type Item = &'a str;

    fn next(&mut self) -> Option<Self::Item> {
        let mut cursor = self.rest;
        while let Some(lt) = cursor.find('<') {
            let after_lt = &cursor[lt + 1..];
            // Skip comments, processing instructions, CDATA, and closing tags.
            if after_lt.starts_with("!--") {
                if let Some(end) = after_lt.find("-->") {
                    cursor = &after_lt[end + 3..];
                    continue;
                }
                break;
            }
            if after_lt.starts_with("![CDATA[") {
                if let Some(end) = after_lt.find("]]>") {
                    cursor = &after_lt[end + 3..];
                    continue;
                }
                break;
            }
            if after_lt.starts_with('?') || after_lt.starts_with('/') || after_lt.starts_with('!') {
                if let Some(gt) = after_lt.find('>') {
                    cursor = &after_lt[gt + 1..];
                    continue;
                }
                break;
            }

            let Some(gt) = after_lt.find('>') else {
                break;
            };
            let tag_header = &after_lt[..gt];
            let self_closing = tag_header.trim_end().ends_with('/');
            let full_name = tag_header
                .split(|c: char| c.is_ascii_whitespace() || c == '/')
                .next()
                .unwrap_or("");
            let tag_local = full_name.rsplit(':').next().unwrap_or(full_name);

            if tag_local == self.local_name {
                let after_open = &after_lt[gt + 1..];
                if self_closing {
                    self.rest = after_open;
                    return Some("");
                }
                // Find matching closing tag `</[ns:]local_name>` respecting nesting depth.
                let mut search = after_open;
                let mut depth: usize = 1;
                let mut offset: usize = 0;
                while let Some(next_lt) = search.find('<') {
                    let tail = &search[next_lt + 1..];
                    if tail.starts_with("![CDATA[") {
                        if let Some(end) = tail.find("]]>") {
                            let step = next_lt + 1 + end + 3;
                            offset += step;
                            search = &search[step..];
                            continue;
                        }
                        break;
                    }
                    if tail.starts_with("!--") {
                        if let Some(end) = tail.find("-->") {
                            let step = next_lt + 1 + end + 3;
                            offset += step;
                            search = &search[step..];
                            continue;
                        }
                        break;
                    }
                    let Some(next_gt) = tail.find('>') else {
                        break;
                    };
                    let header = &tail[..next_gt];
                    let step = next_lt + 1 + next_gt + 1;
                    if let Some(close_name) = header.strip_prefix('/') {
                        let close_trimmed = close_name.trim();
                        let close_local = close_trimmed.rsplit(':').next().unwrap_or(close_trimmed);
                        if close_local == self.local_name {
                            depth -= 1;
                            if depth == 0 {
                                let inner = &after_open[..offset + next_lt];
                                self.rest = &after_open[offset + step..];
                                return Some(inner);
                            }
                        }
                    } else if !header.starts_with('?')
                        && !header.starts_with('!')
                        && !header.trim_end().ends_with('/')
                    {
                        let open_name = header
                            .split(|c: char| c.is_ascii_whitespace() || c == '/')
                            .next()
                            .unwrap_or("");
                        let open_local = open_name.rsplit(':').next().unwrap_or(open_name);
                        if open_local == self.local_name {
                            depth += 1;
                        }
                    }
                    offset += step;
                    search = &search[step..];
                }
                // Unclosed tag: stop iterating.
                self.rest = "";
                return None;
            }

            cursor = &after_lt[gt + 1..];
        }
        self.rest = "";
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_valid_replays_lifecycle_xml() {
        let xml = build_replays_lifecycle_xml("replays/", 7).unwrap();
        assert!(xml.contains("<LifecycleConfiguration>"));
        assert!(xml.contains("<Prefix>replays/</Prefix>"));
        assert!(xml.contains("<Status>Enabled</Status>"));
        assert!(xml.contains("<Days>7</Days>"));
        assert!(!xml.to_ascii_lowercase().contains("softdelete"));
    }

    #[test]
    fn rejects_zero_lifecycle_expiration_days() {
        let err = build_replays_lifecycle_xml("replays/", 0).unwrap_err();
        assert!(matches!(err, BlobStoreError::InvalidConfig(_)));
    }

    #[test]
    fn parses_list_objects_v2_and_v1_with_entities() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
            <Name>ratata-bucket</Name>
            <IsTruncated>true</IsTruncated>
            <NextContinuationToken>tok&amp;2</NextContinuationToken>
            <Contents>
                <Key>replays/1/2026/01/02/01J&amp;test.rpack</Key>
                <LastModified>2026-01-02T03:04:05.000Z</LastModified>
                <ETag>&quot;abc123&quot;</ETag>
                <Size>4096</Size>
            </Contents>
        </ListBucketResult>"#;

        let page = parse_list_bucket_result(xml).unwrap();
        assert!(page.is_truncated);
        assert_eq!(page.next_continuation_token.as_deref(), Some("tok&2"));
        assert_eq!(page.next_marker, None);
        assert_eq!(page.contents.len(), 1);
        assert_eq!(page.contents[0].key, "replays/1/2026/01/02/01J&test.rpack");
        assert_eq!(page.contents[0].size, 4096);
        assert_eq!(page.contents[0].etag.as_deref(), Some("\"abc123\""));
        assert_eq!(
            page.contents[0].last_modified.as_deref(),
            Some("2026-01-02T03:04:05.000Z")
        );
    }

    #[test]
    fn parses_complete_multipart_error_in_200_body() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <Error>
            <Code>InternalError</Code>
            <Message>We encountered an internal error.</Message>
        </Error>"#;
        let err = parse_complete_multipart_upload_result(xml).unwrap_err();
        assert!(matches!(
            err,
            BlobStoreError::Upstream {
                status: 200,
                code: Some(_),
                ..
            }
        ));
    }

    #[test]
    fn rejects_whitespace_only_or_missing_root_in_multipart_responses() {
        for bad in [
            "",
            "   \n   \n",
            "<html><body>200 OK</body></html>",
            "<ETag>\"abc\"</ETag>",
        ] {
            let err = parse_complete_multipart_upload_result(bad).unwrap_err();
            assert!(
                matches!(err, BlobStoreError::Xml(_)),
                "expected Xml error for {bad:?}, got {err:?}"
            );
        }
        for bad in ["", "   \n ", "<UploadId>abc</UploadId>"] {
            let err = parse_initiate_multipart_upload_result(bad).unwrap_err();
            assert!(
                matches!(err, BlobStoreError::Xml(_)),
                "expected Xml error for {bad:?}, got {err:?}"
            );
        }

        // Valid XML preceded by S3 keepalive whitespace MUST still succeed.
        let keepalive_ok = "   \n   \n<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
            <CompleteMultipartUploadResult><ETag>&quot;abc123&quot;</ETag></CompleteMultipartUploadResult>";
        assert_eq!(
            parse_complete_multipart_upload_result(keepalive_ok).unwrap(),
            Some("\"abc123\"".to_owned())
        );
    }

    #[test]
    fn escapes_all_five_predefined_xml_entities() {
        let escaped = escape_xml_text("replays/a<b>c&d\"e'f/");
        assert_eq!(escaped, "replays/a&lt;b&gt;c&amp;d&quot;e&apos;f/");
        assert_eq!(
            unescape_xml_text(&escaped).unwrap(),
            "replays/a<b>c&d\"e'f/"
        );
        let xml = build_replays_lifecycle_xml("replays/a<b>c&d\"e'f/", 7).unwrap();
        assert!(xml.contains("<Prefix>replays/a&lt;b&gt;c&amp;d&quot;e&apos;f/</Prefix>"));
    }
}

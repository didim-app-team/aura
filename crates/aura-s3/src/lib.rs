//! Minimal blocking S3 client — SigV4 header auth, path-style, one bucket.
//! Contract: deploy/docs/object-store-content-ref.md «클라이언트 계약» (S3 subset; RustFS/NCP/AWS).
//! Operations are added when a job needs them.

use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::time::Duration;
use thiserror::Error;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum S3Error {
    #[error("s3_status:{0}")]
    Status(u16),
    #[error("s3_transport:{0}")]
    Transport(String),
    #[error("s3_response:{0}")]
    Response(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Object {
    pub key: String,
    pub last_modified: DateTime<Utc>,
    /// As sent by the server, quotes included.
    pub etag: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Page {
    pub objects: Vec<Object>,
    /// Present only when a delimiter was requested.
    pub prefixes: Vec<String>,
    pub next: Option<String>,
}

pub struct S3Client {
    endpoint: String,
    host: String,
    region: String,
    access_key_id: String,
    secret_access_key: String,
    bucket: String,
    agent: ureq::Agent,
}

impl S3Client {
    pub fn new(
        endpoint: &str,
        region: &str,
        access_key_id: &str,
        secret_access_key: &str,
        bucket: &str,
    ) -> Self {
        let endpoint = endpoint.trim_end_matches('/').to_string();
        // The client sends the Host header as authority without a scheme-default port.
        let host = match endpoint.split_once("://") {
            Some(("http", h)) => h.strip_suffix(":80").unwrap_or(h),
            Some(("https", h)) => h.strip_suffix(":443").unwrap_or(h),
            _ => endpoint.as_str(),
        }
        .to_string();
        Self {
            endpoint,
            host,
            region: region.to_string(),
            access_key_id: access_key_id.to_string(),
            secret_access_key: secret_access_key.to_string(),
            bucket: bucket.to_string(),
            agent: ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(5))
                .timeout(Duration::from_secs(30))
                .build(),
        }
    }

    /// ListObjectsV2, one page (≤1000 keys, key order).
    pub fn list(
        &self,
        prefix: &str,
        delimiter: Option<&str>,
        token: Option<&str>,
    ) -> Result<Page, S3Error> {
        let mut query = vec![("list-type", "2"), ("prefix", prefix)];
        if let Some(d) = delimiter {
            query.push(("delimiter", d));
        }
        if let Some(t) = token {
            query.push(("continuation-token", t));
        }
        let path = format!("/{}", uri_encode(&self.bucket, true));
        let body = self
            .send("GET", &path, &query, None, None)?
            .into_string()
            .map_err(|e| S3Error::Transport(e.to_string()))?;
        parse_list(&body)
    }

    fn object_path(&self, key: &str) -> String {
        format!("/{}/{}", uri_encode(&self.bucket, true), uri_encode(key, false))
    }

    /// `None` = no such object.
    pub fn head(&self, key: &str) -> Result<Option<Object>, S3Error> {
        let res = match self.send("HEAD", &self.object_path(key), &[], None, None) {
            Err(S3Error::Status(404)) => return Ok(None),
            r => r?,
        };
        let bad = |m: &str| S3Error::Response(m.to_string());
        Ok(Some(Object {
            key: key.to_string(),
            last_modified: res
                .header("last-modified")
                .and_then(|s| DateTime::parse_from_rfc2822(s).ok())
                .ok_or_else(|| bad("last_modified_invalid"))?
                .with_timezone(&Utc),
            etag: res.header("etag").ok_or_else(|| bad("etag_missing"))?.to_string(),
        }))
    }

    /// Delete only while the ETag is unchanged (else `Status(412)`). A missing object is success.
    pub fn delete_if_match(&self, key: &str, etag: &str) -> Result<(), S3Error> {
        match self.send("DELETE", &self.object_path(key), &[], Some(etag), None) {
            Ok(_) | Err(S3Error::Status(404)) => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// The body hash is signed, so the server refuses a body that was damaged on the way.
    pub fn put(&self, key: &str, body: &[u8]) -> Result<(), S3Error> {
        self.send("PUT", &self.object_path(key), &[], None, Some(body)).map(|_| ())
    }

    /// Write only when the key is free (else `Status(412)`).
    pub fn put_if_absent(&self, key: &str, body: &[u8]) -> Result<(), S3Error> {
        self.send_with("PUT", &self.object_path(key), &[], Some(("if-none-match", "*")), Some(body)).map(|_| ())
    }

    /// The whole object. A connection that ends early is an error, not a short body.
    pub fn get(&self, key: &str) -> Result<Vec<u8>, S3Error> {
        let res = self.send("GET", &self.object_path(key), &[], None, None)?;
        let want = res.header("content-length").and_then(|n| n.parse::<usize>().ok());
        let mut body = Vec::with_capacity(want.unwrap_or(0));
        res.into_reader()
            .read_to_end(&mut body)
            .map_err(|e| S3Error::Transport(e.to_string()))?;
        match want {
            Some(n) if n != body.len() => Err(S3Error::Transport("body_incomplete".into())),
            _ => Ok(body),
        }
    }

    fn send(
        &self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        if_match: Option<&str>,
        body: Option<&[u8]>,
    ) -> Result<ureq::Response, S3Error> {
        self.send_with(method, path, query, if_match.map(|e| ("if-match", e)), body)
    }

    fn send_with(
        &self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        condition: Option<(&str, &str)>,
        body: Option<&[u8]>,
    ) -> Result<ureq::Response, S3Error> {
        let query = canonical_query(query);
        let amz_date = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
        let payload_hash = hex(&Sha256::digest(body.unwrap_or(b"")));
        let auth = self.authorization(method, path, &query, &amz_date, &payload_hash);
        let sep = if query.is_empty() { "" } else { "?" };
        let mut req = self
            .agent
            .request(method, &format!("{}{path}{sep}{query}", self.endpoint))
            .set("x-amz-date", &amz_date)
            .set("x-amz-content-sha256", &payload_hash)
            .set("authorization", &auth);
        if let Some((name, value)) = condition {
            req = req.set(name, value);
        }
        let res = match body {
            Some(b) => req.send_bytes(b),
            None => req.call(),
        };
        res.map_err(|e| match e {
            ureq::Error::Status(code, _) => S3Error::Status(code),
            ureq::Error::Transport(t) => S3Error::Transport(t.to_string()),
        })
    }

    fn authorization(
        &self,
        method: &str,
        path: &str,
        query: &str,
        amz_date: &str,
        payload_hash: &str,
    ) -> String {
        const SIGNED: &str = "host;x-amz-content-sha256;x-amz-date";
        let canonical = format!(
            "{method}\n{path}\n{query}\nhost:{}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n\n{SIGNED}\n{payload_hash}",
            self.host
        );
        let day = &amz_date[..8];
        let scope = format!("{day}/{}/s3/aws4_request", self.region);
        let to_sign = format!(
            "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
            hex(&Sha256::digest(canonical.as_bytes()))
        );
        let mut key = hmac(format!("AWS4{}", self.secret_access_key).as_bytes(), day);
        for part in [self.region.as_str(), "s3", "aws4_request"] {
            key = hmac(&key, part);
        }
        format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope},SignedHeaders={SIGNED},Signature={}",
            self.access_key_id,
            hex(&hmac(&key, &to_sign))
        )
    }
}

fn hmac(key: &[u8], data: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("hmac accepts any key length");
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn uri_encode(s: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char)
            }
            b'/' if !encode_slash => out.push('/'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn canonical_query(query: &[(&str, &str)]) -> String {
    let mut pairs: Vec<String> = query
        .iter()
        .map(|(k, v)| format!("{}={}", uri_encode(k, true), uri_encode(v, true)))
        .collect();
    pairs.sort();
    pairs.join("&")
}

fn parse_list(xml: &str) -> Result<Page, S3Error> {
    let bad = |m: &str| S3Error::Response(m.to_string());
    let doc = roxmltree::Document::parse(xml).map_err(|e| bad(&e.to_string()))?;
    let root = doc.root_element();
    if root.tag_name().name() != "ListBucketResult" {
        return Err(bad("not_a_list_result"));
    }
    let text = |n: roxmltree::Node, tag: &str| {
        n.children()
            .find(|c| c.tag_name().name() == tag)
            .and_then(|c| c.text())
            .map(str::to_string)
    };
    let mut page = Page::default();
    for n in root.children().filter(|n| n.is_element()) {
        match n.tag_name().name() {
            "Contents" => {
                let key = text(n, "Key").ok_or_else(|| bad("key_missing"))?;
                let last_modified = text(n, "LastModified")
                    .and_then(|s| DateTime::parse_from_rfc3339(&s).ok())
                    .ok_or_else(|| bad("last_modified_invalid"))?
                    .with_timezone(&Utc);
                let etag = text(n, "ETag").ok_or_else(|| bad("etag_missing"))?;
                page.objects.push(Object {
                    key,
                    last_modified,
                    etag,
                });
            }
            "CommonPrefixes" => page.prefixes.extend(text(n, "Prefix")),
            _ => {}
        }
    }
    if text(root, "IsTruncated").as_deref() == Some("true") {
        // Without a token the listing would silently end early.
        page.next =
            Some(text(root, "NextContinuationToken").ok_or_else(|| bad("next_token_missing"))?);
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// AWS SigV4 documentation example «GET Bucket (List Objects)».
    #[test]
    fn signature_matches_aws_example() {
        let c = S3Client::new(
            "https://examplebucket.s3.amazonaws.com",
            "us-east-1",
            "AKIAIOSFODNN7EXAMPLE",
            "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            "unused",
        );
        let auth = c.authorization(
            "GET",
            "/",
            &canonical_query(&[("prefix", "J"), ("max-keys", "2")]),
            "20130524T000000Z",
            &hex(&Sha256::digest(b"")),
        );
        assert!(
            auth.ends_with("34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"),
            "{auth}"
        );
    }

    #[test]
    fn encodes_query_and_keys() {
        assert_eq!(
            canonical_query(&[("prefix", "a/b c"), ("delimiter", "/")]),
            "delimiter=%2F&prefix=a%2Fb%20c"
        );
        assert_eq!(uri_encode("tenants/x/refs/가+", false), "tenants/x/refs/%EA%B0%80%2B");
    }

    #[test]
    fn host_drops_only_default_port() {
        let host = |e| S3Client::new(e, "r", "a", "s", "b").host;
        assert_eq!(host("http://rustfs:9000/"), "rustfs:9000");
        assert_eq!(host("http://rustfs:80"), "rustfs");
        assert_eq!(host("https://s3.example:443"), "s3.example");
    }

    /// Headers plus `content-length` body: answering earlier resets the client mid-upload.
    fn read_request(c: &mut std::net::TcpStream) -> Vec<u8> {
        let (mut req, mut buf) = (Vec::new(), [0u8; 4096]);
        loop {
            if let Some(end) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&req[..end]).to_lowercase();
                let len = head
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length:"))
                    .map_or(0, |v| v.trim().parse::<usize>().unwrap());
                if req.len() >= end + 4 + len {
                    return req;
                }
            }
            let n = c.read(&mut buf).unwrap();
            assert!(n > 0, "client closed before the request was complete");
            req.extend_from_slice(&buf[..n]);
        }
    }

    /// One canned answer; returns the raw request.
    fn serve(answer: &'static str) -> (S3Client, std::thread::JoinHandle<String>) {
        use std::io::Write;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let t = std::thread::spawn(move || {
            let (mut c, _) = l.accept().unwrap();
            let req = read_request(&mut c);
            c.write_all(answer.as_bytes()).unwrap();
            String::from_utf8(req).unwrap()
        });
        (S3Client::new(&url, "r", "a", "s", "b"), t)
    }

    #[test]
    fn put_signs_the_body() {
        let (c, t) = serve("HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
        c.put("k/x", b"DATA").unwrap();
        let req = t.join().unwrap().to_lowercase();
        assert!(req.starts_with("put /b/k/x http/1.1") && req.contains("content-length: 4"), "{req}");
        assert!(req.contains(&format!("x-amz-content-sha256: {}", hex(&Sha256::digest(b"DATA")))));
    }

    #[test]
    fn put_if_absent_refuses_to_overwrite() {
        let (c, t) = serve("HTTP/1.1 412 Precondition Failed\r\ncontent-length: 0\r\n\r\n");
        assert_eq!(c.put_if_absent("k", b"DATA"), Err(S3Error::Status(412)));
        assert!(t.join().unwrap().to_lowercase().contains("if-none-match: *"));
    }

    #[test]
    fn get_refuses_a_short_body() {
        let (c, t) = serve("HTTP/1.1 200 OK\r\ncontent-length: 4\r\n\r\nabcd");
        assert_eq!(c.get("k").unwrap(), b"abcd");
        t.join().unwrap();
        let (c, t) = serve("HTTP/1.1 200 OK\r\ncontent-length: 9\r\n\r\nabcd");
        assert!(matches!(c.get("k"), Err(S3Error::Transport(_))));
        t.join().unwrap();
        let (c, t) = serve("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n");
        assert_eq!(c.get("k"), Err(S3Error::Status(404)));
        t.join().unwrap();
    }

    #[test]
    fn parses_list_page() {
        let p = parse_list(
            r#"<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
            <Prefix>x/</Prefix><IsTruncated>true</IsTruncated><NextContinuationToken>t&amp;1</NextContinuationToken>
            <Contents><Key>x/a&amp;b</Key><LastModified>2026-12-01T00:00:00.000Z</LastModified><ETag>&quot;e1&quot;</ETag></Contents>
            <CommonPrefixes><Prefix>x/y/</Prefix></CommonPrefixes></ListBucketResult>"#,
        )
        .unwrap();
        assert_eq!(p.objects[0].key, "x/a&b");
        assert_eq!(p.objects[0].etag, "\"e1\"");
        assert_eq!(p.prefixes, vec!["x/y/"]);
        assert_eq!(p.next.as_deref(), Some("t&1"));
    }

    #[test]
    fn malformed_list_is_an_error() {
        for xml in [
            "<Error><Code>AccessDenied</Code></Error>",
            "not xml",
            "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>",
            "<ListBucketResult><Contents><Key>k</Key></Contents></ListBucketResult>",
            "<ListBucketResult><Contents><Key>k</Key><LastModified>2026-12-01T00:00:00Z</LastModified></Contents></ListBucketResult>",
        ] {
            assert!(matches!(parse_list(xml), Err(S3Error::Response(_))), "{xml}");
        }
    }
}

//! Forward proxy for Function pods: `CONNECT host:port` to registered addresses only
//! (deploy/docs/egress-registration.md). TLS stays end to end; this never sees the content.

use sqlx::{PgPool, Row};
use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;
use tokio::time::timeout;

pub const REFRESH_EVERY: Duration = Duration::from_secs(5);
const HEAD_MAX: usize = 8 * 1024;
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Longer than any Function call; ends tunnels a dead peer left behind.
const TUNNEL_MAX: Duration = Duration::from_secs(15 * 60);
const MAX_CONNECTIONS: usize = 2048;

/// Rows of every tenant: `source_meta_egress_read` (control_meta.sql) opens them to this GUC only.
const SELECT_ACTIVE_EGRESS_SQL: &str =
    "SELECT DISTINCT jsonb_array_elements_text(egress_hosts) AS host \
       FROM source_meta WHERE status = 'active' AND egress_hosts IS NOT NULL";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// Lets unregistered addresses through and logs them.
    Observe,
    Enforce,
}

impl Mode {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("observe") => Mode::Observe,
            _ => Mode::Enforce,
        }
    }
}

/// Registered `host:port` entries. `None` until the first successful read.
#[derive(Default)]
pub struct Allowlist(RwLock<Option<HashSet<String>>>);

impl Allowlist {
    pub fn set(&self, hosts: HashSet<String>) {
        *self.0.write().unwrap() = Some(hosts);
    }
    pub fn ready(&self) -> bool {
        self.0.read().unwrap().is_some()
    }
    pub fn contains(&self, target: &Target) -> bool {
        let key = format!("{}:{}", target.host, target.port);
        self.0.read().unwrap().as_ref().is_some_and(|s| s.contains(&key))
    }
}

pub async fn load_allowlist(pool: &PgPool) -> Result<HashSet<String>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT set_config('app.egress_reader', 'on', true)").execute(&mut *tx).await?;
    let rows = sqlx::query(SELECT_ACTIVE_EGRESS_SQL).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    rows.iter().map(|r| r.try_get("host")).collect()
}

/// Keeps the last list when a read fails: a DB outage must not cut every connector.
pub async fn refresh_forever(pool: PgPool, allow: Arc<Allowlist>) {
    let mut failing = false;
    loop {
        match load_allowlist(&pool).await {
            Ok(hosts) => {
                if failing || !allow.ready() {
                    eprintln!("aura-egress-proxy: {} registered addresses", hosts.len());
                }
                failing = false;
                allow.set(hosts);
            }
            Err(e) => {
                if !failing {
                    eprintln!("aura-egress-proxy: address read failed, keeping the last list: {e}");
                }
                failing = true;
            }
        }
        tokio::time::sleep(REFRESH_EVERY).await;
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Target {
    pub host: String,
    pub port: u16,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Request {
    Connect(Target),
    Get(String),
    Unsupported,
}

pub fn parse_request(head: &str) -> Request {
    let mut parts = head.lines().next().unwrap_or("").split(' ');
    match (parts.next(), parts.next(), parts.next()) {
        (Some("CONNECT"), Some(authority), Some(_)) => match authority.rsplit_once(':') {
            Some((host, port)) => match port.parse() {
                Ok(port) if port > 0 && is_plain_host(host) => Request::Connect(Target {
                    host: host.trim_end_matches('.').to_ascii_lowercase(),
                    port,
                }),
                _ => Request::Unsupported,
            },
            None => Request::Unsupported,
        },
        (Some("GET"), Some(path), Some(_)) if path.starts_with('/') => Request::Get(path.to_string()),
        _ => Request::Unsupported,
    }
}

/// Also what keeps the log line to one line.
fn is_plain_host(host: &str) -> bool {
    (1..=253).contains(&host.len())
        && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

/// Public IPv4 only. The cluster has no IPv6, and an IPv6 form could hide a private IPv4.
pub fn is_public(ip: IpAddr) -> bool {
    let IpAddr::V4(v4) = ip else { return false };
    let [a, b, c, _] = v4.octets();
    !(a == 0
        || a >= 224
        || v4.is_private()
        || v4.is_loopback()
        || v4.is_link_local()
        || (a == 100 && (64..128).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (b == 18 || b == 19))
        || v4 == Ipv4Addr::BROADCAST)
}

#[derive(Clone)]
pub struct Proxy {
    pub allow: Arc<Allowlist>,
    pub mode: Mode,
    /// Which resolved addresses may be dialed; [`is_public`] outside tests.
    pub dialable: fn(IpAddr) -> bool,
}

impl Proxy {
    pub async fn serve(self, listener: TcpListener) {
        let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
        loop {
            let Ok(slot) = slots.clone().acquire_owned().await else { return };
            match listener.accept().await {
                Ok((stream, _)) => {
                    let proxy = self.clone();
                    tokio::spawn(async move {
                        let _slot = slot;
                        proxy.handle(stream).await;
                    });
                }
                Err(e) => {
                    eprintln!("aura-egress-proxy: accept failed: {e}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    }

    async fn handle(&self, mut client: TcpStream) {
        let Ok(Some((head, rest))) = timeout(HEAD_TIMEOUT, read_head(&mut client)).await else { return };
        let target = match parse_request(&head) {
            Request::Connect(t) => t,
            Request::Get(path) => {
                let ok = path == "/healthz" || (path == "/readyz" && self.allow.ready());
                let status = if ok { "200 OK" } else { "503 Service Unavailable" };
                return reply(&mut client, status, if ok { "ok" } else { "not_ready" }).await;
            }
            Request::Unsupported => {
                return reply(&mut client, "405 Method Not Allowed", "egress_connect_only").await;
            }
        };
        let name = format!("{}:{}", target.host, target.port);
        let registered = self.allow.contains(&target);
        if !registered && self.mode == Mode::Enforce {
            eprintln!("deny {name} not_registered");
            return reply(&mut client, "403 Forbidden", "egress_not_registered").await;
        }
        let mut upstream = match timeout(CONNECT_TIMEOUT, self.dial(&target)).await {
            Ok(Ok(s)) => s,
            Ok(Err(DialError::NotPublic)) => {
                eprintln!("deny {name} not_public");
                return reply(&mut client, "403 Forbidden", "egress_not_public").await;
            }
            Ok(Err(DialError::Io(e))) => {
                eprintln!("fail {name} {e}");
                return reply(&mut client, "502 Bad Gateway", "egress_connect_failed").await;
            }
            Err(_) => {
                eprintln!("fail {name} timeout");
                return reply(&mut client, "504 Gateway Timeout", "egress_connect_timeout").await;
            }
        };
        eprintln!("{} {name}", if registered { "allow" } else { "would_deny" });
        if client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await.is_err()
            || upstream.write_all(&rest).await.is_err()
        {
            return;
        }
        let _ = timeout(TUNNEL_MAX, tokio::io::copy_bidirectional(&mut client, &mut upstream)).await;
    }

    /// Dials the addresses that were checked, never the name again.
    async fn dial(&self, target: &Target) -> Result<TcpStream, DialError> {
        let addrs: Vec<SocketAddr> = tokio::net::lookup_host((target.host.as_str(), target.port))
            .await
            .map_err(DialError::Io)?
            .filter(|a| (self.dialable)(a.ip()))
            .collect();
        if addrs.is_empty() {
            return Err(DialError::NotPublic);
        }
        TcpStream::connect(addrs.as_slice()).await.map_err(DialError::Io)
    }
}

enum DialError {
    NotPublic,
    Io(std::io::Error),
}

/// Request head, plus bytes the client already sent after it.
async fn read_head(stream: &mut TcpStream) -> Option<(String, Vec<u8>)> {
    let mut buf = Vec::with_capacity(512);
    loop {
        if stream.read_buf(&mut buf).await.ok()? == 0 {
            return None;
        }
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buf.split_off(end + 4);
            return Some((String::from_utf8(buf).ok()?, rest));
        }
        if buf.len() > HEAD_MAX {
            return None;
        }
    }
}

async fn reply(stream: &mut TcpStream, status: &str, body: &str) {
    let msg = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(msg.as_bytes()).await;
    let _ = stream.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(host: &str, port: u16) -> Request {
        Request::Connect(Target { host: host.into(), port })
    }

    #[test]
    fn mode_is_enforce_unless_exactly_observe() {
        assert_eq!(Mode::parse(Some("observe")), Mode::Observe);
        for raw in [None, Some(""), Some("enforce"), Some("obsrve")] {
            assert_eq!(Mode::parse(raw), Mode::Enforce);
        }
    }

    #[test]
    fn parses_connect_only() {
        assert_eq!(parse_request("CONNECT Slack.com:443 HTTP/1.1\r\n\r\n"), target("slack.com", 443));
        assert_eq!(parse_request("CONNECT slack.com.:443 HTTP/1.1\r\n\r\n"), target("slack.com", 443));
        assert_eq!(parse_request("GET /readyz HTTP/1.1\r\n\r\n"), Request::Get("/readyz".into()));
        for head in [
            "GET http://slack.com/ HTTP/1.1",
            "POST /x HTTP/1.1",
            "CONNECT slack.com HTTP/1.1",
            "CONNECT slack.com:0 HTTP/1.1",
            "CONNECT slack.com:99999 HTTP/1.1",
            "CONNECT [::1]:443 HTTP/1.1",
            "CONNECT a\u{7}b:443 HTTP/1.1",
            "CONNECT :443 HTTP/1.1",
            "",
        ] {
            assert_eq!(parse_request(head), Request::Unsupported, "{head}");
        }
    }

    #[test]
    fn only_public_ipv4_is_dialable() {
        for ip in ["8.8.8.8", "142.250.0.1", "172.32.0.1", "100.128.0.1"] {
            assert!(is_public(ip.parse().unwrap()), "{ip}");
        }
        for ip in [
            "0.0.0.0", "10.43.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.150.200",
            "100.64.0.1", "192.0.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "::1",
            "::ffff:10.0.0.1", "2606:4700::1111",
        ] {
            assert!(!is_public(ip.parse().unwrap()), "{ip}");
        }
    }

    async fn start(mode: Mode, hosts: Option<Vec<String>>, dialable: fn(IpAddr) -> bool) -> SocketAddr {
        let allow = Arc::new(Allowlist::default());
        if let Some(h) = hosts {
            allow.set(h.into_iter().collect());
        }
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(Proxy { allow, mode, dialable }.serve(listener));
        addr
    }

    /// An upstream that answers `echo:<bytes>`.
    async fn echo() -> SocketAddr {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let mut b = [0u8; 64];
                let n = s.read(&mut b).await.unwrap();
                s.write_all(&[b"echo:", &b[..n]].concat()).await.unwrap();
            }
        });
        addr
    }

    async fn send(proxy: SocketAddr, bytes: &str) -> String {
        let mut s = TcpStream::connect(proxy).await.unwrap();
        s.write_all(bytes.as_bytes()).await.unwrap();
        let mut out = String::new();
        s.read_to_string(&mut out).await.unwrap();
        out
    }

    #[tokio::test]
    async fn tunnels_registered_and_refuses_the_rest() {
        let up = echo().await;
        let here = format!("127.0.0.1:{}", up.port());
        let ping = format!("CONNECT {here} HTTP/1.1\r\nHost: x\r\n\r\nping");
        let any: fn(IpAddr) -> bool = |_| true;

        let p = start(Mode::Enforce, Some(vec![here.clone()]), any).await;
        let out = send(p, &ping).await;
        assert!(out.starts_with("HTTP/1.1 200") && out.ends_with("echo:ping"), "{out}");

        // Same host, other port: not registered.
        let other = send(p, "CONNECT 127.0.0.1:1 HTTP/1.1\r\n\r\n").await;
        assert!(other.starts_with("HTTP/1.1 403") && other.ends_with("egress_not_registered"), "{other}");
        assert!(send(p, "GET http://x.com/ HTTP/1.1\r\n\r\n").await.starts_with("HTTP/1.1 405"));

        // Registered, but the name leads inside.
        let p = start(Mode::Enforce, Some(vec![here.clone()]), is_public).await;
        assert!(send(p, &ping).await.ends_with("egress_not_public"));

        // Observe lets unregistered through, still never inside.
        let p = start(Mode::Observe, Some(vec![]), any).await;
        assert!(send(p, &ping).await.ends_with("echo:ping"));
        let p = start(Mode::Observe, Some(vec![]), is_public).await;
        assert!(send(p, &ping).await.ends_with("egress_not_public"));
    }

    #[tokio::test]
    async fn not_ready_before_the_first_list() {
        let p = start(Mode::Enforce, None, is_public).await;
        assert!(send(p, "GET /healthz HTTP/1.1\r\n\r\n").await.starts_with("HTTP/1.1 200"));
        assert!(send(p, "GET /readyz HTTP/1.1\r\n\r\n").await.starts_with("HTTP/1.1 503"));
        assert!(send(p, "CONNECT slack.com:443 HTTP/1.1\r\n\r\n").await.starts_with("HTTP/1.1 403"));
        let p = start(Mode::Enforce, Some(vec![]), is_public).await;
        assert!(send(p, "GET /readyz HTTP/1.1\r\n\r\n").await.starts_with("HTTP/1.1 200"));
    }
}

//! The binary writes its log to stdout, without what the user typed.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::time::Duration;

#[test]
fn the_service_logs_and_keeps_secrets_out() {
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let mut child = Command::new(env!("CARGO_BIN_EXE_aura-auth"))
        .env("PORT", port.to_string())
        .env("AURA_AUTH_STORE", "memory")
        .env("AURA_HMAC_SECRET", "key-of-this-test")
        .env("AURA_ADMIN_BEARER", "token-of-this-test")
        .env_remove("RUST_LOG")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut tcp = (0..100)
        .find_map(|_| {
            std::thread::sleep(Duration::from_millis(50));
            TcpStream::connect(("127.0.0.1", port)).ok()
        })
        .expect("aura-auth did not start");
    let body = r#"{"tenant_id":"11111111-1111-4111-8111-111111111111","username":"u","password":"password-of-this-test"}"#;
    write!(
        tcp,
        "POST /auth/login HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer token-of-this-test\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
    .unwrap();
    let mut answer = String::new();
    tcp.read_to_string(&mut answer).unwrap();
    child.kill().unwrap();
    let log = String::from_utf8(child.wait_with_output().unwrap().stdout).unwrap();
    assert!(answer.starts_with("HTTP/1.1 401"), "{answer}");
    assert!(log.contains("INFO aura_auth: aura-auth listening"), "{log}");
    assert!(!log.contains("of-this-test"), "{log}");
}

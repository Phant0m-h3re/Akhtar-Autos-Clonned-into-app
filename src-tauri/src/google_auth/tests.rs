//! The whole login runs against a fake Google on this machine.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::time::Duration;

use super::*;

/// Answers one token request and hands back the form body it received.
fn fake_token_server(
    status: &'static str,
    reply: &'static str,
) -> (String, mpsc::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!(
        "http://127.0.0.1:{}/token",
        listener.local_addr().unwrap().port()
    );
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut length = 0;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                length = v.trim().parse().unwrap();
            }
            if line == "\r\n" {
                break;
            }
        }
        let mut body = vec![0; length];
        reader.read_exact(&mut body).unwrap();
        tx.send(String::from_utf8(body).unwrap()).unwrap();
        write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len()).unwrap();
    });
    (url, rx)
}

fn test_config(token_url: String) -> Config {
    Config {
        auth_url: "https://example.test/auth".into(),
        token_url,
        client_id: "id".into(),
        client_secret: "secret".into(),
    }
}

fn param(url: &str, key: &str) -> String {
    let url = reqwest::Url::parse(url).unwrap();
    let found = url.query_pairs().find(|(k, _)| k == key);
    found.map(|(_, v)| v.into_owned()).unwrap_or_default()
}

/// Plays the browser: visits the redirect address with the given query.
fn visit(redirect: &str, query: &str) {
    let mut stream = TcpStream::connect(redirect.trim_start_matches("http://")).unwrap();
    write!(stream, "GET /?{query} HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
    let mut reply = String::new();
    stream.read_to_string(&mut reply).unwrap();
}

#[test]
fn pkce_matches_rfc_7636_example() {
    assert_eq!(
        pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    );
}

#[test]
fn login_exchanges_the_code_with_the_matching_verifier() {
    let (token_url, sent) = fake_token_server(
        "200 OK",
        r#"{"access_token":"a1","expires_in":3600,"refresh_token":"r1","scope":"https://www.googleapis.com/auth/drive.file"}"#,
    );
    let (url_tx, url_rx) = mpsc::channel();
    let tokens = login(
        &test_config(token_url),
        |url| {
            let url = url.to_owned();
            url_tx.send(url.clone()).unwrap();
            std::thread::spawn(move || {
                let redirect = param(&url, "redirect_uri");
                // A stray request and a forged state must both be ignored.
                visit(&redirect, "favicon=1");
                visit(&redirect, "code=forged&state=wrong");
                visit(
                    &redirect,
                    &format!("code=good-code&state={}", param(&url, "state")),
                );
            });
            Ok(())
        },
        Duration::from_secs(20),
    )
    .unwrap();
    assert_eq!(tokens.refresh_token.as_deref(), Some("r1"));
    let consent = url_rx.recv().unwrap();
    assert_eq!(param(&consent, "code_challenge_method"), "S256");
    assert_eq!(param(&consent, "access_type"), "offline");
    let body = sent.recv().unwrap();
    let form = format!("http://x/?{body}");
    assert_eq!(param(&form, "code"), "good-code");
    assert_eq!(
        pkce_challenge(&param(&form, "code_verifier")),
        param(&consent, "code_challenge")
    );
    assert_eq!(
        param(&form, "redirect_uri"),
        param(&consent, "redirect_uri")
    );
}

#[test]
fn a_cancelled_login_reports_an_error() {
    let result = login(
        &test_config("http://127.0.0.1:9/token".into()),
        |url| {
            let url = url.to_owned();
            std::thread::spawn(move || {
                visit(
                    &param(&url, "redirect_uri"),
                    &format!("error=access_denied&state={}", param(&url, "state")),
                );
            });
            Ok(())
        },
        Duration::from_secs(20),
    );
    assert!(result.err().unwrap().contains("access_denied"));
}

#[test]
fn an_abandoned_login_times_out() {
    let result = login(
        &test_config("http://127.0.0.1:9/token".into()),
        |_| Ok(()),
        Duration::from_millis(300),
    );
    assert!(result.is_err());
}

#[test]
fn revoked_login_is_told_apart_from_other_failures() {
    let (url, _sent) = fake_token_server("400 Bad Request", r#"{"error":"invalid_grant"}"#);
    assert!(matches!(
        refresh(&test_config(url), "old"),
        Err(TokenError::LoginExpired)
    ));
    let offline = refresh(&test_config("http://127.0.0.1:9/token".into()), "old");
    assert!(matches!(offline, Err(TokenError::Other(_))));
}

#[test]
fn a_blank_build_secret_counts_as_missing() {
    assert_eq!(clean_secret(None), None);
    assert_eq!(clean_secret(Some("")), None);
    assert_eq!(clean_secret(Some("  \n")), None);
    assert_eq!(clean_secret(Some(" abc \n")), Some("abc"));
}

//! Google sign-in for the desktop app.
//!
//! Follows Google's installed-app flow: the system browser, a loopback redirect
//! and PKCE. The long-lived refresh token stays in Windows Credential Manager;
//! the web view only ever receives short-lived access tokens.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use sha2::{Digest, Sha256};

/// A client ID identifies the app and is not a secret.
const CLIENT_ID: &str = "921834328954-9n8ng8ie43ejgo5encv2eodvabqjuer5.apps.googleusercontent.com";
/// Supplied at build time so that it never enters the public repository.
const CLIENT_SECRET: Option<&str> = option_env!("GOOGLE_DESKTOP_CLIENT_SECRET");
const SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);

pub(crate) struct Config {
    pub auth_url: String,
    pub token_url: String,
    pub client_id: String,
    pub client_secret: String,
}

/// The build-time secret, ignoring a blank value (an unset CI secret arrives as "").
fn build_secret() -> Option<&'static str> {
    clean_secret(CLIENT_SECRET)
}

fn clean_secret(raw: Option<&str>) -> Option<&str> {
    raw.map(str::trim).filter(|s| !s.is_empty())
}

fn config() -> Result<Config, String> {
    let secret = build_secret()
        .ok_or("Is build mein Google Drive ki setting shamil nahi hai (client secret missing).")?;
    Ok(Config {
        auth_url: "https://accounts.google.com/o/oauth2/v2/auth".into(),
        token_url: "https://oauth2.googleapis.com/token".into(),
        client_id: CLIENT_ID.into(),
        client_secret: secret.into(),
    })
}

#[derive(serde::Deserialize)]
pub(crate) struct Tokens {
    pub access_token: String,
    pub expires_in: u64,
    pub refresh_token: Option<String>,
    pub scope: Option<String>,
}

#[derive(Debug)]
pub(crate) enum TokenError {
    /// Google no longer accepts the saved login.
    LoginExpired,
    Other(String),
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|e| e.to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

pub(crate) fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// Reads the redirect request line. `None` means it is not the login answer.
pub(crate) fn parse_callback(request_line: &str, state: &str) -> Option<Result<String, String>> {
    let target = request_line.split_whitespace().nth(1)?;
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
    let get = |key: &str| {
        url.query_pairs()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
    };
    // A request without our state did not come from this login attempt.
    if get("state").as_deref() != Some(state) {
        return None;
    }
    if let Some(error) = get("error") {
        return Some(Err(format!("Google login mukammal nahi hua ({error}).")));
    }
    get("code").map(Ok)
}

fn respond(stream: &mut TcpStream, message: &str) {
    let body = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>Akhtar Autos</title>\
         <body style=\"font-family:sans-serif;padding:3rem;text-align:center\"><h2>{message}</h2>"
    );
    let _ = write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn wait_for_code(listener: TcpListener, state: &str, timeout: Duration) -> Result<String, String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let Ok((mut stream, _)) = listener.accept() else {
            std::thread::sleep(Duration::from_millis(150));
            continue;
        };
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut reader = BufReader::new(&stream);
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() {
            continue;
        }
        // Read the remaining headers so the browser receives the reply cleanly.
        let mut header = String::new();
        while reader.read_line(&mut header).is_ok_and(|n| n > 2) {
            header.clear();
        }
        match parse_callback(&line, state) {
            Some(result) => {
                respond(
                    &mut stream,
                    if result.is_ok() {
                        "Ho gaya. Ab yeh tab band kar ke Akhtar Autos app mein wapas jayein."
                    } else {
                        "Login cancel ho gaya. App mein wapas ja kar dobara try karein."
                    },
                );
                return result;
            }
            None => respond(&mut stream, "Akhtar Autos"),
        }
    }
    Err("Google login ka waqt khatam ho gaya. Dobara Connect dabayein.".into())
}

fn token_request(config: &Config, form: &[(&str, &str)]) -> Result<Tokens, TokenError> {
    let mut fields = vec![
        ("client_id", config.client_id.as_str()),
        ("client_secret", config.client_secret.as_str()),
    ];
    fields.extend_from_slice(form);
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| TokenError::Other(e.to_string()))?;
    let response = client
        .post(&config.token_url)
        .form(&fields)
        .send()
        .map_err(|_| {
            TokenError::Other("Google se rabta nahi hua. Internet check karein.".into())
        })?;
    let status = response.status();
    let text = response
        .text()
        .map_err(|e| TokenError::Other(e.to_string()))?;
    if !status.is_success() {
        let code = serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|v| v["error"].as_str().map(str::to_owned))
            .unwrap_or_else(|| status.to_string());
        return Err(if code == "invalid_grant" {
            TokenError::LoginExpired
        } else {
            TokenError::Other(format!("Google ne request qabool nahi ki ({code})."))
        });
    }
    serde_json::from_str(&text).map_err(|e| TokenError::Other(e.to_string()))
}

/// Runs one complete login. `open_browser` receives the Google consent address.
pub(crate) fn login(
    config: &Config,
    open_browser: impl FnOnce(&str) -> Result<(), String>,
    timeout: Duration,
) -> Result<Tokens, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let redirect = format!(
        "http://127.0.0.1:{}",
        listener.local_addr().map_err(|e| e.to_string())?.port()
    );
    let (state, verifier) = (random_token()?, random_token()?);
    let url = reqwest::Url::parse_with_params(
        &config.auth_url,
        [
            ("client_id", config.client_id.as_str()),
            ("redirect_uri", redirect.as_str()),
            ("response_type", "code"),
            ("scope", SCOPE),
            ("state", state.as_str()),
            ("code_challenge", pkce_challenge(&verifier).as_str()),
            ("code_challenge_method", "S256"),
            ("access_type", "offline"),
            ("prompt", "consent"),
        ],
    )
    .map_err(|e| e.to_string())?;
    open_browser(url.as_str())?;
    let code = wait_for_code(listener, &state, timeout)?;
    let tokens = token_request(
        config,
        &[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("code_verifier", &verifier),
            ("redirect_uri", &redirect),
        ],
    )
    .map_err(|e| match e {
        TokenError::LoginExpired => "Google login expire ho gaya. Dobara try karein.".to_string(),
        TokenError::Other(m) => m,
    })?;
    // Google lets the user untick a permission on the consent screen.
    if tokens
        .scope
        .as_deref()
        .is_some_and(|s| !s.split(' ').any(|x| x == SCOPE))
    {
        return Err("Google Drive ki ijazat nahi mili. Dobara Connect karein aur Drive wala box tick karein.".into());
    }
    Ok(tokens)
}

pub(crate) fn refresh(config: &Config, refresh_token: &str) -> Result<Tokens, TokenError> {
    token_request(
        config,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ],
    )
}

#[cfg(windows)]
mod store {
    fn entry() -> Result<keyring::Entry, String> {
        keyring::Entry::new("com.akhtar.autos.desktop", "google-drive").map_err(|e| e.to_string())
    }
    pub fn load() -> Result<Option<String>, String> {
        match entry()?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }
    pub fn save(token: &str) -> Result<(), String> {
        entry()?.set_password(token).map_err(|e| e.to_string())
    }
    pub fn clear() -> Result<(), String> {
        match entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// Other desktops are used only for development: the login lasts until exit.
#[cfg(not(windows))]
mod store {
    static TOKEN: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
    pub fn load() -> Result<Option<String>, String> {
        Ok(TOKEN.lock().map_err(|e| e.to_string())?.clone())
    }
    pub fn save(token: &str) -> Result<(), String> {
        *TOKEN.lock().map_err(|e| e.to_string())? = Some(token.to_owned());
        Ok(())
    }
    pub fn clear() -> Result<(), String> {
        *TOKEN.lock().map_err(|e| e.to_string())? = None;
        Ok(())
    }
}

static CACHE: Mutex<Option<(String, Instant)>> = Mutex::new(None);

fn remember(tokens: &Tokens) -> Result<(), String> {
    // Renew a minute early so a token does not expire during an upload.
    let life = Duration::from_secs(tokens.expires_in.saturating_sub(60));
    *CACHE.lock().map_err(|e| e.to_string())? =
        Some((tokens.access_token.clone(), Instant::now() + life));
    Ok(())
}

pub fn connect() -> Result<String, String> {
    let tokens = login(
        &config()?,
        |url| open::that(url).map_err(|e| format!("Browser nahi khula: {e}")),
        LOGIN_TIMEOUT,
    )?;
    let refresh_token = tokens
        .refresh_token
        .as_deref()
        .ok_or("Google ne mustaqil login nahi diya. Dobara Connect karein.")?;
    store::save(refresh_token)?;
    remember(&tokens)?;
    Ok(tokens.access_token)
}

pub fn has_login() -> Result<bool, String> {
    Ok(build_secret().is_some() && store::load()?.is_some())
}

pub fn access_token(force_refresh: bool) -> Result<String, String> {
    if !force_refresh {
        if let Some((token, until)) = CACHE.lock().map_err(|e| e.to_string())?.as_ref() {
            if Instant::now() < *until {
                return Ok(token.clone());
            }
        }
    }
    let saved =
        store::load()?.ok_or("Google Drive connected nahi. Connect Google Drive dabayein.")?;
    match refresh(&config()?, &saved) {
        Ok(tokens) => {
            if let Some(rotated) = tokens.refresh_token.as_deref() {
                store::save(rotated)?;
            }
            remember(&tokens)?;
            Ok(tokens.access_token)
        }
        Err(TokenError::LoginExpired) => {
            disconnect()?;
            Err(
                "Google Drive ka login khatam ho gaya. Dobara Connect Google Drive dabayein."
                    .into(),
            )
        }
        Err(TokenError::Other(message)) => Err(message),
    }
}

pub fn disconnect() -> Result<(), String> {
    *CACHE.lock().map_err(|e| e.to_string())? = None;
    store::clear()
}

#[cfg(test)]
mod tests;

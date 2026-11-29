//! Google Drive sign-in commands. Android has no desktop login.

#[cfg(desktop)]
use crate::google_auth as auth;

#[cfg(mobile)]
mod auth {
    const UNSUPPORTED: &str = "Google Drive sign-in is available in the Windows app only.";
    pub fn connect() -> Result<String, String> {
        Err(UNSUPPORTED.into())
    }
    pub fn has_login() -> Result<bool, String> {
        Ok(false)
    }
    pub fn access_token(_force_refresh: bool) -> Result<String, String> {
        Err(UNSUPPORTED.into())
    }
    pub fn disconnect() -> Result<(), String> {
        Ok(())
    }
}

/// Network and browser waits run off the window thread.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn google_connect() -> Result<String, String> {
    blocking(auth::connect).await
}

#[tauri::command]
pub async fn google_has_login() -> Result<bool, String> {
    blocking(auth::has_login).await
}

#[tauri::command]
pub async fn google_access_token(force_refresh: bool) -> Result<String, String> {
    blocking(move || auth::access_token(force_refresh)).await
}

#[tauri::command]
pub async fn google_disconnect() -> Result<(), String> {
    blocking(auth::disconnect).await
}

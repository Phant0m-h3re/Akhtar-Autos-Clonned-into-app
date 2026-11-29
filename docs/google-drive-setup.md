# Google Drive backup

Drive keeps one snapshot of the shop data (`akhtar-autos-backup.json` in the **Akhtar Autos Data** folder) in the owner's own Google Drive. It is a backup and restore point, not live multi-device sync. The app only asks for the limited `drive.file` scope.

## How sign-in works per platform

| Where | Sign-in | Stays signed in |
| --- | --- | --- |
| Installed Windows app | Rust login (`src-tauri/src/google_auth.rs`): system browser, loopback `127.0.0.1`, PKCE, `state` check | Refresh token in Windows Credential Manager; the app refreshes silently and retries once after a 401 |
| Web build | Google Identity popup (`VITE_GOOGLE_CLIENT_ID`) | Session only; may need Connect again |
| Android app | Not available (the button says so) | n/a |

## One-time setup (owner)

The OAuth client is a **Desktop app** client in Google Cloud Console (project with the Drive API enabled). The client ID is public and lives in the code. Google's Desktop clients still need the client secret when exchanging the login code, so it is supplied at build time and never committed (the repository is public):

1. Google Cloud Console > APIs & Services > Credentials > open the Desktop OAuth client > copy **Client secret**.
2. GitHub repository > Settings > Secrets and variables > Actions > **New repository secret**.
3. Name: `GOOGLE_DESKTOP_CLIENT_SECRET`, value: the client secret. Save.
4. Run the **Release (Windows update)** workflow. It stops with an error if the secret is missing, and passes it to the Rust build as an environment variable.

Everything else in CI (tests, Android build) runs without this secret. A local build without it simply shows "Google Drive ki setting shamil nahi hai" when Connect is pressed.

To test the browser build locally, put `VITE_GOOGLE_CLIENT_ID=...` (a **Web application** client) in `.env` (see `.env.example`).

## Protection against overwriting a backup

The app remembers the Drive file id and `modifiedTime` it last uploaded or restored. Before every upload it compares them with the file now in Drive:

- Same file, same time: upload replaces it.
- No file in Drive: upload creates it.
- Anything else (another computer saved, or this is a fresh install with an older Drive backup): **automatic upload stops** and shows a message. A manual **Upload / Sync Now** asks first; if confirmed, the old file is renamed to `akhtar-autos-backup-purana-<time>.json` and kept, never deleted.

## Restore

Restore checks the Drive file first (format and all tables). In the installed apps it then writes a safety backup (`pre-restore-backups/before-drive-restore-*.json` in the app data folder); **if that safety backup fails, nothing is restored**. Only then are the app tables replaced.

## Limits

- Snapshot only; two computers editing at once are not merged.
- If Google revokes access or the saved login expires, press Connect Google Drive again.
- The check-then-upload step is not atomic: two computers uploading at the very same moment could still race.

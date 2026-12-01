import { invoke } from "@tauri-apps/api/core";
import { db, DATA_TABLES } from "./db";
import { buildBackupPayload, writeSafetyBackup } from "./backup";

const CLIENT_ID = import.meta.env["VITE_GOOGLE_CLIENT_ID"] as string | undefined;
const FOLDER_NAME = "Akhtar Autos Data";
const BACKUP_NAME = "akhtar-autos-backup.json";
const SCOPE = "https://www.googleapis.com/auth/drive.file";
type DriveFile = { id: string; name: string; mimeType?: string; modifiedTime?: string };
let tokenClient: { requestAccessToken: (opts?: { prompt?: string }) => void } | null = null;
let accessToken = "";
let pendingResolve: ((token: string) => void) | null = null;
let pendingReject: ((error: Error) => void) | null = null;

function loadScript(src: string) {
  return new Promise<void>((resolve, reject) => {
    if (document.querySelector("script[data-google-identity]")) {
      resolve();
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.defer = true;
    script.dataset["googleIdentity"] = "true";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Google sign-in library load nahi hui."));
    document.head.appendChild(script);
  });
}
type TokenResponse = { access_token?: string; error?: string; error_description?: string };
type TokenClientConfig = {
  client_id: string;
  scope: string;
  callback: (response: TokenResponse) => void;
};
type GoogleIdentity = {
  accounts?: {
    oauth2?: {
      initTokenClient: (config: TokenClientConfig) => {
        requestAccessToken: (opts?: { prompt?: string }) => void;
      };
    };
  };
};
declare global {
  interface Window {
    google?: GoogleIdentity;
  }
}
export type DrivePlatform = "web" | "desktop" | "android";
/** Installed Windows app uses the Rust login; Android has none; the browser uses Google Identity. */
export function drivePlatform(): DrivePlatform {
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return "web";
  return /android/i.test(navigator.userAgent) ? "android" : "desktop";
}
export function driveConfigured() {
  const platform = drivePlatform();
  if (platform === "android") return false;
  if (platform === "desktop") return true;
  return Boolean(CLIENT_ID);
}
export const ANDROID_DRIVE_MESSAGE = "Google Drive Android par abhi available nahi hai.";
const desktopToken = (forceRefresh: boolean) =>
  invoke<string>("google_access_token", { forceRefresh });
async function requestGoogleToken(prompt: "" | "consent"): Promise<string> {
  if (!CLIENT_ID)
    throw new Error(
      "Google Drive connect karne ke liye VITE_GOOGLE_CLIENT_ID configure karna zaroori hai.",
    );
  await loadScript("https://accounts.google.com/gsi/client");
  const google = window.google;
  const oauth2 = google?.accounts?.oauth2;
  if (!oauth2) throw new Error("Google authorization library available nahi.");
  return new Promise((resolve, reject) => {
    pendingResolve = resolve;
    pendingReject = reject;
    tokenClient = oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: SCOPE,
      callback: (response: TokenResponse) => {
        if (response.error || !response.access_token) {
          pendingReject?.(
            new Error(response.error_description || response.error || "Google sign-in required."),
          );
        } else {
          accessToken = response.access_token;
          pendingResolve?.(accessToken);
        }
        pendingResolve = null;
        pendingReject = null;
      },
    });
    tokenClient!.requestAccessToken({ prompt });
  });
}
export async function connectGoogleDrive(): Promise<string> {
  const platform = drivePlatform();
  if (platform === "android") throw new Error(ANDROID_DRIVE_MESSAGE);
  if (platform === "desktop") {
    accessToken = await invoke<string>("google_connect");
    return accessToken;
  }
  return requestGoogleToken("consent");
}
// Re-acquire a short-lived token without showing the consent screen when Google
// still has an active session and the user previously granted access.
export async function restoreGoogleDriveSession(): Promise<boolean> {
  const platform = drivePlatform();
  if (platform === "android") return false;
  if (platform === "desktop") {
    try {
      if (!(await invoke<boolean>("google_has_login"))) return false;
      accessToken = await desktopToken(false);
      return true;
    } catch {
      accessToken = "";
      return false;
    }
  }
  if (!CLIENT_ID) return false;
  try {
    await requestGoogleToken("");
    return true;
  } catch {
    accessToken = "";
    return false;
  }
}
export async function disconnectGoogleDrive(): Promise<void> {
  accessToken = "";
  tokenClient = null;
  if (drivePlatform() === "desktop") await invoke<void>("google_disconnect");
}
export function isGoogleDriveConnected() {
  return Boolean(accessToken);
}
/** After a 401: the installed app forces a refresh; the browser asks Google again silently. */
async function refreshAccessToken(): Promise<boolean> {
  if (drivePlatform() === "desktop") {
    try {
      accessToken = await desktopToken(true);
      return true;
    } catch {
      accessToken = "";
      return false;
    }
  }
  return restoreGoogleDriveSession();
}
async function authorizedFetch(url: string, init: RequestInit = {}) {
  if (!accessToken && !(await restoreGoogleDriveSession()))
    throw new Error(
      "Google Drive session expire hai. Settings mein Connect Google Drive press karein.",
    );
  const send = () =>
    fetch(url, {
      ...init,
      headers: { Authorization: "Bearer " + accessToken, ...(init.headers || {}) },
    });
  let response = await send();
  if (response.status === 401 && (await refreshAccessToken())) response = await send();
  return response;
}
async function api(path: string, init: RequestInit = {}) {
  const response = await authorizedFetch("https://www.googleapis.com/drive/v3/" + path, init);
  if (!response.ok)
    throw new Error(
      "Google Drive error: " + response.status + " " + (await response.text()).slice(0, 250),
    );
  return response;
}
async function findOrCreateFolder(): Promise<string> {
  const q = encodeURIComponent(
    "name='" +
      FOLDER_NAME +
      "' and mimeType='application/vnd.google-apps.folder' and trashed=false",
  );
  const found = await (await api("files?q=" + q + "&fields=files(id,name)&pageSize=10")).json();
  if (found.files?.length) return (found.files as DriveFile[])[0]!.id;
  const created = await (
    await api("files?fields=id", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" }),
    })
  ).json();
  return created.id as string;
}
const META_FILE_ID = "driveLastFileId";
const META_MODIFIED = "driveLastModifiedTime";
export type RemoteBackup = { id: string; modifiedTime: string };

/** Raised when Drive holds a backup this computer never uploaded or restored. */
export class DriveConflictError extends Error {
  readonly remoteModified: string;
  constructor(remoteModified: string) {
    super(
      "Drive par doosra backup mojood hai jo is computer ne upload ya restore nahi kiya. Auto upload ruk gaya, purana backup mehfooz hai.",
    );
    this.name = "DriveConflictError";
    this.remoteModified = remoteModified;
  }
}

/** Overwrite only when the Drive file is exactly the one this computer last saw. */
export function decideUpload(
  remote: RemoteBackup | null,
  tracked: RemoteBackup | null,
): "create" | "overwrite" | "conflict" {
  if (!remote) return "create";
  if (tracked && tracked.id === remote.id && tracked.modifiedTime === remote.modifiedTime)
    return "overwrite";
  return "conflict";
}

async function readTracking(): Promise<RemoteBackup | null> {
  const id = (await db.meta.get(META_FILE_ID))?.value;
  const modifiedTime = (await db.meta.get(META_MODIFIED))?.value;
  return typeof id === "string" && id && typeof modifiedTime === "string" && modifiedTime
    ? { id, modifiedTime }
    : null;
}
async function saveTracking(remote: RemoteBackup) {
  await db.meta.put({ key: META_FILE_ID, value: remote.id });
  await db.meta.put({ key: META_MODIFIED, value: remote.modifiedTime });
}
async function findBackupFile(folderId: string): Promise<RemoteBackup | null> {
  const q = encodeURIComponent(
    "name='" + BACKUP_NAME + "' and '" + folderId + "' in parents and trashed=false",
  );
  const found = await (
    await api("files?q=" + q + "&fields=files(id,name,modifiedTime)&pageSize=10")
  ).json();
  const files = ((found.files as DriveFile[] | undefined) ?? []).filter((f) => f.modifiedTime);
  files.sort((a, b) => (b.modifiedTime || "").localeCompare(a.modifiedTime || ""));
  const newest = files[0];
  return newest ? { id: newest.id, modifiedTime: newest.modifiedTime! } : null;
}

export type UploadOptions = {
  /** Background upload: never replaces a backup this computer has not seen. */
  auto?: boolean;
  /** Manual upload: asked before replacing an unknown backup. The old file is renamed, not deleted. */
  confirmReplace?: (remoteModifiedTime: string) => Promise<boolean>;
};

/** Returns the new Drive modifiedTime, or null if the person declined to replace. */
export async function uploadDriveBackup(options: UploadOptions = {}): Promise<string | null> {
  const folderId = await findOrCreateFolder();
  const existing = await findBackupFile(folderId);
  const decision = decideUpload(existing, await readTracking());
  const payload = await buildBackupPayload();
  if (decision === "conflict" && existing) {
    if (options.auto || !options.confirmReplace)
      throw new DriveConflictError(existing.modifiedTime);
    if (!(await options.confirmReplace(existing.modifiedTime))) return null;
    const keptName =
      "akhtar-autos-backup-purana-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
    await api("files/" + existing.id + "?fields=id", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: keptName }),
    });
  }
  const overwrite = decision === "overwrite" && existing;
  const metadata = {
    name: BACKUP_NAME,
    mimeType: "application/json",
    parents: overwrite ? undefined : [folderId],
  };
  const boundary = "akhtar_autos_boundary";
  const body = new Blob([
    "--" +
      boundary +
      "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
      JSON.stringify(metadata) +
      "\r\n",
    "--" + boundary + "\r\nContent-Type: application/json\r\n\r\n",
    JSON.stringify(payload),
    "\r\n--" + boundary + "--",
  ]);
  const base = "https://www.googleapis.com/upload/drive/v3/files";
  const url =
    (overwrite ? base + "/" + existing.id : base) + "?uploadType=multipart&fields=id,modifiedTime";
  const response = await authorizedFetch(url, {
    method: overwrite ? "PATCH" : "POST",
    headers: { "Content-Type": "multipart/related; boundary=" + boundary },
    body,
  });
  if (!response.ok)
    throw new Error(
      "Backup upload failed: " + response.status + " " + (await response.text()).slice(0, 250),
    );
  const saved = (await response.json()) as DriveFile;
  const modifiedTime = saved.modifiedTime || new Date().toISOString();
  await saveTracking({ id: saved.id, modifiedTime });
  return modifiedTime;
}

export async function restoreDriveBackup(): Promise<string> {
  const folderId = await findOrCreateFolder();
  const file = await findBackupFile(folderId);
  if (!file) throw new Error("Connected Google Drive mein Akhtar Autos backup nahi mila.");
  const payload = await (await api("files/" + file.id + "?alt=media")).json();
  if (payload.app !== "Akhtar Autos" || !payload.formatVersion)
    throw new Error("Drive backup format valid nahi.");
  for (const name of DATA_TABLES) {
    if (!Array.isArray(payload[name]))
      throw new Error("Backup mein " + name + " table missing hai.");
  }
  // In the installed apps, restore never runs unless the current data was saved first.
  if (drivePlatform() !== "web") {
    try {
      await writeSafetyBackup("pre-restore-backups", "before-drive-restore");
    } catch (e) {
      throw new Error(
        "Restore nahi hua: pehle ka data mehfooz karne wala safety backup nahi ban saka (" +
          (e instanceof Error ? e.message : String(e)) +
          "). Aap ka data jaisa tha waisa hi hai.",
      );
    }
  }
  await db.transaction(
    "rw",
    DATA_TABLES.map((name) => db.table(name)),
    async () => {
      for (const name of DATA_TABLES) {
        const rows = payload[name] as unknown[];
        await db.table(name).clear();
        if (rows.length) await db.table(name).bulkAdd(rows);
      }
    },
  );
  // The restored meta table came from the backup, so record what this computer now matches afterwards.
  await saveTracking(file);
  return file.modifiedTime;
}

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn(async (cmd: string, _args?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "google_has_login") return true;
  if (cmd === "google_access_token") return "token-1";
  if (cmd === "google_connect") return "token-connect";
  return undefined;
});
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args),
}));

const safetyBackup = vi.fn(async (_folder: string, _prefix: string) => "safety.json");
vi.mock("@/lib/backup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/backup")>()),
  writeSafetyBackup: (folder: string, prefix: string) => safetyBackup(folder, prefix),
}));

import { db } from "@/lib/db";
import { ensureDefaults, saveParty } from "@/lib/ops";
import { buildBackupPayload } from "@/lib/backup";
import {
  connectGoogleDrive,
  decideUpload,
  disconnectGoogleDrive,
  DriveConflictError,
  driveConfigured,
  restoreDriveBackup,
  restoreGoogleDriveSession,
  uploadDriveBackup,
} from "@/lib/googleDrive";

type Stored = {
  id: string;
  name: string;
  modifiedTime: string;
  content: string;
  parents: string[];
};

/** A tiny in-memory Google Drive. */
function fakeDrive() {
  const files: Stored[] = [];
  const calls: string[] = [];
  let clock = 0;
  let next = 0;
  let expireNextCall = false;
  const stamp = () => new Date(Date.UTC(2026, 10, 29, 10, 0, ++clock)).toISOString();
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push(method + " " + url.pathname);
    if (expireNextCall) {
      expireNextCall = false;
      return json({ error: "expired" }, 401);
    }
    if (url.pathname === "/drive/v3/files" && method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      if (q.includes("mimeType='application/vnd.google-apps.folder'"))
        return json({ files: [{ id: "folder-1", name: "Akhtar Autos Data" }] });
      const name = /name='([^']+)'/.exec(q)![1];
      return json({
        files: files
          .filter((f) => f.name === name)
          .map(({ id, name, modifiedTime }) => ({ id, name, modifiedTime })),
      });
    }
    if (url.pathname.startsWith("/drive/v3/files/") && method === "GET") {
      const file = files.find((f) => url.pathname.endsWith(f.id))!;
      return new Response(file.content, { status: 200 });
    }
    if (url.pathname.startsWith("/drive/v3/files/") && method === "PATCH") {
      const file = files.find((f) => url.pathname.endsWith(f.id))!;
      file.name = JSON.parse(String(init.body)).name;
      file.modifiedTime = stamp();
      return json({ id: file.id });
    }
    if (url.pathname.startsWith("/upload/drive/v3/files")) {
      const text = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader(); // jsdom's Blob has no text()
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsText(init.body as Blob);
      });
      const parts = text
        .split("--akhtar_autos_boundary")
        .filter((part) => part.trim() && part.trim() !== "--");
      const bodyOf = (part: string) =>
        part.slice(part.indexOf("\r\n\r\n") + 4).replace(/\r\n$/, "");
      const meta = JSON.parse(bodyOf(parts[0]!));
      const content = bodyOf(parts[1]!);
      if (method === "POST") {
        const file = {
          id: "file-" + ++next,
          name: meta.name,
          modifiedTime: stamp(),
          content,
          parents: meta.parents ?? [],
        };
        files.push(file);
        return json({ id: file.id, modifiedTime: file.modifiedTime });
      }
      const file = files.find((f) => url.pathname.endsWith(f.id))!;
      file.content = content;
      file.modifiedTime = stamp();
      return json({ id: file.id, modifiedTime: file.modifiedTime });
    }
    return json({ error: "unexpected " + method + " " + url.pathname }, 500);
  };
  return {
    files,
    calls,
    fetchImpl,
    expireNextCall: () => {
      expireNextCall = true;
    },
  };
}

const customers = async () => (await db.customers.toArray()).map((c) => c.name).sort();

describe("Google Drive in the installed Windows app", () => {
  let drive: ReturnType<typeof fakeDrive>;
  beforeEach(async () => {
    (window as unknown as Record<string, unknown>)["__TAURI_INTERNALS__"] = {};
    drive = fakeDrive();
    vi.stubGlobal("fetch", drive.fetchImpl);
    invokeMock.mockClear();
    safetyBackup.mockClear();
    safetyBackup.mockImplementation(async () => "safety.json");
    await db.delete();
    await db.open();
    await ensureDefaults();
    await saveParty("customers", { name: "Ali" });
    await disconnectGoogleDrive();
    await connectGoogleDrive();
  });
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>)["__TAURI_INTERNALS__"];
    vi.unstubAllGlobals();
  });

  it("uses the Rust commands, not the Google popup", async () => {
    expect(driveConfigured()).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("google_connect", undefined);
    invokeMock.mockClear();
    expect(await restoreGoogleDriveSession()).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("google_has_login", undefined);
    expect(invokeMock).toHaveBeenCalledWith("google_access_token", { forceRefresh: false });
  });

  it("does not restore a session when nobody has logged in", async () => {
    invokeMock.mockImplementationOnce(async () => false);
    expect(await restoreGoogleDriveSession()).toBe(false);
  });

  it("disconnect is async and clears the saved login", async () => {
    await disconnectGoogleDrive();
    expect(invokeMock).toHaveBeenCalledWith("google_disconnect", undefined);
  });

  it("retries once with a forced refresh after a 401", async () => {
    drive.expireNextCall();
    await uploadDriveBackup();
    expect(invokeMock).toHaveBeenCalledWith("google_access_token", { forceRefresh: true });
    expect(drive.files).toHaveLength(1);
  });

  it("decides upload only from the exact file this computer last saw", () => {
    const seen = { id: "a", modifiedTime: "t1" };
    expect(decideUpload(null, null)).toBe("create");
    expect(decideUpload(seen, { ...seen })).toBe("overwrite");
    expect(decideUpload(seen, null)).toBe("conflict");
    expect(decideUpload(seen, { id: "b", modifiedTime: "t1" })).toBe("conflict");
    expect(decideUpload(seen, { id: "a", modifiedTime: "t0" })).toBe("conflict");
  });

  it("first upload creates the file; later uploads update it", async () => {
    await uploadDriveBackup({ auto: true });
    await saveParty("customers", { name: "Bilal" });
    await uploadDriveBackup({ auto: true });
    expect(drive.files).toHaveLength(1);
    expect(JSON.parse(drive.files[0]!.content).customers).toHaveLength(2);
  });

  it("auto upload never overwrites a backup from another computer, even from an empty new install", async () => {
    const other = JSON.stringify({
      ...(await buildBackupPayload()),
      customers: [{ id: "x", name: "Other PC" }],
    });
    drive.files.push({
      id: "file-9",
      name: "akhtar-autos-backup.json",
      modifiedTime: "2026-11-01T00:00:00.000Z",
      content: other,
      parents: ["folder-1"],
    });
    await expect(uploadDriveBackup({ auto: true })).rejects.toBeInstanceOf(DriveConflictError);
    expect(drive.files[0]!.content).toBe(other);
    expect(drive.calls.some((c) => c.startsWith("PATCH") || c.startsWith("POST"))).toBe(false);
  });

  it("auto upload stops when the Drive file changed after our last sync", async () => {
    await uploadDriveBackup({ auto: true });
    drive.files[0]!.modifiedTime = "2099-01-01T00:00:00.000Z"; // someone else saved
    const before = drive.files[0]!.content;
    await expect(uploadDriveBackup({ auto: true })).rejects.toBeInstanceOf(DriveConflictError);
    expect(drive.files[0]!.content).toBe(before);
  });

  it("manual upload asks first and keeps the old backup under a new name", async () => {
    drive.files.push({
      id: "file-9",
      name: "akhtar-autos-backup.json",
      modifiedTime: "2026-11-01T00:00:00.000Z",
      content: "OLD",
      parents: ["folder-1"],
    });
    const declined = await uploadDriveBackup({ confirmReplace: async () => false });
    expect(declined).toBeNull();
    expect(drive.files).toHaveLength(1);
    expect(drive.files[0]!.name).toBe("akhtar-autos-backup.json");

    const confirmReplace = vi.fn(async () => true);
    expect(await uploadDriveBackup({ confirmReplace })).toEqual(expect.any(String));
    expect(confirmReplace).toHaveBeenCalledWith("2026-11-01T00:00:00.000Z");
    const kept = drive.files.find((f) => f.id === "file-9")!;
    expect(kept.content).toBe("OLD");
    expect(kept.name).toMatch(/^akhtar-autos-backup-purana-/);
    const fresh = drive.files.find((f) => f.name === "akhtar-autos-backup.json")!;
    expect(JSON.parse(fresh.content).customers).toHaveLength(1);
  });

  it("restore makes a safety backup first, then replaces the data", async () => {
    await uploadDriveBackup({ auto: true });
    await saveParty("customers", { name: "Later" });
    await restoreDriveBackup();
    expect(safetyBackup).toHaveBeenCalledWith("pre-restore-backups", "before-drive-restore");
    expect(await customers()).toEqual(["Ali"]);
    // after a restore the computer is in sync, so the next auto upload is allowed
    await expect(uploadDriveBackup({ auto: true })).resolves.toEqual(expect.any(String));
  });

  it("restore does nothing when the safety backup fails", async () => {
    await uploadDriveBackup({ auto: true });
    await saveParty("customers", { name: "Later" });
    safetyBackup.mockImplementationOnce(async () => {
      throw new Error("disk full");
    });
    await expect(restoreDriveBackup()).rejects.toThrow(/safety backup/);
    expect(await customers()).toEqual(["Ali", "Later"]);
  });

  it("restore of a broken Drive file leaves current data and makes no safety backup", async () => {
    const payload = await buildBackupPayload();
    delete (payload as Record<string, unknown>)["audit"];
    drive.files.push({
      id: "file-9",
      name: "akhtar-autos-backup.json",
      modifiedTime: "2026-11-01T00:00:00.000Z",
      content: JSON.stringify(payload),
      parents: ["folder-1"],
    });
    await expect(restoreDriveBackup()).rejects.toThrow(/audit/);
    expect(await customers()).toEqual(["Ali"]);
    expect(safetyBackup).not.toHaveBeenCalled();
  });
});

describe("Google Drive on Android", () => {
  beforeEach(() => {
    (window as unknown as Record<string, unknown>)["__TAURI_INTERNALS__"] = {};
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Linux; Android 14) Chrome",
    );
    invokeMock.mockClear();
  });
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>)["__TAURI_INTERNALS__"];
    vi.restoreAllMocks();
  });

  it("is not available and never calls the desktop login", async () => {
    expect(driveConfigured()).toBe(false);
    await expect(connectGoogleDrive()).rejects.toThrow(/Android/);
    expect(await restoreGoogleDriveSession()).toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

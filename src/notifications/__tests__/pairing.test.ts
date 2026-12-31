import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fileLock from "../../lib/file-lock.js";
import { approvePairing, issuePairingCode, revokePairing, type PairingPaths } from "../platforms/pairing.js";

describe("pairing files", () => {
  let dir: string;
  let notify: string;
  let env: NodeJS.ProcessEnv;
  let paths: PairingPaths;

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-pairing-files-")));
    notify = join(dir, "state", "notify");
    mkdirSync(notify, { recursive: true });
    env = { OMC_HOME: dir };
    paths = { pendingFile: join(dir, "pending.json"), allowFile: join(dir, "allow.json") };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it("removes a sender when its last-used file does not parse, and leaves that file as it is", () => {
    const allow = join(notify, "allow-fake-chat.json");
    const seen = join(notify, "seen-fake-chat.json");
    writeFileSync(allow, JSON.stringify({ senders: ["alice", "bob"], granted: { alice: "2026-12-01T10:00:00.000Z" } }));
    writeFileSync(seen, "{not json");

    expect(revokePairing("fake-chat", "alice", env)).toBe("revoked-seen-unreadable");
    expect(JSON.parse(readFileSync(allow, "utf-8"))).toEqual({ senders: ["bob"] });
    expect(readFileSync(seen, "utf-8")).toBe("{not json");
  });

  it("still stops a revoke, and writes nothing, when the allow file does not parse", () => {
    const allow = join(notify, "allow-fake-chat.json");
    writeFileSync(allow, '{"senders": ["alice",]}');

    expect(revokePairing("fake-chat", "alice", env)).toBe("unreadable");
    expect(readFileSync(allow, "utf-8")).toBe('{"senders": ["alice",]}');
  });

  it("refuses to approve while the pairing file is locked by another process, and writes nothing", () => {
    const { code } = issuePairingCode("fake-chat", "carol", paths)!;
    vi.spyOn(fileLock, "acquireFileLockSync").mockReturnValue(null);

    expect(approvePairing("fake-chat", code, paths)).toEqual({
      ok: false,
      error: expect.stringContaining("is locked by another process"),
    });

    vi.restoreAllMocks();
    expect(existsSync(paths.allowFile)).toBe(false);
    expect(Object.keys(JSON.parse(readFileSync(paths.pendingFile, "utf-8")).codes)).toEqual([code]);
  });

  it("refuses to revoke while the allow file is locked by another process, and writes nothing", () => {
    const allow = join(notify, "allow-fake-chat.json");
    const before = JSON.stringify({ senders: ["alice"] });
    writeFileSync(allow, before);
    vi.spyOn(fileLock, "acquireFileLockSync").mockReturnValue(null);

    expect(revokePairing("fake-chat", "alice", env)).toBe("locked");
    vi.restoreAllMocks();
    expect(readFileSync(allow, "utf-8")).toBe(before);
  });
});

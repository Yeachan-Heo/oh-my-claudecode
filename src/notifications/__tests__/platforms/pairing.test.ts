import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvePairing,
  issuePairingCode,
  PAIRING_CODE_LENGTH,
  requestPairing,
  type PairingPaths,
} from "../../platforms/pairing.js";
import { senderAllowed } from "../../platforms/inbound.js";
import type { PlatformAdapter } from "../../platforms/registry.js";
import type { NotificationPayload } from "../../types.js";

describe("pairing", () => {
  let dir: string;
  let paths: PairingPaths;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-pairing-"));
    paths = { pendingFile: join(dir, "pending.json"), allowFile: join(dir, "allow.json") };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("issues a six-character code and returns the same code for the same sender", () => {
    const first = issuePairingCode("fake-chat", "alice", paths);
    expect(first.created).toBe(true);
    expect(first.code).toHaveLength(PAIRING_CODE_LENGTH);
    expect(first.code).toMatch(/^[A-HJ-NP-Z2-9]+$/);

    const again = issuePairingCode("fake-chat", "alice", paths);
    expect(again).toEqual({ code: first.code, created: false });
  });

  it("allows the sender after approval with the right code, in a 0600 file", () => {
    const { code } = issuePairingCode("fake-chat", "alice", paths);
    expect(senderAllowed("fake-chat", "alice", {}, paths.allowFile)).toBe(false);

    expect(approvePairing("fake-chat", code, paths)).toEqual({ ok: true, senderId: "alice" });

    expect(senderAllowed("fake-chat", "alice", {}, paths.allowFile)).toBe(true);
    expect(statSync(paths.allowFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(paths.allowFile, "utf-8"))).toEqual({ senders: ["alice"] });
    expect(JSON.parse(readFileSync(paths.pendingFile, "utf-8")).codes).toEqual({});
  });

  it("accepts the code in any letter case", () => {
    const { code } = issuePairingCode("fake-chat", "bob", paths);
    expect(approvePairing("fake-chat", code.toLowerCase(), paths).ok).toBe(true);
  });

  it("refuses a wrong code and changes no file", () => {
    issuePairingCode("fake-chat", "carol", paths);
    const result = approvePairing("fake-chat", "ZZZZZZ", paths);
    expect(result.ok).toBe(false);
    expect(existsSync(paths.allowFile)).toBe(false);
    expect(senderAllowed("fake-chat", "carol", {}, paths.allowFile)).toBe(false);
  });

  it("sends the code to the owner once per unknown sender", async () => {
    const send = vi.fn(async (_payload: NotificationPayload) => ({ platform: "fake-chat", success: true }));
    const adapter: PlatformAdapter = { id: "fake-chat", send };

    const first = await requestPairing(adapter, "dave", paths);
    expect(first).toEqual({ platform: "fake-chat", success: true });
    expect(send).toHaveBeenCalledTimes(1);
    const payload = send.mock.calls[0][0];
    const { code } = issuePairingCode("fake-chat", "dave", paths);
    expect(payload.message).toContain(code);
    expect(payload.message).toContain("omc notify pair approve fake-chat");

    expect(await requestPairing(adapter, "dave", paths)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

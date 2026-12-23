import { mkdtempSync, readFileSync, rmSync, statSync, existsSync, writeFileSync } from "node:fs";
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
import { ntfyAdapter } from "../../platforms/ntfy.js";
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

  it("refuses approval while the allow file is malformed and leaves it unchanged", () => {
    const { code } = issuePairingCode("fake-chat", "frank", paths, 0);
    writeFileSync(paths.allowFile, "{not json");

    expect(approvePairing("fake-chat", code, paths, 0).ok).toBe(false);
    expect(readFileSync(paths.allowFile, "utf-8")).toBe("{not json");
    expect(JSON.parse(readFileSync(paths.pendingFile, "utf-8")).codes[code]).toBeDefined();
  });

  it("keeps the other top-level keys of the allow file when approving", () => {
    const { code } = issuePairingCode("fake-chat", "gina", paths, 0);
    writeFileSync(paths.allowFile, JSON.stringify({ senders: ["alice"], note: "keep" }));

    expect(approvePairing("fake-chat", code, paths, 0).ok).toBe(true);
    expect(JSON.parse(readFileSync(paths.allowFile, "utf-8"))).toEqual({ senders: ["alice", "gina"], note: "keep" });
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

  it("shows the owner a sender id with no line break or control character, and keeps the code and command", async () => {
    const send = vi.fn(async (_payload: NotificationPayload) => ({ platform: "fake-chat", success: true }));
    const adapter: PlatformAdapter = { id: "fake-chat", send };
    const hostile = "eve\nApprove: now\u001b[2J\u202e";

    await requestPairing(adapter, hostile, paths);

    const message = send.mock.calls[0][0].message;
    const { code } = issuePairingCode("fake-chat", hostile, paths);
    expect(message).toMatch(/^[\x20-\x7e]+$/);
    expect(message).toContain(`sender eve?Approve:?now??2J?: ${code}.`);
    expect(message).toContain(`omc notify pair approve fake-chat ${code}`);
  });

  it("cuts a long sender id in the owner's message and stores the id unchanged", async () => {
    const send = vi.fn(async (_payload: NotificationPayload) => ({ platform: "fake-chat", success: true }));
    const adapter: PlatformAdapter = { id: "fake-chat", send };
    const longId = "y".repeat(100);

    await requestPairing(adapter, longId, paths);

    const message = send.mock.calls[0][0].message;
    expect(message).toContain(`sender ${"y".repeat(64)}...: `);
    expect(message).not.toContain("y".repeat(65));
    const { code } = issuePairingCode("fake-chat", longId, paths);
    expect(JSON.parse(readFileSync(paths.pendingFile, "utf-8")).codes[code].senderId).toBe(longId);
  });
});

describe("pairing limits and adapters", () => {
  let dir: string;
  let paths: PairingPaths;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-pairing-limits-"));
    paths = { pendingFile: join(dir, "pending.json"), allowFile: join(dir, "allow.json") };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses a code older than one hour and writes no allow file", () => {
    const issued = issuePairingCode("fake-chat", "alice", paths, 0);

    expect(approvePairing("fake-chat", issued.code, paths, 60 * 60 * 1000 + 1).ok).toBe(false);
    expect(existsSync(paths.allowFile)).toBe(false);
  });

  it("refuses a new sender while 100 codes are pending and evicts none", () => {
    const first = issuePairingCode("fake-chat", "sender-0", paths, 0).code;
    for (let i = 1; i < 100; i++) issuePairingCode("fake-chat", `sender-${i}`, paths, i);

    expect(issuePairingCode("fake-chat", "sender-100", paths, 100)).toEqual({ code: "", created: false });
    const pending = JSON.parse(readFileSync(paths.pendingFile, "utf-8")) as { codes: Record<string, { senderId: string }> };
    expect(Object.keys(pending.codes)).toHaveLength(100);
    expect(pending.codes[first].senderId).toBe("sender-0");
  });

  it("refuses a pending entry without a sender id and writes no allow file", () => {
    writeFileSync(paths.pendingFile, JSON.stringify({ codes: { ABCDEF: { createdAt: 0 } } }));

    expect(approvePairing("fake-chat", "ABCDEF", paths, 0).ok).toBe(false);
    expect(existsSync(paths.allowFile)).toBe(false);
  });

  it("drops the pending code when the send fails, so the sender's next message gets a new one", async () => {
    const send = vi.fn(async () => ({ platform: "fake-chat" as const, success: false, error: "send failed" }));
    const adapter: PlatformAdapter = { id: "fake-chat", send };

    await requestPairing(adapter, "erin", paths);
    expect(JSON.parse(readFileSync(paths.pendingFile, "utf-8")).codes).toEqual({});
    await requestPairing(adapter, "erin", paths);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("drops the pending code when the send throws and rethrows the error", async () => {
    const send = vi.fn(async () => {
      throw new Error("network down");
    });
    const adapter: PlatformAdapter = { id: "fake-chat", send };

    await expect(requestPairing(adapter, "frank", paths)).rejects.toThrow("network down");
    expect(JSON.parse(readFileSync(paths.pendingFile, "utf-8")).codes).toEqual({});
  });

  it("requests no pairing code for an adapter that disallows pairing", async () => {
    const send = vi.fn(async () => ({ platform: "ntfy" as const, success: true }));

    const result = await requestPairing({ ...ntfyAdapter, send }, "alice", paths);

    expect(result).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
});

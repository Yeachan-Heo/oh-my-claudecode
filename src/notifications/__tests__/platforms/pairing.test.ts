import { mkdtempSync, readFileSync, rmSync, statSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvePairing,
  issuePairingCode,
  PAIRING_CODE_LENGTH,
  PAIRING_MAX_PENDING,
  requestPairing,
  type PairingPaths,
} from "../../platforms/pairing.js";
import { senderAllowed } from "../../platforms/inbound.js";
import { ntfyAdapter } from "../../platforms/ntfy.js";
import type { PlatformAdapter } from "../../platforms/registry.js";
import type { NotificationPayload, NotificationResult } from "../../types.js";

const HOUR_MS = 60 * 60 * 1000;
const T0 = 1_800_000_000_000;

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
    const first = issuePairingCode("fake-chat", "alice", paths)!;
    expect(first.created).toBe(true);
    expect(first.code).toHaveLength(PAIRING_CODE_LENGTH);
    expect(first.code).toMatch(/^[A-HJ-NP-Z2-9]+$/);

    const again = issuePairingCode("fake-chat", "alice", paths);
    expect(again).toEqual({ code: first.code, created: false });
  });

  it("allows the sender after approval with the right code, in a 0600 file", () => {
    const { code } = issuePairingCode("fake-chat", "alice", paths)!;
    expect(senderAllowed("fake-chat", "alice", {}, paths.allowFile)).toBe(false);

    expect(approvePairing("fake-chat", code, paths)).toEqual({ ok: true, senderId: "alice" });

    expect(senderAllowed("fake-chat", "alice", {}, paths.allowFile)).toBe(true);
    expect(statSync(paths.allowFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(paths.allowFile, "utf-8"))).toEqual({ senders: ["alice"] });
    expect(JSON.parse(readFileSync(paths.pendingFile, "utf-8")).codes).toEqual({});
  });

  it("accepts the code in any letter case", () => {
    const { code } = issuePairingCode("fake-chat", "bob", paths)!;
    expect(approvePairing("fake-chat", code.toLowerCase(), paths).ok).toBe(true);
  });

  it("refuses a wrong code and changes no file", () => {
    issuePairingCode("fake-chat", "carol", paths);
    const result = approvePairing("fake-chat", "ZZZZZZ", paths);
    expect(result.ok).toBe(false);
    expect(existsSync(paths.allowFile)).toBe(false);
    expect(senderAllowed("fake-chat", "carol", {}, paths.allowFile)).toBe(false);
  });

  it("caps pending codes at ten per platform until one expires", () => {
    for (let i = 0; i < 10; i++) {
      expect(issuePairingCode("fake-chat", `s${i}`, paths, T0)?.created).toBe(true);
    }
    expect(issuePairingCode("fake-chat", "s10", paths, T0)).toBeNull();
    expect(issuePairingCode("fake-chat", "s10", paths, T0 + HOUR_MS)?.created).toBe(true);
  });

  it("expires a code after one hour and refuses to approve it", () => {
    const { code } = issuePairingCode("fake-chat", "erin", paths, T0)!;
    expect(approvePairing("fake-chat", code, paths, T0 + HOUR_MS).ok).toBe(false);
    expect(senderAllowed("fake-chat", "erin", {}, paths.allowFile)).toBe(false);
  });

  it("sends at most one pairing message per sender per hour, also after an approval", async () => {
    const send = vi.fn(async (_payload: NotificationPayload) => ({ platform: "fake-chat", success: true }));
    const adapter: PlatformAdapter = { id: "fake-chat", send };
    await requestPairing(adapter, "frank", paths, T0);
    const { code } = issuePairingCode("fake-chat", "frank", paths, T0)!;
    expect(approvePairing("fake-chat", code, paths, T0 + 10 * 60 * 1000).ok).toBe(true);
    expect(await requestPairing(adapter, "frank", paths, T0 + 20 * 60 * 1000)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("shows the sender id in the owner message as printable characters only", async () => {
    const send = vi.fn(async (_payload: NotificationPayload) => ({ platform: "fake-chat", success: true }));
    await requestPairing({ id: "fake-chat", send }, "eve\n`x`<b>", paths, T0);
    const message = send.mock.calls[0][0].message;
    expect(message).toContain("sender eve??x??b?:");
    expect(message).not.toMatch(/[\n`<>]/);
  });

  it("sends the code to the owner once per unknown sender", async () => {
    const send = vi.fn(async (_payload: NotificationPayload) => ({ platform: "fake-chat", success: true }));
    const adapter: PlatformAdapter = { id: "fake-chat", send };

    const first = await requestPairing(adapter, "dave", paths);
    expect(first).toEqual({ platform: "fake-chat", success: true });
    expect(send).toHaveBeenCalledTimes(1);
    const payload = send.mock.calls[0][0];
    const { code } = issuePairingCode("fake-chat", "dave", paths)!;
    expect(payload.message).toContain(code);
    expect(payload.message).toContain("omc notify pair approve fake-chat");

    expect(await requestPairing(adapter, "dave", paths)).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("forgets a code the owner was not sent, so the sender can ask again", async () => {
    const send = vi.fn(
      async (_payload: NotificationPayload): Promise<NotificationResult> => ({ platform: "fake-chat", success: false, error: "down" }),
    );
    const adapter: PlatformAdapter = { id: "fake-chat", send };
    expect((await requestPairing(adapter, "gina", paths, T0))?.success).toBe(false);
    send.mockResolvedValueOnce({ platform: "fake-chat", success: true });
    expect((await requestPairing(adapter, "gina", paths, T0 + 60_000))?.success).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("forgets a code when the adapter throws, and passes the error on", async () => {
    const send = vi.fn(async (_payload: NotificationPayload) => {
      throw new Error("network down");
    });
    const adapter: PlatformAdapter = { id: "fake-chat", send };
    await expect(requestPairing(adapter, "ivy", paths, T0)).rejects.toThrow("network down");
    expect(issuePairingCode("fake-chat", "ivy", paths, T0)?.created).toBe(true);
  });

  it("refuses to approve over an allow file that does not parse, and leaves it unchanged", () => {
    const { code } = issuePairingCode("fake-chat", "hal", paths, T0)!;
    writeFileSync(paths.allowFile, '{"senders": ["amy",]}');
    const result = approvePairing("fake-chat", code, paths, T0);
    expect(result.ok).toBe(false);
    expect(readFileSync(paths.allowFile, "utf-8")).toBe('{"senders": ["amy",]}');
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
    const issued = issuePairingCode("fake-chat", "alice", paths, 0)!;

    expect(approvePairing("fake-chat", issued.code, paths, 60 * 60 * 1000 + 1).ok).toBe(false);
    expect(existsSync(paths.allowFile)).toBe(false);
  });

  it("keeps at most PAIRING_MAX_PENDING pending codes", () => {
    for (let i = 0; i < 101; i++) issuePairingCode("fake-chat", `sender-${i}`, paths, i);

    const pending = JSON.parse(readFileSync(paths.pendingFile, "utf-8")) as { codes: Record<string, unknown> };
    expect(Object.keys(pending.codes)).toHaveLength(PAIRING_MAX_PENDING);
  });

  it("refuses a pending entry without a sender id and writes no allow file", () => {
    writeFileSync(paths.pendingFile, JSON.stringify({ codes: { ABCDEF: { createdAt: T0 } } }));

    expect(approvePairing("fake-chat", "ABCDEF", paths, T0).ok).toBe(false);
    expect(existsSync(paths.allowFile)).toBe(false);
  });

  it("requests no pairing code for an adapter that disallows pairing", async () => {
    const send = vi.fn(async () => ({ platform: "ntfy" as const, success: true }));

    expect(await requestPairing({ ...ntfyAdapter, send }, "alice", paths, T0)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the other top-level keys of the allow file when approving", () => {
    const { code } = issuePairingCode("fake-chat", "gina", paths, T0)!;
    writeFileSync(paths.allowFile, JSON.stringify({ senders: ["alice"], note: "keep" }));

    expect(approvePairing("fake-chat", code, paths, T0).ok).toBe(true);
    expect(JSON.parse(readFileSync(paths.allowFile, "utf-8"))).toEqual({ senders: ["alice", "gina"], note: "keep" });
  });

  it("cuts a long sender id in the owner's message and stores the id unchanged", async () => {
    const send = vi.fn(async (_payload: NotificationPayload) => ({ platform: "fake-chat", success: true }));
    const longId = "y".repeat(100);

    await requestPairing({ id: "fake-chat", send }, longId, paths, T0);

    const message = send.mock.calls[0][0].message;
    expect(message).toContain(`sender ${"y".repeat(64)}: `);
    expect(message).not.toContain("y".repeat(65));
    const { code } = issuePairingCode("fake-chat", longId, paths, T0)!;
    expect(JSON.parse(readFileSync(paths.pendingFile, "utf-8")).codes[code].senderId).toBe(longId);
  });
});

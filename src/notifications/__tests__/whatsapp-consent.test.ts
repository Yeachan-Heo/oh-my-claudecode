import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { whatsAppAdapter } from "../platforms/whatsapp.js";
import { WHATSAPP_BAN_RISK_NOTICE, WHATSAPP_NOT_ACCEPTED, setupWhatsApp, whatsAppBanRiskAccepted } from "../whatsapp-consent.js";

let dir: string;
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "whatsapp-consent-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
});

const fixedNow = () => new Date("2026-12-19T00:00:00.000Z");

describe("whatsapp ban-risk consent", () => {
  it("refuses without --accept-ban-risk, prints the notice and writes nothing", () => {
    const file = join(dir, "refuse", ".omc-config.json");
    const outcome = setupWhatsApp({ acceptBanRisk: false, file, now: fixedNow });
    expect(outcome.code).toBe(2);
    expect(outcome.message).toContain(WHATSAPP_BAN_RISK_NOTICE);
    expect(outcome.message).toContain("--accept-ban-risk");
    expect(() => readFileSync(file)).toThrow();
    expect(whatsAppBanRiskAccepted(file)).toBe(false);
  });

  it("records the acceptance with --accept-ban-risk and keeps the other keys of the config", () => {
    const file = join(dir, "accept", ".omc-config.json");
    mkdirSync(join(dir, "accept"), { recursive: true });
    writeFileSync(file, JSON.stringify({ hudEnabled: true, notifications: { enabled: true } }));
    const outcome = setupWhatsApp({ acceptBanRisk: true, file, now: fixedNow });
    expect(outcome.code).toBe(0);
    const saved = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    expect(saved).toEqual({
      hudEnabled: true,
      notifications: { enabled: true },
      notificationConsent: { whatsapp: { banRiskAcceptedAt: "2026-12-19T00:00:00.000Z" } },
    });
    expect(whatsAppBanRiskAccepted(file)).toBe(true);
  });

  it("treats a config that is not a JSON object as not accepted and does not overwrite it", () => {
    const file = join(dir, "broken", ".omc-config.json");
    mkdirSync(join(dir, "broken"), { recursive: true });
    writeFileSync(file, "[1, 2]");
    expect(whatsAppBanRiskAccepted(file)).toBe(false);
    expect(() => setupWhatsApp({ acceptBanRisk: true, file, now: fixedNow })).toThrow("is not a JSON object");
    expect(readFileSync(file, "utf-8")).toBe("[1, 2]");
  });

  it("keeps the WhatsApp adapter from connecting until the acceptance is recorded, even with OMC_WHATSAPP=1", async () => {
    const configDir = join(dir, "adapter");
    mkdirSync(configDir, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const logs: string[] = [];
    await whatsAppAdapter.startInbound?.(
      () => undefined,
      new AbortController().signal,
      (message) => logs.push(message),
    );
    expect(logs).toEqual([`ERROR: WhatsApp listener not started: ${WHATSAPP_NOT_ACCEPTED}`]);
    const sent = await whatsAppAdapter.send({ event: "session-stop", sessionId: "s", message: "x" } as never);
    expect(sent).toEqual({ platform: "whatsapp", success: false, error: WHATSAPP_NOT_ACCEPTED });
  });
});

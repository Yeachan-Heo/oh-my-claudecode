import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasExplicitNotificationConfig } from "../index.js";

let configDir = "";

describe("session-end notification decision with the secrets helper", () => {
  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "omc-session-end-helper-"));
    const helper = join(configDir, "helper.cjs");
    writeFileSync(helper, 'process.stdout.write("OMC_TELEGRAM_BOT_TOKEN=abc\\n");\n');
    writeFileSync(join(configDir, ".omc-config.json"), JSON.stringify({ secrets: { command: [process.execPath, helper] } }));
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    vi.stubEnv("OMC_SECRETS_HELPER", "1");
    vi.stubEnv("OMC_TELEGRAM_BOT_TOKEN", "");
    vi.stubEnv("OMC_TELEGRAM_NOTIFIER_BOT_TOKEN", "");
    vi.stubEnv("OMC_TELEGRAM_CHAT_ID", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(configDir, { recursive: true, force: true });
  });

  it("counts a Telegram token that only the helper supplies as an explicit notification config", () => {
    expect(hasExplicitNotificationConfig()).toBe(true);
  });
});

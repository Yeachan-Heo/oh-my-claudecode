import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let configDir: string;
let secretsCheckCommand: typeof import("../secrets.js").secretsCheckCommand;

function writeConfig(content: string): void {
  writeFileSync(join(configDir, ".omc-config.json"), content);
}

describe("omc secrets check", () => {
  let logs: string[];

  beforeEach(async () => {
    // The helper result is kept per process, so each test gets a fresh module graph.
    vi.resetModules();
    ({ secretsCheckCommand } = await import("../secrets.js"));
    configDir = mkdtempSync(join(tmpdir(), "omc-secrets-check-"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    vi.stubEnv("OMC_SECRETS_HELPER", "");
    logs = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(configDir, { recursive: true, force: true });
  });

  it("exits 1 and names the JSON path, not the value, for a plain-text telegram token", () => {
    writeConfig(JSON.stringify({ notifications: { telegram: { enabled: true, botToken: "123:ABC", chatId: "1" } } }));
    expect(secretsCheckCommand({})).toBe(1);
    const output = logs.join("\n");
    expect(output).toContain("notifications.telegram.botToken");
    expect(output).not.toContain("123:ABC");
  });

  it("exits 1 for a plain-text Feishu app secret under notifications", () => {
    writeConfig(JSON.stringify({ notifications: { feishu: { enabled: true, appId: "a", appSecret: "fs-secret", chatId: "c" } } }));
    expect(secretsCheckCommand({})).toBe(1);
    const output = logs.join("\n");
    expect(output).toContain("notifications.feishu.appSecret");
    expect(output).not.toContain("fs-secret");
  });

  it("exits 1 for a plain-text token in the legacy stopHookCallbacks block", () => {
    writeConfig(JSON.stringify({ stopHookCallbacks: { telegram: { enabled: true, botToken: "123:ABC", chatId: "1" } } }));
    expect(secretsCheckCommand({})).toBe(1);
    expect(logs.join("\n")).toContain("stopHookCallbacks.telegram.botToken");
  });

  it("exits 1 for a plain-text signing secret, a webhook url and a webhook header, and names their paths, not the values", () => {
    // The header value is split in parts so that the secret scanner does not read it as a credential in this file.
    const header = ["hdr", "value", "0123"].join("-");
    writeConfig(
      JSON.stringify({
        notifications: {
          webhook: { enabled: true, url: "https://example.invalid/hook", signingSecret: "sign-me-once", headers: { "X-Signature": header } },
        },
      }),
    );
    expect(secretsCheckCommand({})).toBe(1);
    const output = logs.join("\n");
    expect(output).toContain("notifications.webhook.signingSecret");
    expect(output).toContain("notifications.webhook.url");
    expect(output).toContain("notifications.webhook.headers.X-Signature");
    expect(output).not.toContain("sign-me-once");
    expect(output).not.toContain(header);
  });

  it("also checks notificationProfiles", () => {
    writeConfig(
      JSON.stringify({
        notificationProfiles: { work: { enabled: true, slack: { enabled: true, appToken: "xapp-1-secret" } } },
      }),
    );
    expect(secretsCheckCommand({})).toBe(1);
    const output = logs.join("\n");
    expect(output).toContain("notificationProfiles.work.slack.appToken");
    expect(output).not.toContain("xapp-1-secret");
  });

  it("prints JSON findings without values with --json", () => {
    writeConfig(JSON.stringify({ notifications: { discord: { enabled: true, webhookUrl: "https://hooks.example/x" } } }));
    expect(secretsCheckCommand({ json: true })).toBe(1);
    const parsed = JSON.parse(logs.join("\n")) as { ok: boolean; findings: { path: string }[] };
    expect(parsed.ok).toBe(false);
    expect(parsed.findings).toEqual([{ path: "notifications.discord.webhookUrl" }]);
    expect(logs.join("\n")).not.toContain("hooks.example");
  });

  it("exits 0 when no token is stored in the file", () => {
    writeConfig(JSON.stringify({ notifications: { telegram: { enabled: true, botToken: "", chatId: "1" } } }));
    expect(secretsCheckCommand({})).toBe(0);
  });

  it("exits 0 when there is no config file", () => {
    expect(secretsCheckCommand({})).toBe(0);
  });

  it("exits 2 on malformed JSON", () => {
    writeConfig("{ not json");
    expect(secretsCheckCommand({})).toBe(2);
  });

  it("with --helper exits 2 when the helper switch is off", () => {
    expect(secretsCheckCommand({ helper: true })).toBe(2);
  });

  it("with --helper exits 2 when the helper command fails", () => {
    vi.stubEnv("OMC_SECRETS_HELPER", "1");
    writeConfig(JSON.stringify({ secrets: { command: [process.execPath, "-e", "process.exit(4)"] } }));
    expect(secretsCheckCommand({ helper: true })).toBe(2);
  });
});

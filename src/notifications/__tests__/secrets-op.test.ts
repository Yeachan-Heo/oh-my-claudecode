import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const directories: string[] = [];
const TOKEN = "ops_test_service_token";

interface OpSandbox {
  bin: string;
  configDir: string;
  counter: string;
  envDump: string;
  omcHome: string;
}

/**
 * A fake `op` program on PATH: a real child process, not a stub in the feature code. It accepts only
 * `op read op://V/I/f`, appends one line to `counter`, dumps its environment to `envDump` and prints 123:ABC.
 * The service token file is written with `tokenMode`; the program sleeps `delayMs` before it prints.
 */
function opSandbox(tokenMode = 0o600, delayMs = 0): OpSandbox {
  const root = mkdtempSync(join(homedir(), "omc-secrets-op-"));
  directories.push(root);
  const bin = join(root, "bin");
  const configDir = join(root, "claude");
  const omcHome = join(root, "omc");
  const secretsDir = join(omcHome, "secrets");
  mkdirSync(bin, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(secretsDir, { recursive: true });
  const counter = join(root, "op-runs.txt");
  const envDump = join(root, "op-env.json");
  const op = join(bin, "op");
  writeFileSync(
    op,
    [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      `fs.appendFileSync(${JSON.stringify(counter)}, "run\\n");`,
      'if (process.argv[2] !== "read" || process.argv[3] !== "op://V/I/f") process.exit(2);',
      `fs.writeFileSync(${JSON.stringify(envDump)}, JSON.stringify(process.env));`,
      `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${delayMs});`,
      'process.stdout.write("123:ABC\\n");',
      "",
    ].join("\n"),
  );
  chmodSync(op, 0o755);
  const tokenFile = join(secretsDir, "op-token");
  writeFileSync(tokenFile, `${TOKEN}\n`);
  chmodSync(tokenFile, tokenMode);
  return { bin, configDir, counter, envDump, omcHome };
}

function writeConfig(sb: OpSandbox, secrets: Record<string, unknown>): void {
  writeFileSync(join(sb.configDir, ".omc-config.json"), JSON.stringify({ secrets }));
}

function enter(sb: OpSandbox): void {
  vi.stubEnv("CLAUDE_CONFIG_DIR", sb.configDir);
  vi.stubEnv("OMC_HOME", sb.omcHome);
  vi.stubEnv("PATH", `${sb.bin}${delimiter}${process.env.PATH ?? ""}`);
}

function runs(counter: string): number {
  return existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).length : 0;
}

async function loadModules() {
  vi.resetModules();
  const config = await import("../config.js");
  const helper = await import("../secrets-helper.js");
  return { ...config, ...helper };
}

describe("notification secrets from 1Password (secrets.op)", () => {
  beforeEach(() => {
    vi.stubEnv("OMC_TELEGRAM_BOT_TOKEN", "");
    vi.stubEnv("OMC_TELEGRAM_NOTIFIER_BOT_TOKEN", "");
    vi.stubEnv("OMC_TELEGRAM_CHAT_ID", "1");
    vi.stubEnv("OMC_SECRETS_HELPER", "1");
    vi.stubEnv("OMC_SECRETS_OP", "1");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("fills the telegram token from an op reference", async () => {
    const sb = opSandbox();
    writeConfig(sb, { op: { OMC_TELEGRAM_BOT_TOKEN: "op://V/I/f" } });
    enter(sb);
    const { getNotificationConfig } = await loadModules();
    expect(getNotificationConfig()?.telegram?.botToken).toBe("123:ABC");
  });

  it("runs op once within the 300 s window", async () => {
    const sb = opSandbox();
    writeConfig(sb, { op: { OMC_TELEGRAM_BOT_TOKEN: "op://V/I/f" } });
    enter(sb);
    const { getNotificationConfig } = await loadModules();
    getNotificationConfig();
    getNotificationConfig();
    expect(runs(sb.counter)).toBe(1);
  });

  it("runs op again after the 300 s window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-19T10:00:00Z"));
    const sb = opSandbox();
    writeConfig(sb, { op: { OMC_TELEGRAM_BOT_TOKEN: "op://V/I/f" } });
    enter(sb);
    const { getNotificationConfig } = await loadModules();
    getNotificationConfig();
    vi.setSystemTime(new Date("2026-12-19T10:05:01Z"));
    getNotificationConfig();
    expect(runs(sb.counter)).toBe(2);
  });

  it("keeps the whole helper call within one budget: a read that runs past it leaves the next names unread, and they are skipped", async () => {
    const sb = opSandbox(0o600, 1500);
    writeConfig(sb, {
      op: {
        OMC_TELEGRAM_BOT_TOKEN: "op://V/I/f",
        OMC_DISCORD_WEBHOOK_URL: "op://V/I/f",
        OMC_SLACK_BOT_TOKEN: "op://V/I/f",
      },
    });
    enter(sb);
    const { loadSecretsHelper } = await loadModules();
    const result = loadSecretsHelper(3000);
    expect(result.opAttempts.map((attempt) => attempt.status)).toEqual(["ok", "timeout", "skipped"]);
    expect(runs(sb.counter)).toBe(2);
  });

  it("does not keep a failed read for the 300 s window: the next call reads again after a few seconds", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-19T10:00:00Z"));
    const sb = opSandbox();
    writeConfig(sb, { op: { OMC_TELEGRAM_BOT_TOKEN: "op://V/I/missing" } });
    enter(sb);
    const { loadSecretsHelper } = await loadModules();
    expect(loadSecretsHelper().opAttempts).toEqual([{ name: "OMC_TELEGRAM_BOT_TOKEN", status: "failed" }]);
    vi.setSystemTime(new Date("2026-12-19T10:00:10Z"));
    loadSecretsHelper();
    expect(runs(sb.counter)).toBe(2);
  });

  it("checks secrets.op only while OMC_SECRETS_OP is on, so an op entry does not block the command helper", async () => {
    vi.stubEnv("OMC_SECRETS_OP", "0");
    const sb = opSandbox();
    writeConfig(sb, { command: [process.execPath, "-e", "0"], op: { PATH: "op://V/I/f" } });
    enter(sb);
    const { loadSecretsHelper } = await loadModules();
    expect(loadSecretsHelper().status).not.toBe("config-error");
    expect(runs(sb.counter)).toBe(0);
  });

  it("gives op only the service token, the two desktop switches, PATH and HOME", async () => {
    const sb = opSandbox();
    writeConfig(sb, { op: { OMC_TELEGRAM_BOT_TOKEN: "op://V/I/f" } });
    enter(sb);
    const { getNotificationConfig } = await loadModules();
    getNotificationConfig();
    const env = JSON.parse(readFileSync(sb.envDump, "utf8")) as Record<string, string>;
    expect(Object.keys(env).sort()).toEqual(
      ["HOME", "OP_BIOMETRIC_UNLOCK_ENABLED", "OP_LOAD_DESKTOP_APP_SETTINGS", "OP_SERVICE_ACCOUNT_TOKEN", "PATH"].sort(),
    );
    expect(env.OP_LOAD_DESKTOP_APP_SETTINGS).toBe("false");
    expect(env.OP_BIOMETRIC_UNLOCK_ENABLED).toBe("false");
    expect(env.OP_SERVICE_ACCOUNT_TOKEN).toBe(TOKEN);
  });

  it("refuses a token file wider than 0600 without running op", async () => {
    const sb = opSandbox(0o644);
    writeConfig(sb, { op: { OMC_TELEGRAM_BOT_TOKEN: "op://V/I/f" } });
    enter(sb);
    const { getNotificationConfig, loadSecretsHelper } = await loadModules();
    expect(getNotificationConfig()?.telegram?.botToken).toBeUndefined();
    expect(loadSecretsHelper().status).toBe("token-unsafe");
    expect(runs(sb.counter)).toBe(0);
  });

  it("does not run secrets.command again when the 300 s op window expires, and keeps its values", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-19T10:00:00Z"));
    const sb = opSandbox();
    const commandCounter = join(sb.configDir, "command-runs.txt");
    writeConfig(sb, {
      command: [
        process.execPath,
        "-e",
        `require("node:fs").appendFileSync(${JSON.stringify(commandCounter)}, "run\\n"); process.stdout.write("OMC_FACTORY_HMAC_SECRET=hmac\\n");`,
      ],
      op: { OMC_TELEGRAM_BOT_TOKEN: "op://V/I/f" },
    });
    enter(sb);
    const { loadSecretsHelper } = await loadModules();
    expect(loadSecretsHelper().values).toMatchObject({ OMC_FACTORY_HMAC_SECRET: "hmac", OMC_TELEGRAM_BOT_TOKEN: "123:ABC" });
    vi.setSystemTime(new Date("2026-12-19T10:05:01Z"));
    expect(loadSecretsHelper().values).toMatchObject({ OMC_FACTORY_HMAC_SECRET: "hmac", OMC_TELEGRAM_BOT_TOKEN: "123:ABC" });
    expect(runs(commandCounter)).toBe(1);
    expect(runs(sb.counter)).toBe(2);
  });

  it("reads first, in the next run, a name the last run did not reach, so a slow name does not keep the others out", async () => {
    const sb = opSandbox(0o600, 1500);
    writeConfig(sb, {
      op: {
        OMC_TELEGRAM_BOT_TOKEN: "op://V/I/f",
        OMC_DISCORD_WEBHOOK_URL: "op://V/I/f",
        OMC_SLACK_BOT_TOKEN: "op://V/I/f",
      },
    });
    enter(sb);
    const { loadSecretsHelper } = await loadModules();
    expect(loadSecretsHelper(1000).opAttempts.map((attempt) => attempt.status)).toEqual(["timeout", "skipped", "skipped"]);
    // Six seconds later the first name's failure has expired and is the least recently tried. Names with no entry go
    // first, so this run reads the second name and skips the first. Without that order the first name would time out.
    const realNow = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 6_000);
    expect(loadSecretsHelper(1000).opAttempts.map((attempt) => attempt.status)).toEqual(["skipped", "timeout", "skipped"]);
    clock.mockRestore();
    expect(runs(sb.counter)).toBe(2);
  });

  it("keeps an env value unless overrideExisting is true", async () => {
    vi.stubEnv("OMC_TELEGRAM_BOT_TOKEN", "env-token");
    const sb = opSandbox();
    writeConfig(sb, { op: { OMC_TELEGRAM_BOT_TOKEN: "op://V/I/f" } });
    enter(sb);
    expect((await loadModules()).getNotificationConfig()?.telegram?.botToken).toBe("env-token");
    writeConfig(sb, { op: { OMC_TELEGRAM_BOT_TOKEN: "op://V/I/f" }, overrideExisting: true });
    expect((await loadModules()).getNotificationConfig()?.telegram?.botToken).toBe("123:ABC");
  });

  it("reports the status of each op name and leaves a failed name empty", async () => {
    const sb = opSandbox();
    writeConfig(sb, { op: { OMC_TELEGRAM_BOT_TOKEN: "op://V/I/missing" } });
    enter(sb);
    const { getNotificationConfig, loadSecretsHelper } = await loadModules();
    expect(getNotificationConfig()?.telegram?.botToken).toBeUndefined();
    expect(loadSecretsHelper().opAttempts).toEqual([{ name: "OMC_TELEGRAM_BOT_TOKEN", status: "failed" }]);
  });

  it("rejects a name outside the helper list and a reference that is not op://", async () => {
    const sb = opSandbox();
    enter(sb);
    const { loadSecretsHelper } = await loadModules();
    writeConfig(sb, { op: { PATH: "op://V/I/f" } });
    expect(loadSecretsHelper().status).toBe("config-error");
    vi.resetModules();
    writeConfig(sb, { op: { OMC_TELEGRAM_BOT_TOKEN: "https://example.com/x" } });
    expect((await import("../secrets-helper.js")).loadSecretsHelper().status).toBe("config-error");
    expect(runs(sb.counter)).toBe(0);
  });

  it("does not run op while both switches are off", async () => {
    vi.stubEnv("OMC_SECRETS_HELPER", "");
    vi.stubEnv("OMC_SECRETS_OP", "");
    const sb = opSandbox();
    writeConfig(sb, { op: { OMC_TELEGRAM_BOT_TOKEN: "op://V/I/f" } });
    enter(sb);
    const { getNotificationConfig } = await loadModules();
    expect(getNotificationConfig()?.telegram?.botToken).toBeUndefined();
    expect(runs(sb.counter)).toBe(0);
  });
});

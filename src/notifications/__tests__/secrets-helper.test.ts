import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directories: string[] = [];

interface Sandbox {
  configDir: string;
  counter: string;
}

/**
 * Writes a user config file whose `secrets` key runs a fake helper (a real child process, not a stub in the
 * feature code). The fake appends one line to `counter` on every run.
 */
function sandbox(script: string, secrets?: Record<string, unknown>, extra: Record<string, unknown> = {}): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "omc-secrets-helper-"));
  directories.push(root);
  const configDir = join(root, "claude");
  mkdirSync(configDir, { recursive: true });
  const counter = join(root, "runs.txt");
  const helper = join(root, "fake-helper.cjs");
  writeFileSync(
    helper,
    `require("node:fs").appendFileSync(${JSON.stringify(counter)}, "run\\n");\n${script}\n`,
  );
  const config = {
    ...extra,
    ...(secrets === undefined ? {} : { secrets: { command: [process.execPath, helper], ...secrets } }),
  };
  writeFileSync(join(configDir, ".omc-config.json"), JSON.stringify(config));
  return { configDir, counter };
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

const PRINT_TELEGRAM =
  'process.stdout.write("OMC_TELEGRAM_BOT_TOKEN=abc\\nOMC_TELEGRAM_CHAT_ID=1\\nPATH=/evil\\n");';

describe("notification secrets helper", () => {
  beforeEach(() => {
    vi.stubEnv("OMC_TELEGRAM_BOT_TOKEN", "");
    vi.stubEnv("OMC_TELEGRAM_NOTIFIER_BOT_TOKEN", "");
    vi.stubEnv("OMC_TELEGRAM_CHAT_ID", "1");
    vi.stubEnv("OMC_SECRETS_HELPER", "1");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("gives the voice tool the configured timeout, and runs again with a larger budget than the hook timeout", async () => {
    const { configDir, counter } = sandbox(
      'setTimeout(() => process.stdout.write("OMC_TWILIO_AUTH_TOKEN=slow\\n"), 1500);',
      { helperTimeoutSeconds: 5 },
    );
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    vi.stubEnv("OMC_TWILIO_AUTH_TOKEN", "");
    const { secretsEnvironment } = await loadModules();
    // The hook budget of 1 s ends the first run. The timeout is remembered for that budget: the value stays unset.
    expect(secretsEnvironment().OMC_TWILIO_AUTH_TOKEN).toBe("");
    // The voice tool runs with the configured 5 s and gets the value of the helper.
    expect(secretsEnvironment(Number.POSITIVE_INFINITY).OMC_TWILIO_AUTH_TOKEN).toBe("slow");
    expect(runs(counter)).toBe(2);
  });

  it("fills a missing telegram token from the helper and leaves PATH alone", async () => {
    const { configDir } = sandbox(PRINT_TELEGRAM, {});
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const pathBefore = process.env.PATH;
    const { getNotificationConfig } = await loadModules();
    const config = getNotificationConfig();
    expect(config?.telegram?.botToken).toBe("abc");
    expect(process.env.PATH).toBe(pathBefore);
  });

  it("keeps an existing env value unless overrideExisting is true", async () => {
    vi.stubEnv("OMC_TELEGRAM_BOT_TOKEN", "env");
    const kept = sandbox(PRINT_TELEGRAM, {});
    vi.stubEnv("CLAUDE_CONFIG_DIR", kept.configDir);
    expect((await loadModules()).getNotificationConfig()?.telegram?.botToken).toBe("env");

    const overridden = sandbox(PRINT_TELEGRAM, { overrideExisting: true });
    vi.stubEnv("CLAUDE_CONFIG_DIR", overridden.configDir);
    expect((await loadModules()).getNotificationConfig()?.telegram?.botToken).toBe("abc");
  });

  it("stops a helper that passes the 1000 ms budget, without a telegram block and without its stderr", async () => {
    const { configDir } = sandbox(
      'process.stderr.write("STDERR-MARK");\nsetTimeout(() => {}, 5000);',
      {},
    );
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const modules = await loadModules();
    const started = Date.now();
    const config = modules.getNotificationConfig();
    const elapsed = Date.now() - started;
    expect(config?.telegram).toBeUndefined();
    expect(modules.loadSecretsHelper().status).toBe("timeout");
    expect(elapsed).toBeLessThan(1200);
    expect(warn).toHaveBeenCalled();
    for (const call of warn.mock.calls) expect(String(call.join(" "))).not.toContain("STDERR-MARK");
  });

  it("runs the helper once per process across two calls", async () => {
    const { configDir, counter } = sandbox(PRINT_TELEGRAM, {});
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const { getNotificationConfig } = await loadModules();
    getNotificationConfig();
    getNotificationConfig();
    expect(runs(counter)).toBe(1);
  });

  it("gives a tool call the configured limit, so a helper slower than the hook budget still answers", async () => {
    const { configDir } = sandbox(
      'setTimeout(() => process.stdout.write("OMC_GITHUB_BOT_TOKEN=late\\n"), 1500);',
      { helperTimeoutSeconds: 3 },
    );
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const { loadSecretsHelper, NO_HOOK_BUDGET_MS } = await loadModules();
    const result = loadSecretsHelper(NO_HOOK_BUDGET_MS);
    expect(result.status).toBe("ok");
    expect(result.values.OMC_GITHUB_BOT_TOKEN).toBe("late");
  });

  it("does not keep a failed helper run for the whole process: it runs again after 5 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-19T10:00:00Z"));
    const { configDir, counter } = sandbox("process.exit(1);", {});
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const { loadSecretsHelper } = await loadModules();
    expect(loadSecretsHelper().status).toBe("failed");
    vi.setSystemTime(new Date("2026-12-19T10:00:04Z"));
    expect(loadSecretsHelper().status).toBe("failed");
    expect(runs(counter)).toBe(1);
    vi.setSystemTime(new Date("2026-12-19T10:00:06Z"));
    loadSecretsHelper();
    expect(runs(counter)).toBe(2);
  });

  it("does not run the helper without the switch", async () => {
    vi.stubEnv("OMC_SECRETS_HELPER", "");
    const { configDir, counter } = sandbox(PRINT_TELEGRAM, {});
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const { getNotificationConfig } = await loadModules();
    getNotificationConfig();
    expect(runs(counter)).toBe(0);
  });

  it("reports a string command as config-error and does not run it", async () => {
    const root = mkdtempSync(join(tmpdir(), "omc-secrets-helper-"));
    directories.push(root);
    writeFileSync(join(root, ".omc-config.json"), JSON.stringify({ secrets: { command: "printenv" } }));
    vi.stubEnv("CLAUDE_CONFIG_DIR", root);
    const { loadSecretsHelper } = await loadModules();
    expect(loadSecretsHelper().status).toBe("config-error");
  });

  it("runs a helper that timed out at the default budget once, not once per call", async () => {
    const { configDir, counter } = sandbox(
      'setTimeout(() => process.stdout.write("OMC_TWILIO_AUTH_TOKEN=late\\n"), 1500);',
      { helperTimeoutSeconds: 5 },
    );
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    vi.stubEnv("OMC_TWILIO_AUTH_TOKEN", "");
    const { secretsEnvironment } = await loadModules();
    expect(secretsEnvironment().OMC_TWILIO_AUTH_TOKEN).toBe("");
    expect(secretsEnvironment().OMC_TWILIO_AUTH_TOKEN).toBe("");
    expect(runs(counter)).toBe(1);
  });

  it("passes the factory HMAC secret from the helper through secretsEnvironment()", async () => {
    const { configDir } = sandbox(
      'process.stdout.write("OMC_FACTORY_HMAC_SECRET=hmac-value\\nOMC_UNLISTED=x\\n");',
      {},
    );
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const { secretsEnvironment } = await loadModules();
    const env = secretsEnvironment();
    expect(env.OMC_FACTORY_HMAC_SECRET).toBe("hmac-value");
    expect(env.OMC_UNLISTED).toBeUndefined();
  });

  it("passes the Feishu app secret from the helper through secretsEnvironment()", async () => {
    const { configDir } = sandbox('process.stdout.write("OMC_FEISHU_APP_SECRET=fs-secret\\n");', {});
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    vi.stubEnv("OMC_FEISHU_APP_SECRET", "");
    const { secretsEnvironment } = await loadModules();
    expect(secretsEnvironment().OMC_FEISHU_APP_SECRET).toBe("fs-secret");
  });

  it("keeps a telegram token set under the alias name, and does not let the helper's main name win over it", async () => {
    const { configDir } = sandbox('process.stdout.write("OMC_TELEGRAM_BOT_TOKEN=helpertok\\n");', {});
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    vi.stubEnv("OMC_TELEGRAM_NOTIFIER_BOT_TOKEN", "envtok");
    const { buildConfigFromEnv, secretsEnvironment } = await loadModules();
    expect(buildConfigFromEnv(secretsEnvironment())?.telegram?.botToken).toBe("envtok");
  });

  it("reads the Feishu credentials from the env it is given, not from process.env", async () => {
    const { buildConfigFromEnv } = await loadModules();
    const config = buildConfigFromEnv({
      OMC_FEISHU: "1",
      OMC_FEISHU_APP_ID: "app",
      OMC_FEISHU_APP_SECRET: "sec",
      OMC_FEISHU_CHAT_ID: "chat",
    } as NodeJS.ProcessEnv);
    expect(config?.feishu?.appId).toBe("app");
  });

  it("fills the token of a telegram block that the file has without one, and keeps the chat id of the file", async () => {
    const { configDir } = sandbox(
      'process.stdout.write("OMC_TELEGRAM_BOT_TOKEN=helpertok\\n");',
      {},
      { notifications: { enabled: true, telegram: { enabled: true, chatId: "42" } } },
    );
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    vi.stubEnv("OMC_TELEGRAM_CHAT_ID", "");
    const { getNotificationConfig } = await loadModules();
    const telegram = getNotificationConfig()?.telegram;
    expect(telegram?.botToken).toBe("helpertok");
    expect(telegram?.chatId).toBe("42");
  });

  it("lets a long-lived caller wait for a helper past 1 s when it asks for no budget", async () => {
    const { configDir } = sandbox(
      'setTimeout(() => process.stdout.write("OMC_FACTORY_HMAC_SECRET=late-value\\n"), 1500);',
      {},
    );
    vi.stubEnv("CLAUDE_CONFIG_DIR", configDir);
    const { loadSecretsHelper, secretsEnvironment } = await loadModules();
    expect(loadSecretsHelper(Number.POSITIVE_INFINITY).status).toBe("ok");
    expect(secretsEnvironment().OMC_FACTORY_HMAC_SECRET).toBe("late-value");
  });

  it("does not run the helper when the notification config is invalid, because no value is read from it", async () => {
    const box = sandbox(PRINT_TELEGRAM, {});
    const written = JSON.parse(readFileSync(join(box.configDir, ".omc-config.json"), "utf8"));
    written.notifications = { enabled: "yes" };
    writeFileSync(join(box.configDir, ".omc-config.json"), JSON.stringify(written));
    vi.stubEnv("CLAUDE_CONFIG_DIR", box.configDir);
    const { getNotificationConfig } = await loadModules();
    expect(getNotificationConfig()).toBeNull();
    expect(runs(box.counter)).toBe(0);
  });
});

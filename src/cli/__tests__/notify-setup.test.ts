import type { Command } from "commander";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setupInstructions } from "../../notifications/platform-setup.js";
import { allowFilePath, senderAllowed } from "../../notifications/platforms/inbound.js";
import { formatSender } from "../../notifications/platforms/pairing.js";
import { notifyCommand } from "../commands/notify.js";

vi.mock("../../notifications/whatsapp-consent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../notifications/whatsapp-consent.js")>()),
  setupWhatsApp: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("setupInstructions (T4)", () => {
  it("names the Teams messaging endpoint, the switch and every OMC_TEAMS variable", () => {
    const text = setupInstructions("teams") ?? "";
    expect(text).toContain("/api/messages");
    expect(text).toContain("OMC_TEAMS=1");
    expect(text).toContain("OMC_TEAMS_APP_ID");
    expect(text).toContain("OMC_TEAMS_APP_PASSWORD");
    expect(text).toContain("OMC_TEAMS_TENANT_ID");
    expect(text).toContain("OMC_TEAMS_REQUIRE_MENTION");
  });

  it("tells the owner the sender format, the reply daemon condition and the probe command", () => {
    const text = setupInstructions("teams") ?? "";
    expect(text).toContain("<tenant id>:<AAD object id>");
    expect(text).toContain("notifications.reply.enabled");
    expect(text).toContain("node scripts/notify-probe.mjs teams");
  });

  it("admits the sender format from the instructions and refuses the bare object id", () => {
    const file = "/nonexistent/allow.json";
    expect(senderAllowed("teams", "tenant-1:aad-1", { OMC_TEAMS_ALLOWED_USERS: "tenant-1:aad-1" }, file)).toBe(true);
    expect(senderAllowed("teams", "tenant-1:aad-1", { OMC_TEAMS_ALLOWED_USERS: "aad-1" }, file)).toBe(false);
  });

  it("names the WhatsApp Cloud webhook path and the variables it needs", () => {
    const text = setupInstructions("whatsapp-cloud") ?? "";
    expect(text).toContain("/whatsapp/webhook");
    expect(text).toContain("OMC_WHATSAPP_CLOUD=1");
    expect(text).toContain("OMC_WHATSAPP_CLOUD_APP_SECRET");
    expect(text).toContain("OMC_WHATSAPP_CLOUD_VERIFY_TOKEN");
    expect(text).toContain("OMC_WHATSAPP_CLOUD_ACCESS_TOKEN");
  });

  it("has no setup text for a platform without one", () => {
    expect(setupInstructions("ntfy")).toBeNull();
  });
});

describe("omc notify setup", () => {
  it("prints the setup text for a known platform", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
      lines.push(String(line));
    });
    await notifyCommand().parseAsync(["setup", "teams"], { from: "user" });
    expect(lines.join("\n")).toContain("/api/messages");
    expect(process.exitCode).toBeUndefined();
  });

  it("exits 2 and prints nothing to stdout for an unknown platform", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line?: unknown) => {
      errors.push(String(line));
    });
    await notifyCommand().parseAsync(["setup", "no-such-platform"], { from: "user" });
    expect(process.exitCode).toBe(2);
    expect(logged).not.toHaveBeenCalled();
    expect(errors.join("\n")).toContain("no-such-platform");
  });
});

describe("omc setup [platform]", () => {
  let program: Command;

  beforeAll(async () => {
    process.env.OMC_CLI_SKIP_PARSE = "1";
    program = (await import("../index.js")).buildProgram();
  });

  afterAll(() => {
    delete process.env.OMC_CLI_SKIP_PARSE;
  });

  it("refuses the WhatsApp setup without the consent flag with exit 2", async () => {
    const { setupWhatsApp } = await import("../../notifications/whatsapp-consent.js");
    vi.mocked(setupWhatsApp).mockReturnValueOnce({ code: 2, message: "consent needed" } as never);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);
    await expect(program.parseAsync(["setup", "whatsapp"], { from: "user" })).rejects.toThrow("exit:2");
    expect(setupWhatsApp).toHaveBeenLastCalledWith({ acceptBanRisk: false });
  });

  it("passes --accept-ban-risk on to the WhatsApp setup and prints its outcome", async () => {
    const { setupWhatsApp } = await import("../../notifications/whatsapp-consent.js");
    vi.mocked(setupWhatsApp).mockReturnValueOnce({ code: 0, message: "WhatsApp consent recorded" } as never);
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
      logged.push(String(line));
    });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await program.parseAsync(["setup", "whatsapp", "--accept-ban-risk"], { from: "user" });
    expect(setupWhatsApp).toHaveBeenLastCalledWith({ acceptBanRisk: true });
    expect(exit).not.toHaveBeenCalled();
    expect(logged.join("\n")).toContain("WhatsApp consent recorded");
  });

  it("exits 2 for an unknown setup target", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);
    await expect(program.parseAsync(["setup", "no-such-target"], { from: "user" })).rejects.toThrow("exit:2");
  });
});

describe("omc notify pair list and revoke output", () => {
  const CLEARED_ENV = [
    "OMC_HOME",
    "CLAUDE_CONFIG_DIR",
    "OMC_REPLY_ROUTES",
    "OMC_REPLY_TELEGRAM_USER_IDS",
    "OMC_FEISHU",
    "OMC_NOTIFY_PROFILE",
    "OMC_TELEGRAM_CHAT_ID",
    "OMC_SECRETS_HELPER",
  ];
  let savedEnv: NodeJS.ProcessEnv = process.env;
  let home = "";
  let configDir = "";
  let logged: string[] = [];
  let errors: string[] = [];

  function writeAllow(platform: string, body: unknown): void {
    mkdirSync(dirname(allowFilePath(platform)), { recursive: true });
    writeFileSync(allowFilePath(platform), JSON.stringify(body));
  }

  function writeConfig(config: unknown): void {
    writeFileSync(join(configDir, ".omc-config.json"), JSON.stringify(config));
  }

  async function run(...args: string[]): Promise<void> {
    await notifyCommand().parseAsync(["pair", ...args], { from: "user" });
  }

  beforeEach(() => {
    savedEnv = process.env;
    process.env = { ...savedEnv };
    for (const key of CLEARED_ENV) delete process.env[key];
    home = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-notify-setup-")));
    configDir = join(home, "claude-config");
    mkdirSync(configDir);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_HOME = home;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    logged = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((line?: unknown) => {
      logged.push(String(line));
    });
    vi.spyOn(console, "error").mockImplementation((line?: unknown) => {
      errors.push(String(line));
    });
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.env = savedEnv;
    rmSync(home, { recursive: true, force: true });
  });

  it("lists a sender that needs quotes in single quotes, and revoke takes the same text back", async () => {
    const sender = "ana mar\u00eda";
    writeAllow("teams", { senders: [sender, "bob"] });

    await run("list");
    const shown = formatSender(sender);
    expect(logged).toContainEqual(`teams  '${shown}'  granted unknown  last used never recorded  paired`);

    logged = [];
    await run("revoke", "teams", shown);
    expect(logged).toContain(`Revoked teams sender ${shown}.`);
    expect(senderAllowed("teams", sender, {}, allowFilePath("teams"))).toBe(false);
    expect(senderAllowed("teams", "bob", {}, allowFilePath("teams"))).toBe(true);
  });

  it("reminds after a revoke that environment entries are read from this shell", async () => {
    writeAllow("teams", { senders: ["bob"] });

    await run("revoke", "teams", "bob");
    expect(logged).toContain("Environment entries are read from this shell; a running reply listener keeps the values it started with.");
    expect(process.exitCode).toBeUndefined();
  });

  it("names the chat id field of the private Telegram chat, which revoke cannot remove", async () => {
    writeConfig({ notifications: { enabled: true, telegram: { enabled: true, botToken: "123456:ABC", chatId: "42" } } });

    await run("revoke", "telegram", "42");
    expect(logged).toContain(
      "Still allowed: this is the private Telegram chat id from the notifications config (telegram chatId) or OMC_TELEGRAM_CHAT_ID. Clear that chat id to remove it.",
    );
    expect(process.exitCode).toBe(1);
  });

  it("gives the read error code for an allow file that cannot be read, and exits 1", async () => {
    mkdirSync(allowFilePath("teams"), { recursive: true });

    await run("list");
    expect(errors.some((line) => line.startsWith(`${allowFilePath("teams")} cannot be read (`))).toBe(true);
    expect(process.exitCode).toBe(1);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { notifyCommand } from "../commands/notify.js";
import { allowFilePath, senderAllowed } from "../../notifications/platforms/inbound.js";
import { formatSender } from "../../notifications/platforms/pairing.js";

const ORIGINAL_ENV = process.env;
/** A sender id of 73 characters, longer than the 64 the pairing list used to cut to. */
const TEAMS_SENDER = "11111111-2222-3333-4444-555555555555:66666666-7777-8888-9999-000000000000";
const ROUTE = { platform: "telegram", chat: "-100", target: { pane: "%7" }, allowFrom: ["42"], activation: "always" };
const CLEARED_ENV = [
  "OMC_HOME",
  "CLAUDE_CONFIG_DIR",
  "OMC_CLAUDE_CONFIG_DIR",
  "OMC_REPLY_ROUTES",
  "OMC_REPLY_TELEGRAM_USER_IDS",
  "OMC_REPLY_DISCORD_USER_IDS",
  "OMC_REPLY_SLACK_USER_IDS",
  "OMC_FEISHU_AUTHORIZED_OPEN_IDS",
  "OMC_TELEGRAM",
  "OMC_TELEGRAM_BOT_TOKEN",
  "OMC_TELEGRAM_CHAT_ID",
  "OMC_NOTIFY_PROFILE",
];

let home = "";
let configDir = "";
let logged: string[] = [];
let errors: string[] = [];

function writeAllow(platform: string, body: unknown): void {
  mkdirSync(dirname(allowFilePath(platform)), { recursive: true });
  writeFileSync(allowFilePath(platform), typeof body === "string" ? body : JSON.stringify(body));
}

function writeConfig(config: unknown): void {
  writeFileSync(join(configDir, ".omc-config.json"), JSON.stringify(config));
}

function run(...args: string[]): Promise<void> {
  return notifyCommand().parseAsync(["pair", ...args], { from: "user" });
}

beforeEach(() => {
  process.env = { ...ORIGINAL_ENV };
  for (const key of CLEARED_ENV) delete process.env[key];
  home = mkdtempSync(join(tmpdir(), "omc-notify-pair-"));
  configDir = join(home, "claude-config");
  mkdirSync(configDir);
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
  process.env = ORIGINAL_ENV;
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe("omc notify pair list and revoke", () => {
  it("lists a 73-character Teams sender and revokes it with the text the list wrote", async () => {
    writeAllow("teams", { senders: [TEAMS_SENDER] });

    await run("list");
    const shown = formatSender(TEAMS_SENDER);
    expect(logged).toContainEqual(`teams  ${shown}  granted unknown  last used never recorded  paired`);

    logged = [];
    await run("revoke", "teams", shown);
    expect(process.exitCode).toBeUndefined();
    expect(logged).toEqual([`Revoked teams sender ${shown}.`]);
    expect(senderAllowed("teams", TEAMS_SENDER, {}, allowFilePath("teams"))).toBe(false);
  });

  it("revokes a sender with a space and a non-ASCII letter, and keeps the other senders", async () => {
    const sender = "ana maría";
    writeAllow("teams", { senders: [sender, "bob"] });

    await run("list");
    const shown = formatSender(sender);
    expect(logged.some((line) => line.includes(shown))).toBe(true);

    await run("revoke", "teams", shown);
    expect(process.exitCode).toBeUndefined();
    expect(senderAllowed("teams", sender, {}, allowFilePath("teams"))).toBe(false);
    expect(senderAllowed("teams", "bob", {}, allowFilePath("teams"))).toBe(true);
  });

  it("lists a sender that only a chat route allows, with the route as its source", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    writeConfig({ notifications: { enabled: true, reply: { routes: [ROUTE] } } });

    await run("list");
    expect(logged.filter((line) => line.includes("granted"))).toEqual([
      "telegram  42  granted unknown  last used never recorded  route telegram -100",
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it("removes a sender from the file, names the route that still allows it, and exits 1", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    writeConfig({ notifications: { enabled: true, reply: { routes: [ROUTE] } } });
    writeAllow("telegram", { senders: ["42", "7"] });

    await run("revoke", "telegram", "42");
    expect(logged).toContain("Revoked telegram sender 42.");
    expect(logged).toContain("Still allowed: 42 is listed in route telegram -100. Remove it there and restart the reply listener.");
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(readFileSync(allowFilePath("telegram"), "utf-8")).senders).toEqual(["7"]);
  });

  it("names the environment variable that still allows a sender, and exits 1", async () => {
    process.env.OMC_REPLY_TELEGRAM_USER_IDS = "123456789";
    writeAllow("telegram", { senders: ["123456789"] });

    await run("revoke", "telegram", "123456789");
    expect(logged).toContain("Revoked telegram sender 123456789.");
    expect(logged).toContain(
      "Still allowed: 123456789 is listed in environment: OMC_REPLY_TELEGRAM_USER_IDS. Remove it there and restart the reply listener.",
    );
    expect(process.exitCode).toBe(1);
  });

  it("lists a Feishu open id, an X author and the private Telegram chat, one row each", async () => {
    writeConfig({
      notifications: {
        enabled: true,
        telegram: { enabled: true, botToken: "123456:ABC", chatId: "42" },
        feishu: { enabled: true, authorizedOpenIds: ["ou_owner"] },
        reply: { x: { enabled: true, botUserId: "777", accessToken: "token", allowFrom: ["111"] } },
      },
    });

    await run("list");
    expect(logged.filter((line) => line.includes("granted"))).toEqual([
      "feishu  ou_owner  granted unknown  last used never recorded  feishu config",
      "x  111  granted unknown  last used never recorded  reply config x",
      "telegram  42  granted unknown  last used never recorded  private chat",
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it("says that the private Telegram chat cannot be removed by revoke, and exits 1", async () => {
    writeConfig({ notifications: { enabled: true, telegram: { enabled: true, botToken: "123456:ABC", chatId: "42" } } });

    await run("revoke", "telegram", "42");
    expect(logged).toEqual([
      "Still allowed: this is the configured private Telegram chat. Change the chat id to remove it.",
    ]);
    expect(process.exitCode).toBe(1);
  });

  it("lists the other senders when a route does not parse, and exits 1", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    writeConfig({
      notifications: {
        enabled: true,
        telegram: { enabled: true, botToken: "123456:ABC", chatId: "42" },
        reply: { routes: [{ platform: "telegram", chat: "-100", target: { pane: "%7" } }] },
      },
    });

    await run("list");
    expect(errors.some((line) => line.includes("notifications.reply.routes does not parse"))).toBe(true);
    expect(logged).toContain("telegram  42  granted unknown  last used never recorded  private chat");
    expect(process.exitCode).toBe(1);
  });

  it("refuses to revoke while the pairing file does not parse, and changes nothing", async () => {
    writeAllow("teams", "{ not json");

    await run("list");
    expect(errors).toContain(`${allowFilePath("teams")} does not parse`);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await run("revoke", "teams", "bob");
    expect(readFileSync(allowFilePath("teams"), "utf-8")).toBe("{ not json");
    expect(process.exitCode).toBe(1);
  });

  it("says that no access exists for an unknown sender, and exits 1", async () => {
    await run("revoke", "teams", "nobody");
    expect(errors).toContain("No access found for teams sender nobody.");
    expect(process.exitCode).toBe(1);
  });

  it("says that no chat sender has access when nothing is listed", async () => {
    await run("list");
    expect(logged).toEqual(["No chat senders have access."]);
    expect(process.exitCode).toBeUndefined();
  });
});

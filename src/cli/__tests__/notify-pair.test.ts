import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { notifyCommand } from "../commands/notify.js";
import { allowFilePath, senderAllowed } from "../../notifications/platforms/inbound.js";
import * as fileLock from "../../lib/file-lock.js";
import { formatSender, issuePairingCode, pairingPaths } from "../../notifications/platforms/pairing.js";

const ORIGINAL_ENV = process.env;
/** A sender id of 73 characters, longer than the 64 the pairing list used to cut to. */
const TEAMS_SENDER = "11111111-2222-3333-4444-555555555555:66666666-7777-8888-9999-000000000000";
const ROUTE = { platform: "telegram", chat: "-100", target: { pane: "%7" }, allowFrom: ["42"], activation: "always" };
const ENVIRONMENT_NOTE = "Environment entries are read from this shell; a running reply listener keeps the values it started with.";
const CLEARED_ENV = [
  "OMC_HOME",
  "CLAUDE_CONFIG_DIR",
  "OMC_CLAUDE_CONFIG_DIR",
  "OMC_REPLY_ROUTES",
  "OMC_REPLY_TELEGRAM_USER_IDS",
  "OMC_REPLY_DISCORD_USER_IDS",
  "OMC_REPLY_SLACK_USER_IDS",
  "OMC_FEISHU",
  "OMC_FEISHU_AUTHORIZED_OPEN_IDS",
  "OMC_SECRETS_HELPER",
  "OMC_SECRETS_OP",
  "OMC_TELEGRAM",
  "OMC_TELEGRAM_BOT_TOKEN",
  "OMC_TELEGRAM_CHAT_ID",
  "OMC_TELEGRAM_NOTIFIER_BOT_TOKEN",
  "OMC_TELEGRAM_NOTIFIER_CHAT_ID",
  "OMC_TELEGRAM_NOTIFIER_UID",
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

async function run(...args: string[]): Promise<void> {
  await notifyCommand().parseAsync(["pair", ...args], { from: "user" });
}

beforeEach(() => {
  process.env = { ...ORIGINAL_ENV };
  for (const key of CLEARED_ENV) delete process.env[key];
  for (const key of Object.keys(process.env)) if (key.endsWith("_ALLOWED_USERS")) delete process.env[key];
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
    expect(logged).toEqual([`Revoked teams sender ${shown}.`, ENVIRONMENT_NOTE]);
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

  // Routes are listed without OMC_REPLY_ROUTES=1 in this shell; the row and the revoke line say the route works only with it.
  it("lists a route sender without OMC_REPLY_ROUTES=1 here, says the route works only with it, and revoke names it", async () => {
    writeConfig({ notifications: { enabled: true, reply: { routes: [ROUTE] } } });

    await run("list");
    const note = " (active only when the reply listener starts with OMC_REPLY_ROUTES=1)";
    expect(logged.filter((line) => line.includes("granted"))).toEqual([
      `telegram  42  granted unknown  last used not recorded on this platform  route telegram -100${note}`,
    ]);
    expect(process.exitCode).toBeUndefined();

    logged = [];
    await run("revoke", "telegram", "42");
    expect(logged).toEqual([`Still allowed: 42 is listed in route telegram -100${note}. Remove it there and restart the reply listener.`, ENVIRONMENT_NOTE]);
    expect(process.exitCode).toBe(1);
  });

  it("lists a sender that only a chat route allows, with the route as its source", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    writeConfig({ notifications: { enabled: true, reply: { routes: [ROUTE] } } });

    await run("list");
    expect(logged.filter((line) => line.includes("granted"))).toEqual([
      "telegram  42  granted unknown  last used not recorded on this platform  route telegram -100",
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

  // The Feishu ids of the active notification profile are listed, read the way the listener reads them.
  it("lists a Feishu open id that only the active notification profile holds, with the profile as its source", async () => {
    process.env.OMC_FEISHU = "1";
    process.env.OMC_NOTIFY_PROFILE = "work";
    writeConfig({
      notifications: { enabled: true },
      notificationProfiles: {
        work: {
          enabled: true,
          feishu: { enabled: true, appId: "cli_x", appSecret: "secret", chatId: "oc_x", authorizedOpenIds: ["ou_profile"] },
        },
      },
    });

    await run("list");
    expect(logged.filter((line) => line.includes("granted"))).toEqual([
      "feishu  ou_profile  granted unknown  last used not recorded on this platform  feishu config (profile work)",
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  // The Feishu ids of an event entry are listed when the top-level Feishu block is absent.
  it("lists a Feishu open id that only an event entry holds, with the events as its source", async () => {
    process.env.OMC_FEISHU = "1";
    writeConfig({
      notifications: {
        enabled: true,
        events: {
          "session-start": {
            enabled: true,
            feishu: { enabled: true, appId: "cli_x", appSecret: "secret", chatId: "oc_x", authorizedOpenIds: ["ou_event"] },
          },
        },
      },
    });

    await run("list");
    expect(logged.filter((line) => line.includes("granted"))).toEqual([
      "feishu  ou_event  granted unknown  last used not recorded on this platform  feishu config (notifications.events)",
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  // The private chat is listed from OMC_TELEGRAM_CHAT_ID when the token is known only to the secrets helper, and the helper is not run.
  it("lists the private Telegram chat when its token would come only from the secrets helper, without running the helper", async () => {
    const marker = join(home, "helper-ran");
    process.env.OMC_SECRETS_HELPER = "1";
    process.env.OMC_TELEGRAM_CHAT_ID = "42";
    writeConfig({
      secrets: {
        command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, ""); console.log("OMC_TELEGRAM_BOT_TOKEN=123456:ABC")`],
      },
    });

    await run("list");
    expect(logged).toContain("telegram  42  granted unknown  last used not recorded on this platform  private chat");
    expect(existsSync(marker)).toBe(false);
    expect(process.exitCode).toBeUndefined();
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
      "feishu  ou_owner  granted unknown  last used not recorded on this platform  feishu config (active only when the reply listener starts with OMC_FEISHU=1)",
      "x  111  granted unknown  last used not recorded on this platform  reply config x",
      "telegram  42  granted unknown  last used not recorded on this platform  private chat",
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it("says that the private Telegram chat cannot be removed by revoke, and exits 1", async () => {
    writeConfig({ notifications: { enabled: true, telegram: { enabled: true, botToken: "123456:ABC", chatId: "42" } } });

    await run("revoke", "telegram", "42");
    expect(logged).toEqual([
      "Still allowed: this is the private Telegram chat id from the notifications config (telegram chatId) or OMC_TELEGRAM_CHAT_ID. Clear that chat id to remove it.",
      ENVIRONMENT_NOTE,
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
    expect(logged).toContain("telegram  42  granted unknown  last used not recorded on this platform  private chat");
    expect(process.exitCode).toBe(1);
  });

  // An unparseable config file leaves the environment senders listed; list and revoke both name them.
  it("keeps the environment senders listed when the config file does not parse, and revoke still names them", async () => {
    process.env.OMC_REPLY_TELEGRAM_USER_IDS = "123456789";
    writeFileSync(join(configDir, ".omc-config.json"), "{ not json");

    await run("list");
    expect(errors.some((line) => line.endsWith(" does not parse; its reply senders are not listed"))).toBe(true);
    expect(logged.filter((line) => line.includes("granted"))).toEqual([
      "telegram  123456789  granted unknown  last used not recorded on this platform  environment: OMC_REPLY_TELEGRAM_USER_IDS",
    ]);
    expect(process.exitCode).toBe(1);

    logged = [];
    errors = [];
    process.exitCode = undefined;
    await run("revoke", "telegram", "123456789");
    expect(logged).toEqual([
      "Still allowed: 123456789 is listed in environment: OMC_REPLY_TELEGRAM_USER_IDS. Remove it there and restart the reply listener.",
    ]);
    expect(errors.some((line) => line.endsWith(" does not parse; its reply senders are not listed"))).toBe(true);
    expect(errors).toContain("Nothing was removed.");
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

  it("says the allow file is locked and exits 1 when another process holds its lock on revoke", async () => {
    writeAllow("teams", { senders: ["bob"] });
    vi.spyOn(fileLock, "acquireFileLockSync").mockReturnValue(null);

    await run("revoke", "teams", "bob");
    expect(errors).toEqual([`${allowFilePath("teams")} is locked by another process, so the revoke stopped there. Run revoke again.`]);
    expect(logged).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(readFileSync(allowFilePath("teams"), "utf-8"))).toEqual({ senders: ["bob"] });
  });

  it("says the pending file is locked and exits 1 when another process holds its lock on approve", async () => {
    const { code } = issuePairingCode("teams", "carol")!;
    vi.spyOn(fileLock, "acquireFileLockSync").mockReturnValue(null);

    await run("approve", "teams", code);
    expect(errors).toEqual([`${pairingPaths("teams").pendingFile} is locked by another process; nothing was approved. Run approve again.`]);
    expect(logged).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(existsSync(allowFilePath("teams"))).toBe(false);
  });

  it("says that no access exists for an unknown sender, and exits 1", async () => {
    await run("revoke", "teams", "nobody");
    expect(errors).toContain("No access found for teams sender nobody.");
    expect(process.exitCode).toBe(1);
  });

  // A chat adapter's route admits no one: its senders pass the adapter's own gate, which reads the environment list and the pairing file.
  it("does not list a chat adapter route as access", async () => {
    process.env.OMC_REPLY_ROUTES = "1";
    writeConfig({
      notifications: {
        enabled: true,
        reply: { routes: [{ platform: "teams", chat: "19:chat", target: { pane: "%7" }, allowFrom: ["bob"], activation: "always" }] },
      },
    });

    await run("list");
    expect(logged).toEqual(["No chat senders have access."]);
    expect(process.exitCode).toBeUndefined();
  });

  // The Feishu ids of the active profile are listed even when the environment list holds the same id: each place is its own row.
  it("lists a Feishu open id of the active profile even when the environment list also holds it", async () => {
    process.env.OMC_FEISHU = "1";
    process.env.OMC_FEISHU_AUTHORIZED_OPEN_IDS = "ou_same";
    process.env.OMC_NOTIFY_PROFILE = "work";
    writeConfig({
      notifications: { enabled: true },
      notificationProfiles: {
        work: {
          enabled: true,
          feishu: { enabled: true, appId: "cli_x", appSecret: "secret", chatId: "oc_x", authorizedOpenIds: ["ou_same"] },
        },
      },
    });

    await run("list");
    expect(logged.filter((line) => line.includes("granted"))).toEqual([
      "feishu  ou_same  granted unknown  last used not recorded on this platform  environment: OMC_FEISHU_AUTHORIZED_OPEN_IDS",
      "feishu  ou_same  granted unknown  last used not recorded on this platform  feishu config (profile work)",
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  // Without OMC_FEISHU=1 the listener reads no Feishu block, so the profile's ids are listed with a note saying so.
  it("lists a Feishu open id of the active profile without OMC_FEISHU=1, and says the listener reads it only with the switch", async () => {
    process.env.OMC_NOTIFY_PROFILE = "work";
    writeConfig({
      notifications: { enabled: true },
      notificationProfiles: {
        work: {
          enabled: true,
          feishu: { enabled: true, appId: "cli_x", appSecret: "secret", chatId: "oc_x", authorizedOpenIds: ["ou_profile"] },
        },
      },
    });

    await run("list");
    expect(logged.filter((line) => line.includes("granted"))).toEqual([
      "feishu  ou_profile  granted unknown  last used not recorded on this platform  feishu config (profile work) (active only when the reply listener starts with OMC_FEISHU=1)",
    ]);
  });

  it("says that no chat sender has access when nothing is listed", async () => {
    await run("list");
    expect(logged).toEqual(["No chat senders have access."]);
    expect(process.exitCode).toBeUndefined();
  });
});

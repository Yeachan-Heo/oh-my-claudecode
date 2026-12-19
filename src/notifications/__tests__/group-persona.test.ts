import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { chatDirName } from "../chat-state.js";
import { routeSessionId } from "../headless-runner.js";
import { groupAdmins, groupPersonaEnabled, handleChatMessage, headlessTurnRunner, type PersonaOptions, type TurnInput } from "../group-persona.js";
import type { InboundMessage } from "../inbound-router.js";
import type { ChatAdapter } from "../platforms/registry.js";

let dir: string;
let sent: Array<{ chat: string; text: string }>;
let turns: TurnInput[];
let clock: { now: Date };
let answer: string;
let runnerFails: boolean;
let options: PersonaOptions;
let seq: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omc-persona-"));
  sent = [];
  turns = [];
  clock = { now: new Date(2026, 11, 19, 10, 0) };
  answer = "answer";
  runnerFails = false;
  seq = 0;
  const adapter: ChatAdapter = {
    id: "dummy",
    canColdSend: false,
    send: async () => ({ platform: "dummy", success: true }),
    sendToChat: async (chat, text) => {
      sent.push({ chat, text });
      return { platform: "dummy", success: true };
    },
  };
  options = {
    stateRoot: dir,
    adapter,
    admins: ["u-admin"],
    maxRunsPerDay: 20,
    runTurn: async (input) => {
      turns.push(input);
      if (runnerFails) throw new Error("runner down");
      return answer;
    },
    now: () => clock.now,
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A chat message of the test adapter: group messages carry `group: true`, private ones do not. */
function message(senderId: string, name: string, text: string, group = true): InboundMessage {
  seq += 1;
  return {
    platform: "dummy",
    chat: "room-1",
    senderId,
    sender: name,
    messageId: `m${seq}`,
    text,
    ...(group ? { group: true } : {}),
  };
}

function lastSent(): string {
  return sent[sent.length - 1].text;
}

describe("group persona: switch and admins", () => {
  it("is on only for OMC_CHANNEL_GROUP_PERSONA=1 and reads the admin logins as a comma list", () => {
    expect(groupPersonaEnabled({})).toBe(false);
    expect(groupPersonaEnabled({ OMC_CHANNEL_GROUP_PERSONA: "true" })).toBe(false);
    expect(groupPersonaEnabled({ OMC_CHANNEL_GROUP_PERSONA: "1" })).toBe(true);
    expect(groupAdmins({ OMC_CHANNEL_GROUP_ADMINS: " u-1, ,u-2 " })).toEqual(["u-1", "u-2"]);
    expect(groupAdmins({})).toEqual([]);
  });
});

describe("group persona: turns, /clear and budget", () => {
  it("prefixes group turns with the sender name and shares one session for the chat", async () => {
    await handleChatMessage(message("u-ala", "Ala", "hi"), options);
    await handleChatMessage(message("u-bartek", "Bartek", "yo"), options);

    expect(turns.map((turn) => turn.prompt)).toEqual(["[Ala] hi", "[Bartek] yo"]);
    expect(turns[0].sessionKey).toBe(turns[1].sessionKey);
    expect(sent).toEqual([
      { chat: "room-1", text: "answer" },
      { chat: "room-1", text: "answer" },
    ]);
  });

  it("sends a private turn without a prefix", async () => {
    await handleChatMessage(message("u-ala", "Ala", "hi", false), options);

    expect(turns[0].prompt).toBe("hi");
  });

  it("asks for /clear confirm on a bare /clear and keeps the session", async () => {
    await handleChatMessage(message("u-ala", "Ala", "hi"), options);
    const before = turns[0].sessionKey;

    await handleChatMessage(message("u-ala", "Ala", "/clear"), options);
    expect(lastSent()).toBe("send /clear confirm");
    expect(turns).toHaveLength(1);

    await handleChatMessage(message("u-ala", "Ala", "next"), options);
    expect(turns[1].sessionKey).toBe(before);
  });

  it("refuses /clear confirm from a login outside the admin list and keeps the session", async () => {
    await handleChatMessage(message("u-ala", "Ala", "hi"), options);
    const before = turns[0].sessionKey;

    await handleChatMessage(message("u-ala", "Ala", "/clear confirm"), options);
    expect(lastSent()).toMatch(/not allowed/);

    await handleChatMessage(message("u-ala", "Ala", "next"), options);
    expect(turns[1].sessionKey).toBe(before);
  });

  it("starts a new session on /clear confirm from an admin", async () => {
    await handleChatMessage(message("u-ala", "Ala", "hi"), options);
    const before = turns[0].sessionKey;

    await handleChatMessage(message("u-admin", "Admin", "/clear confirm"), options);
    expect(lastSent()).toBe("session cleared");

    await handleChatMessage(message("u-ala", "Ala", "next"), options);
    expect(turns[1].sessionKey).not.toBe(before);
  });

  it("does not run the runner past maxRunsPerDay and records the refusal in /audit", async () => {
    for (let i = 0; i < 20; i++) await handleChatMessage(message("u-ala", "Ala", `turn ${i}`), options);
    expect(turns).toHaveLength(20);

    const outcome = await handleChatMessage(message("u-ala", "Ala", "turn 20"), options);
    expect(outcome).toBe("dropped");
    expect(turns).toHaveLength(20);

    await handleChatMessage(message("u-ala", "Ala", "/audit"), options);
    expect(lastSent()).toMatch(/budget-exceeded/);
  });

  it("counts the runs per day, so the next day starts again", async () => {
    for (let i = 0; i < 20; i++) await handleChatMessage(message("u-ala", "Ala", `turn ${i}`), options);
    clock.now = new Date(2026, 11, 20, 9, 0);

    await handleChatMessage(message("u-ala", "Ala", "tomorrow"), options);
    expect(turns).toHaveLength(21);
  });

  it("shows at most the last 50 audit entries", async () => {
    options.maxRunsPerDay = 100;
    for (let i = 0; i < 60; i++) await handleChatMessage(message("u-ala", "Ala", `turn ${i}`), options);

    await handleChatMessage(message("u-ala", "Ala", "/audit"), options);
    expect(lastSent().split("\n")).toHaveLength(50);
  });

  it("answers a failed turn with an error text and records it in /audit", async () => {
    runnerFails = true;

    const outcome = await handleChatMessage(message("u-ala", "Ala", "hi"), options);
    expect(outcome).toBe("dropped");
    expect(lastSent()).toMatch(/could not answer/);

    await handleChatMessage(message("u-ala", "Ala", "/audit"), options);
    expect(lastSent()).toMatch(/error/);
  });
});

describe("group persona: members and channel memory", () => {
  it("/who lists the senders in the order of their first message", async () => {
    await handleChatMessage(message("u-ala", "Ala", "hi"), options);
    await handleChatMessage(message("u-bartek", "Bartek", "yo"), options);
    await handleChatMessage(message("u-ala", "Ala", "again"), options);

    await handleChatMessage(message("u-ala", "Ala", "/who"), options);
    expect(lastSent()).toBe("Ala, Bartek");
    expect(turns).toHaveLength(3);
  });

  it("/remember appends a line that the next turn reads as context", async () => {
    await handleChatMessage(message("u-ala", "Ala", "/remember dzien dobry"), options);
    expect(lastSent()).toBe("remembered");

    await handleChatMessage(message("u-bartek", "Bartek", "hi"), options);
    expect(turns[0].context).toContain("dzien dobry");
  });

  it("reads at most 2000 bytes of channel memory into a turn", async () => {
    await handleChatMessage(message("u-ala", "Ala", `/remember ${"a".repeat(3000)}`), options);

    await handleChatMessage(message("u-ala", "Ala", "hi"), options);
    expect(Buffer.byteLength(turns[0].context, "utf8")).toBeLessThanOrEqual(2000);
  });
});

describe("group persona: headless turn runner", () => {
  it("runs claude with the session id of the chat and the memory as the appended system prompt", async () => {
    const bin = join(dir, "bin");
    const argsFile = join(dir, "args.txt");
    mkdirSync(bin, { recursive: true });
    const claude = join(bin, "claude");
    writeFileSync(claude, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\necho "reply"\n`);
    chmodSync(claude, 0o755);
    const run = headlessTurnRunner({ stateRoot: dir, adapterId: "dummy", cwd: dir, claudeCommand: claude });

    const text = await run({ sessionKey: "dummy:room-1#0", prompt: "[Ala] hi", context: "- [Ala] dzien dobry" });

    expect(text).toBe("reply");
    const args = readFileSync(argsFile, "utf8").split("\n");
    expect(args[args.indexOf("--session-id") + 1]).toBe(routeSessionId("dummy:room-1#0"));
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe("- [Ala] dzien dobry");
    expect(args.at(-2)).toBe("[Ala] hi");

    await run({ sessionKey: "dummy:room-1#0", prompt: "[Ala] again", context: "" });
    const second = readFileSync(argsFile, "utf8").split("\n");
    expect(second).not.toContain("--append-system-prompt");
    expect(second).toContain("--resume");
  });

  it("names the chat directory without the characters a chat id may contain", () => {
    expect(chatDirName("group:g1")).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(chatDirName("group:g1")).not.toBe(chatDirName("group_g1"));
  });
});

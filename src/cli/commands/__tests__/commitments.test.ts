import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { commitmentsCommand, type CommitmentsDeps } from "../commitments.js";
import type { FollowThroughPolicy } from "../../../features/commitments/store.js";
import { captureMessage, openInbox, type Inbox } from "../../../features/commitments/inbox.js";
import { sendToChatRef } from "../../../features/commitments/reply.js";
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from "../../../lib/file-lock.js";
import {
  sendDiscordBot,
  sendFeishu,
  sendSlackBot,
  sendTelegram,
} from "../../../notifications/dispatcher.js";

// sendToChatRef sends through the notification dispatcher, so the transports are replaced per platform.
vi.mock("../../../notifications/dispatcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../notifications/dispatcher.js")>()),
  sendTelegram: vi.fn(async () => ({ platform: "telegram", success: true })),
  sendDiscordBot: vi.fn(async () => ({ platform: "discord-bot", success: true })),
  sendSlackBot: vi.fn(async () => ({ platform: "slack-bot", success: true })),
  sendFeishu: vi.fn(async () => ({ platform: "feishu", success: true })),
}));

vi.mock("../../../notifications/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../notifications/config.js")>()),
  getNotificationConfig: () => ({ enabled: true }),
  getReplyListenerPlatformConfig: () => ({
    telegramBotToken: "123:token",
    discordBotToken: "discord-token",
    slackBotToken: "xoxb-token",
    feishuAppId: "cli_test",
    feishuAppSecret: "secret_test",
    feishuDomain: "feishu",
  }),
}));

const NOW = new Date("2026-12-19T10:00:00Z");

describe("sendToChatRef", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sends through the transport of each platform that has a bot token", async () => {
    expect(await sendToChatRef("tg:123", "a <b>")).toBe(true);
    expect(sendTelegram).toHaveBeenLastCalledWith(
      expect.objectContaining({ botToken: "123:token", chatId: "123", parseMode: "HTML" }),
      expect.objectContaining({ message: "a &lt;b&gt;" }),
    );
    expect(await sendToChatRef("dc:555", "wyślę")).toBe(true);
    expect(sendDiscordBot).toHaveBeenLastCalledWith(
      expect.objectContaining({ botToken: "discord-token", channelId: "555" }),
      expect.objectContaining({ message: "wyślę" }),
    );
    expect(await sendToChatRef("sl:C1", "wyślę")).toBe(true);
    expect(sendSlackBot).toHaveBeenLastCalledWith(
      expect.objectContaining({ botToken: "xoxb-token", channelId: "C1" }),
      expect.objectContaining({ message: "wyślę" }),
    );
    expect(await sendToChatRef("lk:oc_1", "wyślę")).toBe(true);
    expect(sendFeishu).toHaveBeenLastCalledWith(
      expect.objectContaining({ appId: "cli_test", chatId: "oc_1" }),
      expect.objectContaining({ message: "wyślę" }),
    );
  });

  it("returns false when the platform refuses the message or the channel is unknown", async () => {
    vi.mocked(sendTelegram).mockResolvedValueOnce({ platform: "telegram", success: false });
    expect(await sendToChatRef("tg:123", "x")).toBe(false);
    expect(await sendToChatRef("zz:1", "x")).toBe(false);
    expect(sendDiscordBot).not.toHaveBeenCalled();
  });
});

describe("omc commitments", () => {
  let dir: string;
  let path: string;
  let stdout: string[];
  let stderr: string[];
  let exits: number[];
  let policy: FollowThroughPolicy;
  let saved: string | undefined;
  let inbox: Inbox;
  let prompts: string[];
  let answer: string;
  let sent: Array<{ chat: string; text: string }>;
  let delivered: boolean;
  let onModel: (() => Promise<void>) | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(homedir(), "omc-commitments-cli-"));
    path = join(dir, "commitments.json");
    stdout = [];
    stderr = [];
    exits = [];
    policy = { ownerId: "42", sources: ["tg:1"] };
    saved = process.env.OMC_FOLLOW_THROUGH;
    process.env.OMC_FOLLOW_THROUGH = "1";
    inbox = openInbox(":memory:");
    prompts = [];
    answer = '{"commitments":[]}';
    sent = [];
    delivered = true;
    onModel = undefined;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.OMC_FOLLOW_THROUGH;
    else process.env.OMC_FOLLOW_THROUGH = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  function deps(): CommitmentsDeps {
    return {
      storePath: () => path,
      config: () => policy,
      inbox: () => inbox,
      runModel: async (prompt) => {
        prompts.push(prompt);
        await onModel?.();
        return answer;
      },
      sendToChat: async (chat, text) => {
        sent.push({ chat, text });
        return delivered;
      },
      now: () => NOW,
      out: (line) => stdout.push(line),
      err: (line) => stderr.push(line),
      exit: (code) => exits.push(code),
    };
  }

  async function run(args: string[]): Promise<number> {
    exits.length = 0;
    const command = commitmentsCommand(deps());
    command.exitOverride();
    await command.parseAsync(args, { from: "user" });
    return exits.length > 0 ? exits[exits.length - 1] : 0;
  }

  it("exits 1 without the switch and writes nothing", async () => {
    delete process.env.OMC_FOLLOW_THROUGH;
    const code = await run(["propose", "--source", "tg:1:42", "--text", "wyślę raport"]);
    expect(code).toBe(1);
    expect(existsSync(path)).toBe(false);
  });

  it("keeps one entry when the same source is proposed twice", async () => {
    receive("42", "42", "wyśleć raport");
    const args = ["propose", "--source", "tg:1:42", "--text", "wyślę raport", "--due", "2026-12-18"];
    expect(await run(args)).toBe(0);
    expect(await run(args)).toBe(0);
    const entries = JSON.parse(readFileSync(path, "utf8")).commitments;
    expect(entries).toHaveLength(1);
  });

  it("waits for a held ledger lock and records the proposal once the lock is released", async () => {
    receive("42", "42", "wyśleć raport");
    const held = acquireFileLockSync(lockPathFor(path));
    expect(held).not.toBeNull();
    // The wait sleeps through Atomics.wait; the holder lets go during the first sleep.
    const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
      releaseFileLockSync(held!);
      return "timed-out";
    });
    try {
      expect(await run(["propose", "--source", "tg:1:42", "--text", "wyślę raport"])).toBe(0);
      expect(wait).toHaveBeenCalled();
    } finally {
      wait.mockRestore();
    }
    expect(JSON.parse(readFileSync(path, "utf8")).commitments).toHaveLength(1);
  });

  it("refuses an owner other than the configured one with exit 2", async () => {
    const code = await run(["propose", "--source", "tg:1:42", "--text", "wyślę raport", "--owner", "7"]);
    expect(code).toBe(2);
    expect(existsSync(path)).toBe(false);
  });

  it("does not bring back a rejected source and exits 0 without a new entry", async () => {
    receive("42", "42", "wyśleć raport");
    await run(["propose", "--source", "tg:1:42", "--text", "wyślę raport"]);
    const id = JSON.parse(readFileSync(path, "utf8")).commitments[0].id as string;
    expect(await run(["reject", id])).toBe(0);
    expect(await run(["propose", "--source", "tg:1:42", "--text", "wyślę raport"])).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).commitments).toHaveLength(1);
  });

  it("corrects a due date under the same id", async () => {
    receive("42", "42", "wyśleć raport");
    await run(["propose", "--source", "tg:1:42", "--text", "wyślę raport", "--due", "2026-12-18"]);
    const id = JSON.parse(readFileSync(path, "utf8")).commitments[0].id as string;
    expect(await run(["correct", id, "--due", "2026-12-19"])).toBe(0);
    const entry = JSON.parse(readFileSync(path, "utf8")).commitments[0];
    expect(entry.id).toBe(id);
    expect(entry.due).toBe("2026-12-19");
    expect(entry.revisions).toHaveLength(2);
  });

  it("refuses proposals with exit 3 and no write while intake is paused, then resumes", async () => {
    receive("42", "42", "wyśleć raport");
    expect(await run(["pause", "--all"])).toBe(0);
    const before = readFileSync(path, "utf8");
    expect(await run(["propose", "--source", "tg:1:42", "--text", "wyślę raport"])).toBe(3);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(await run(["resume", "--all"])).toBe(0);
    expect(await run(["propose", "--source", "tg:1:42", "--text", "wyślę raport"])).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).commitments).toHaveLength(1);
  });

  it("lists entries as JSON and exports the whole store", async () => {
    receive("42", "42", "wyśleć raport");
    await run(["propose", "--source", "tg:1:42", "--text", "wyślę raport"]);
    expect(await run(["list", "--json"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toHaveLength(1);
    expect(await run(["export"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1]).commitments).toHaveLength(1);
  });

  it("accept sends exactly one confirmation to the source chat and opens the commitment", async () => {
    const id = await proposeOne();
    expect(await run(["accept", id])).toBe(0);
    expect(sent).toEqual([{ chat: "tg:1", text: expect.stringContaining(id) }]);
    expect(JSON.parse(readFileSync(path, "utf8")).commitments[0].status).toBe("open");
  });

  it("a second accept is refused and sends nothing more", async () => {
    const id = await proposeOne();
    await run(["accept", id]);
    expect(await run(["accept", id])).toBe(2);
    expect(sent).toHaveLength(1);
  });

  it("exits 4 and keeps the acceptance when the confirmation is not delivered", async () => {
    const id = await proposeOne();
    delivered = false;
    expect(await run(["accept", id])).toBe(4);
    expect(JSON.parse(readFileSync(path, "utf8")).commitments[0].status).toBe("open");
  });

  async function proposeOne(): Promise<string> {
    receive("42", "42", "wyśleć raport");
    expect(await run(["propose", "--source", "tg:1:42", "--text", "wyśleć raport", "--due", "2026-12-18"])).toBe(0);
    return stdout[stdout.length - 1];
  }

  it("eval prints precision and recall for the samples file", async () => {
    const fixture = fileURLToPath(new URL("../../../features/commitments/__tests__/fixtures/eval-samples.json", import.meta.url));
    expect(await run(["eval", fixture])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toMatchObject({
      samples: 4,
      expected: 4,
      predicted: 4,
      truePositives: 3,
      precision: 0.75,
      recall: 0.75,
    });
  });

  it("exits 2 for an unknown id", async () => {
    expect(await run(["correct", "missing", "--due", "2026-12-19"])).toBe(2);
    expect(stderr.join("\n")).toContain("missing");
  });

  function receive(messageId: string, senderId: string, text: string): void {
    captureMessage({ channel: "tg", chat: "1", messageId, senderId, text }, policy.sources, inbox, NOW);
  }

  it("batch prints the new source messages once and consumes them", async () => {
    receive("42", "42", "wyśleć raport do piątku");
    expect(await run(["batch"])).toBe(0);
    const first = JSON.parse(stdout[stdout.length - 1]);
    expect(first).toEqual([
      expect.objectContaining({ source: "tg:1:42", sender: "42", fromOwner: true }),
    ]);
    expect(await run(["batch"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toEqual([]);
  });

  it("scan proposes only the owner's promises, reads the batch once and writes the cursor", async () => {
    receive("42", "42", "wyśleć raport");
    receive("43", "99", "wyśleć raport własnie");
    answer = JSON.stringify({
      commitments: [
        { source: "tg:1:42", text: "wyśleć raport", due: "2026-12-18" },
        { source: "tg:1:43", text: "wyśleć raport", due: null },
      ],
    });
    expect(await run(["scan"])).toBe(0);
    expect(stdout[stdout.length - 1]).toBe("1 proposed, 1 rejected, 2 messages read");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("tg:1:42");
    expect(JSON.parse(readFileSync(path, "utf8")).commitments).toHaveLength(1);

    expect(await run(["scan"])).toBe(0);
    expect(stdout[stdout.length - 1]).toBe("0 new messages");
    expect(prompts).toHaveLength(1);
  });

  it("scan refuses with exit 3 and does not read or ask the model while intake is paused", async () => {
    receive("42", "42", "wyśleć raport");
    expect(await run(["pause", "--all"])).toBe(0);
    expect(await run(["scan"])).toBe(3);
    expect(prompts).toHaveLength(0);
    expect(await run(["resume", "--all"])).toBe(0);
    expect(await run(["batch"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toHaveLength(1);
  });

  it("propose refuses a source whose message came from another sender, and writes nothing", async () => {
    receive("43", "99", "wyśleć raport");
    expect(await run(["propose", "--source", "tg:1:43", "--text", "wyśleć raport"])).toBe(2);
    expect(existsSync(path)).toBe(false);
  });

  it("propose refuses a source that is not in the inbox", async () => {
    expect(await run(["propose", "--source", "tg:1:77", "--text", "wyśleć raport"])).toBe(2);
    expect(existsSync(path)).toBe(false);
  });

  it("propose accepts the owner's message after batch has printed it", async () => {
    receive("42", "42", "wyśleć raport do piątku");
    expect(await run(["batch"])).toBe(0);
    expect(await run(["propose", "--source", "tg:1:42", "--text", "wyśleć raport"])).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).commitments).toHaveLength(1);
  });

  it("scan keeps a rejection the owner made while the model was answering", async () => {
    receive("42", "42", "wyśleć raport");
    expect(await run(["propose", "--source", "tg:1:42", "--text", "wyśleć raport"])).toBe(0);
    const id = JSON.parse(readFileSync(path, "utf8")).commitments[0].id as string;
    answer = JSON.stringify({ commitments: [{ source: "tg:1:42", text: "wyśleć raport", due: null }] });
    onModel = async () => {
      expect(await run(["reject", id])).toBe(0);
    };
    expect(await run(["scan"])).toBe(0);
    const entries = JSON.parse(readFileSync(path, "utf8")).commitments;
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe("rejected");
  });

  it("done moves an open commitment to done and keeps it in the ledger", async () => {
    const id = await proposeOne();
    expect(await run(["done", id])).toBe(2);
    expect(await run(["accept", id])).toBe(0);
    expect(await run(["done", id])).toBe(0);
    const entry = JSON.parse(readFileSync(path, "utf8")).commitments[0];
    expect(entry.status).toBe("done");
    expect(entry.revisions.map((revision: { action: string }) => revision.action)).toEqual(["propose", "accept", "done"]);
    expect(await run(["list", "--status", "done", "--json"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toHaveLength(1);
    expect(await run(["done", id])).toBe(2);
  });

  it("refuses batch and scan without ownerId, and leaves the cursor where it was", async () => {
    receive("42", "42", "wyśleć raport");
    policy = { sources: ["tg:1"] };
    expect(await run(["batch"])).toBe(2);
    expect(await run(["scan"])).toBe(2);
    expect(stderr.join("\n")).toContain("ownerId is not configured");
    expect(existsSync(path)).toBe(false);
    policy = { ownerId: "42", sources: ["tg:1"] };
    expect(await run(["batch"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toHaveLength(1);
  });

  it("refuses batch and scan when sources mix platforms, so no owner message is misread", async () => {
    receive("42", "42", "wyśleć raport");
    policy = { ownerId: "42", sources: ["tg:1", "dc:555"] };
    expect(await run(["batch"])).toBe(2);
    expect(await run(["scan"])).toBe(2);
    expect(stderr.join("\n")).toContain("mixes platforms");
    expect(existsSync(path)).toBe(false);
  });

  it("drops the messages of a chat removed from sources and does not read them again", async () => {
    captureMessage({ channel: "tg", chat: "9", messageId: "7", senderId: "42", text: "old chat" }, ["tg:9"], inbox, NOW);
    receive("42", "42", "wyśleć raport");
    expect(await run(["batch"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toEqual([
      expect.objectContaining({ source: "tg:1:42", sender: "42", fromOwner: true }),
    ]);
    expect(await run(["batch"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toEqual([]);
  });

  it("scan keeps the messages unread when intake is paused while the model answers", async () => {
    receive("42", "42", "wyśleć raport");
    answer = JSON.stringify({ commitments: [{ source: "tg:1:42", text: "wyśleć raport", due: null }] });
    onModel = async () => {
      expect(await run(["pause", "--all"])).toBe(0);
    };
    expect(await run(["scan"])).toBe(3);
    expect(JSON.parse(readFileSync(path, "utf8")).commitments).toHaveLength(0);
    onModel = undefined;
    expect(await run(["resume", "--all"])).toBe(0);
    expect(await run(["batch"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toEqual([
      expect.objectContaining({ source: "tg:1:42" }),
    ]);
  });

  it("a message captured again after a listener restart or a queue retry is stored and read once", async () => {
    receive("42", "42", "wyśleć raport");
    receive("42", "42", "wyśleć raport");
    expect(await run(["batch"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toHaveLength(1);
    receive("42", "42", "wyśleć raport");
    expect(await run(["batch"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toEqual([]);
  });

  it("is registered on the omc program", async () => {
    vi.stubEnv("OMC_CLI_SKIP_PARSE", "1");
    vi.resetModules();
    const { buildProgram } = await import("../../index.js");
    const names = buildProgram().commands.map((command) => command.name());
    vi.unstubAllEnvs();
    expect(names).toContain("commitments");
  });

  it("batch refuses with exit 3 and keeps the cursor while intake is paused, then returns the message after resume", async () => {
    receive("42", "42", "wyśleć raport do piątku");
    expect(await run(["pause", "--all"])).toBe(0);
    const before = readFileSync(path, "utf8");
    expect(await run(["batch"])).toBe(3);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(await run(["resume", "--all"])).toBe(0);
    expect(await run(["batch"])).toBe(0);
    expect(JSON.parse(stdout[stdout.length - 1])).toEqual([
      expect.objectContaining({ source: "tg:1:42", sender: "42", fromOwner: true }),
    ]);
  });
});

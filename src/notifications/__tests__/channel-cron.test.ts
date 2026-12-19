import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { jobClaimKey, nextFire, parseCron, runDueChannelJobs, type ChatJob } from "../channel-cron.js";
import { chatDirName } from "../chat-state.js";
import { claimDelivery, claimStatus, deliverAsync, markSending, openClaimStore } from "../delivery-claims.js";
import { handleChatMessage, type PersonaOptions, type TurnInput } from "../group-persona.js";
import type { InboundMessage } from "../inbound-router.js";
import type { ChatAdapter } from "../platforms/registry.js";

let dir: string;
let sent: Array<{ chat: string; text: string }>;
let turns: TurnInput[];
let clock: { now: Date };
let adapter: ChatAdapter;
let options: PersonaOptions;
let seq: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omc-cron-"));
  sent = [];
  turns = [];
  clock = { now: new Date(2026, 11, 19, 8, 0) };
  seq = 0;
  adapter = {
    id: "dummy",
    canColdSend: true,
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
      return "scheduled answer";
    },
    now: () => clock.now,
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function message(senderId: string, name: string, text: string): InboundMessage {
  seq += 1;
  return { platform: "dummy", chat: "room-1", senderId, sender: name, messageId: `m${seq}`, text, group: true };
}

function scheduleFile(): string {
  return join(dir, "channels", "dummy", chatDirName("room-1"), "schedule.json");
}

function jobs(): ChatJob[] {
  return (JSON.parse(readFileSync(scheduleFile(), "utf8")) as { jobs: ChatJob[] }).jobs;
}

function lastSent(): string {
  return sent[sent.length - 1].text;
}

describe("cron expressions", () => {
  it("accepts five fields with steps, ranges and lists, and rejects the rest", () => {
    expect(() => parseCron("*/15 9-17 * * 1-5")).not.toThrow();
    expect(() => parseCron("0,30 8 1 * 0")).not.toThrow();
    expect(() => parseCron("61 * * * *")).toThrow();
    expect(() => parseCron("* * *")).toThrow();
    expect(() => parseCron("* * * * 8")).toThrow();
  });

  it("finds the next minute that matches, in local time", () => {
    const nine = nextFire(parseCron("0 9 * * *"), new Date(2026, 11, 19, 8, 0));
    expect(nine.getTime()).toBe(new Date(2026, 11, 19, 9, 0).getTime());

    const tomorrow = nextFire(parseCron("0 9 * * *"), new Date(2026, 11, 19, 9, 0));
    expect(tomorrow.getTime()).toBe(new Date(2026, 11, 20, 9, 0).getTime());

    const quarter = nextFire(parseCron("*/15 * * * *"), new Date(2026, 11, 19, 10, 7));
    expect(quarter.getTime()).toBe(new Date(2026, 11, 19, 10, 15).getTime());
  });
});

describe("/schedule", () => {
  it("is refused for an adapter that cannot start a conversation, and writes nothing", async () => {
    adapter.canColdSend = false;

    await handleChatMessage(message("u-admin", "Admin", "/schedule 0 9 * * * daily summary"), options);

    expect(lastSent()).toMatch(/can start a conversation/);
    expect(existsSync(scheduleFile())).toBe(false);
  });

  it("is refused for a login outside the admin list", async () => {
    await handleChatMessage(message("u-ala", "Ala", "/schedule 0 9 * * * daily summary"), options);

    expect(lastSent()).toMatch(/not allowed/);
    expect(existsSync(scheduleFile())).toBe(false);
  });

  it("refuses an invalid cron expression", async () => {
    await handleChatMessage(message("u-admin", "Admin", "/schedule 99 * * * * daily summary"), options);

    expect(lastSent()).toMatch(/invalid cron/);
    expect(existsSync(scheduleFile())).toBe(false);
  });

  it("stores the job of the chat for an admin when the adapter can cold-send", async () => {
    await handleChatMessage(message("u-admin", "Admin", "/schedule 0 9 * * * daily summary"), options);

    expect(lastSent()).toMatch(/^scheduled /);
    expect(jobs()).toHaveLength(1);
    expect(jobs()[0]).toMatchObject({ chat: "room-1", cron: "0 9 * * *", prompt: "daily summary" });
  });
});

describe("scheduled sends", () => {
  beforeEach(async () => {
    await handleChatMessage(message("u-admin", "Admin", "/schedule 0 9 * * * daily summary"), options);
    clock.now = new Date(2026, 11, 19, 9, 30);
  });

  it("sends a due job exactly once, even when the dispatcher runs again", async () => {
    await runDueChannelJobs({ stateRoot: dir, adapter, now: clock.now, runTurn: options.runTurn });
    await runDueChannelJobs({ stateRoot: dir, adapter, now: clock.now, runTurn: options.runTurn });

    expect(turns).toHaveLength(1);
    expect(turns[0].prompt).toBe("daily summary");
    expect(sent).toEqual([{ chat: "room-1", text: "scheduled answer" }]);
  });

  it("sends once after a restart that stopped right after the claim was written", async () => {
    const job = jobs()[0];
    claimDelivery(openClaimStore(dir, "dummy", "default"), jobClaimKey(job));

    await runDueChannelJobs({ stateRoot: dir, adapter, now: clock.now, runTurn: options.runTurn });

    expect(sent).toHaveLength(1);
  });

  it("never sends again a job whose send started but was not confirmed", async () => {
    const job = jobs()[0];
    const store = openClaimStore(dir, "dummy", "default");
    claimDelivery(store, jobClaimKey(job));
    markSending(store, jobClaimKey(job));

    await runDueChannelJobs({ stateRoot: dir, adapter, now: clock.now, runTurn: options.runTurn });

    expect(sent).toHaveLength(0);
    expect(turns).toHaveLength(0);
    expect(claimStatus(store, jobClaimKey(job))).toBe("unknown");
  });

  it("sends nothing while the adapter cannot cold-send", async () => {
    adapter.canColdSend = false;

    await runDueChannelJobs({ stateRoot: dir, adapter, now: clock.now, runTurn: options.runTurn });

    expect(turns).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});

describe("deliverAsync", () => {
  it("runs an async effect once and records it as sent", async () => {
    const store = openClaimStore(dir, "dummy", "default");
    let calls = 0;

    expect(await deliverAsync(store, "k1", async () => { calls += 1; })).toEqual({ outcome: "sent" });
    expect(await deliverAsync(store, "k1", async () => { calls += 1; })).toEqual({ outcome: "already-sent" });
    expect(calls).toBe(1);
  });

  it("marks an effect that throws as unknown and does not run it again", async () => {
    const store = openClaimStore(dir, "dummy", "default");
    let calls = 0;

    const first = await deliverAsync(store, "k2", async () => {
      calls += 1;
      throw new Error("network down");
    });
    expect(first).toMatchObject({ outcome: "unknown", error: "network down" });
    expect(await deliverAsync(store, "k2", async () => { calls += 1; })).toEqual({ outcome: "unknown" });
    expect(calls).toBe(1);
  });
});

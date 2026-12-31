/**
 * Escalation protocol: severity routing, acknowledgement and stale re-escalation.
 *
 * Sends are counted by stubbing global fetch; the webhook address is https because the
 * dispatcher refuses any other scheme. Every write goes to a temporary directory: the
 * Claude config dir and the OMC state dir are both redirected before the modules load.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { acquireFileLockSync, releaseFileLockSync } from "../../lib/file-lock.js";

// The dispatcher is real unless a test sets the one result its next send returns (what the chat queue reports).
const dispatchOnce = vi.hoisted(() => ({ result: undefined as unknown }));
vi.mock("../dispatcher.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../dispatcher.js")>();
  return {
    ...actual,
    dispatchNotifications: async (...args: Parameters<typeof actual.dispatchNotifications>) => {
      if (dispatchOnce.result === undefined) return actual.dispatchNotifications(...args);
      const result = dispatchOnce.result as Awaited<ReturnType<typeof actual.dispatchNotifications>>;
      dispatchOnce.result = undefined;
      return result;
    },
  };
});

type EscalationModule = typeof import("../escalation.js");
type CommandModule = typeof import("../../cli/commands/escalate.js");

const WEBHOOK = "https://hooks.example.test/x";
const HOUR_MS = 60 * 60 * 1000;

let dir: string;
let fetchMock: ReturnType<typeof vi.fn>;
let logged: string[];
const savedEnv: Record<string, string | undefined> = {};

async function load(): Promise<{ esc: EscalationModule; cli: CommandModule }> {
  vi.resetModules();
  return {
    esc: await import("../escalation.js"),
    cli: await import("../../cli/commands/escalate.js"),
  };
}

function writeConfig(escalation?: unknown): void {
  mkdirSync(join(dir, "claude"), { recursive: true });
  writeFileSync(
    join(dir, "claude", ".omc-config.json"),
    JSON.stringify({
      notifications: { enabled: true, webhook: { enabled: true, url: WEBHOOK } },
      ...(escalation === undefined ? {} : { escalation }),
    }),
  );
}

function readStore(file: string): Array<Record<string, unknown>> {
  return (JSON.parse(readFileSync(file, "utf8")) as { escalations: Array<Record<string, unknown>> }).escalations;
}

/** A notifications config with one Telegram chat, which routes the escalation to Telegram when the route names it. */
function writeChatConfig(high: string[] = ["telegram"]): void {
  mkdirSync(join(dir, "claude"), { recursive: true });
  writeFileSync(
    join(dir, "claude", ".omc-config.json"),
    JSON.stringify({
      notifications: { enabled: true, telegram: { enabled: true, botToken: "123456:TOKEN", chatId: "chat-1" } },
      escalation: { routes: { high } },
    }),
  );
  process.env.OMC_TELEGRAM = "1";
}

function writeStore(file: string, escalations: Array<Record<string, unknown>>): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify({ escalations }));
}

function sentBodies(): Array<{ url: string; message: string }> {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    message: (JSON.parse(String((init as RequestInit).body)) as { message: string }).message,
  }));
}

async function run(cli: CommandModule, args: string[]): Promise<number> {
  process.exitCode = 0;
  await cli.escalateCommand().parseAsync(args, { from: "user" });
  return Number(process.exitCode ?? 0);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omc-escalation-"));
  dispatchOnce.result = undefined;
  for (const key of ["CLAUDE_CONFIG_DIR", "OMC_STATE_DIR", "OMC_NOTIFY", "OMC_WEBHOOK", "OMC_TELEGRAM", "OMC_NOTIFY_PROFILE"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
  process.env.OMC_STATE_DIR = join(dir, "state");
  process.env.OMC_WEBHOOK = "1";
  delete process.env.OMC_NOTIFY;
  delete process.env.OMC_NOTIFY_PROFILE;
  fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal("fetch", fetchMock);
  logged = [];
  vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    logged.push(parts.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.exitCode = 0;
  rmSync(dir, { recursive: true, force: true });
});

describe("escalate: state and commands", () => {
  it("medium is stored as one open entry and sends nothing with the default inbox route", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { esc, cli } = await load();
    const file = esc.escalationStorePath();

    expect(await run(cli, ["-s", "medium", "x"])).toBe(0);

    expect(fetchMock).not.toHaveBeenCalled();
    const [entry] = readStore(file);
    expect(entry.severity).toBe("MEDIUM");
    expect(entry.original_severity).toBe("MEDIUM");
    expect(entry.acked_at).toBeNull();
    expect(entry.closed_at).toBeNull();
    expect(entry.reescalation_count).toBe(0);
    expect(typeof entry.created_at).toBe("string");
    expect(entry.last_escalated_at).toBe(entry.created_at);
    expect(entry.message).toBe("x");

    logged = [];
    expect(await run(cli, ["list", "--json"])).toBe(0);
    const listed = JSON.parse(logged.join("\n")) as Array<{ id: string }>;
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(entry.id);
  });

  it("ack hides the entry from the unacked list, and close hides it from the open list", async () => {
    writeConfig();
    const { esc, cli } = await load();
    const file = esc.escalationStorePath();
    await run(cli, ["-s", "medium", "a"]);
    await run(cli, ["-s", "medium", "b"]);
    const [first, second] = readStore(file);

    expect(await run(cli, ["ack", String(first.id), "--note", "seen"])).toBe(0);
    expect(readStore(file)[0].acked_at).not.toBeNull();
    expect(readStore(file)[0].ack_note).toBe("seen");

    logged = [];
    await run(cli, ["list", "--unacked", "--json"]);
    expect((JSON.parse(logged.join("\n")) as Array<{ id: string }>).map((e) => e.id)).toEqual([second.id]);

    expect(await run(cli, ["close", String(second.id), "--reason", "done"])).toBe(0);
    logged = [];
    await run(cli, ["list", "--json"]);
    expect((JSON.parse(logged.join("\n")) as Array<{ id: string }>).map((e) => e.id)).toEqual([first.id]);
    expect(readStore(file)[1].closed_at).not.toBeNull();
    expect(readStore(file)[1].close_reason).toBe("done");
  });

  it("acknowledging an unknown id exits non-zero and changes nothing", async () => {
    writeConfig();
    const { esc, cli } = await load();
    await run(cli, ["-s", "medium", "a"]);
    const before = readFileSync(esc.escalationStorePath(), "utf8");

    expect(await run(cli, ["ack", "esc-missing"])).not.toBe(0);
    expect(readFileSync(esc.escalationStorePath(), "utf8")).toBe(before);
  });

  it("--dry-run neither stores the entry nor sends it", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { esc, cli } = await load();

    expect(await run(cli, ["-s", "high", "--dry-run", "y"])).toBe(0);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(() => readFileSync(esc.escalationStorePath(), "utf8")).toThrow();
  });

  it("a broken store gives one error line and exit 1 for list, stale and create, and is left unchanged", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { esc, cli } = await load();
    const file = esc.escalationStorePath();
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "{ broken");

    expect(await run(cli, ["list"])).toBe(1);
    expect(await run(cli, ["stale"])).toBe(1);
    expect(await run(cli, ["-s", "high", "x"])).toBe(1);

    expect(readFileSync(file, "utf8")).toBe("{ broken");
    expect(fetchMock).not.toHaveBeenCalled();
    const errors = vi.mocked(console.error).mock.calls.map((call) => String(call[0]));
    expect(errors).toHaveLength(3);
    for (const line of errors) expect(line).toMatch(/^omc escalate: /);
  });

  it("-s before a subcommand name is rejected and stores nothing, while the subcommands and a multi-word message still work", async () => {
    writeConfig();
    const { esc, cli } = await load();
    const file = esc.escalationStorePath();

    await expect(
      cli.escalateCommand().exitOverride().parseAsync(["-s", "high", "list"], { from: "user" }),
    ).rejects.toThrow();
    await expect(
      cli.escalateCommand().exitOverride().parseAsync(["--dry-run", "stale"], { from: "user" }),
    ).rejects.toThrow(/stale --dry-run/);
    expect(() => readFileSync(file, "utf8")).toThrow();

    expect(await run(cli, ["list"])).toBe(0);
    expect(await run(cli, ["stale", "--dry-run"])).toBe(0);
    expect(await run(cli, ["-s", "high", "list failed"])).toBe(0);
    expect(readStore(file)).toHaveLength(1);
  });
});

describe("escalate: severity routing", () => {
  it("high reaches the configured webhook once, and the text names the level and the ack command", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { cli } = await load();

    expect(await run(cli, ["-s", "high", "y"])).toBe(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [sent] = sentBodies();
    expect(sent.url).toBe(WEBHOOK);
    expect(sent.message).toContain("HIGH");
    expect(sent.message).toContain("omc escalate ack");
  });

  it("a route that names only telegram does not send to the configured webhook", async () => {
    writeConfig({ routes: { high: ["inbox", "telegram"] } });
    const { esc, cli } = await load();

    expect(await run(cli, ["-s", "high", "y"])).toBe(0);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(readStore(esc.escalationStorePath())[0].severity).toBe("HIGH");
  });

  it("OMC_NOTIFY=0 keeps the entry and sends nothing", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    process.env.OMC_NOTIFY = "0";
    const { esc, cli } = await load();

    expect(await run(cli, ["-s", "high", "z"])).toBe(0);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(readStore(esc.escalationStorePath())[0].severity).toBe("HIGH");
  });
});

describe("escalate: stale re-escalation", () => {
  it("raises an old unacked entry to HIGH, and a second run at once does not raise it again", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { esc, cli } = await load();
    const file = esc.escalationStorePath();
    const aged = (hours: number) => new Date(Date.now() - hours * HOUR_MS).toISOString();
    writeStore(file, [
      {
        id: "esc-old",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "old",
        created_at: aged(5),
        last_escalated_at: aged(5),
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);

    expect(await run(cli, ["stale"])).toBe(0);
    expect(readStore(file)[0]).toMatchObject({ severity: "HIGH", reescalation_count: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The raise just happened: the next run measures from it and finds nothing stale.
    expect(await run(cli, ["stale"])).toBe(0);
    expect(readStore(file)[0]).toMatchObject({ severity: "HIGH", reescalation_count: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("measures each raise from the previous one, and stops at the limit of two", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const start = Date.now() - 5 * HOUR_MS;
    const at = (hours: number) => new Date(start + hours * HOUR_MS);
    writeStore(file, [
      {
        id: "esc-clock",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "clock",
        created_at: at(0).toISOString(),
        last_escalated_at: at(0).toISOString(),
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);

    // Stale threshold 240 minutes: the first raise comes five hours after the creation.
    expect(await esc.reescalateStale(file, { now: at(5) })).toHaveLength(1);
    expect(readStore(file)[0]).toMatchObject({ severity: "HIGH", reescalation_count: 1, last_escalated_at: at(5).toISOString() });

    // Three hours after that raise is not stale yet, although it is eight hours after the creation.
    expect(await esc.reescalateStale(file, { now: at(8) })).toHaveLength(0);
    expect(readStore(file)[0]).toMatchObject({ severity: "HIGH", reescalation_count: 1 });

    expect(await esc.reescalateStale(file, { now: at(10) })).toHaveLength(1);
    expect(readStore(file)[0]).toMatchObject({ severity: "CRITICAL", reescalation_count: 2, original_severity: "MEDIUM" });

    expect(await esc.reescalateStale(file, { now: at(20) })).toHaveLength(0);
    expect(readStore(file)[0]).toMatchObject({ severity: "CRITICAL", reescalation_count: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("an inbox-only stale raise succeeds without outbound requests and shows its raised level in the inbox view", async () => {
    writeConfig({ routes: { high: ["inbox"] } });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const raisedAt = new Date(Date.now() - 5 * HOUR_MS);
    writeStore(file, [
      {
        id: "esc-inbox",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "inbox only",
        created_at: raisedAt.toISOString(),
        last_escalated_at: raisedAt.toISOString(),
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);
    const now = new Date(raisedAt.getTime() + 6 * HOUR_MS);

    const changes = await esc.reescalateStale(file, { now });

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ from: "MEDIUM", to: "HIGH", delivered: true });
    expect(readStore(file)[0]).toMatchObject({
      severity: "HIGH",
      reescalation_count: 1,
      last_escalated_at: now.toISOString(),
    });
    expect(fetchMock).not.toHaveBeenCalled();

    const viewUrl = new URL("../../../scripts/lib/escalation-start.mjs", import.meta.url).href;
    const view = (await import(viewUrl)) as {
      escalationBlock(file: string, severities?: string[]): string | null;
      inboxSeveritiesOf(config: unknown): string[];
    };
    const config = JSON.parse(readFileSync(join(dir, "claude", ".omc-config.json"), "utf8")) as unknown;
    const block = view.escalationBlock(file, view.inboxSeveritiesOf(config));
    expect(block).toContain("[ESCALATIONS]");
    expect(block).toContain("HIGH");
    expect(block).toContain("esc-inbox");
    expect(block).not.toContain("MEDIUM");
  });

  it("a stale raise whose target route is empty is undone instead of counting as delivered", async () => {
    writeConfig({ routes: { high: [], critical: [] } });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const raisedAt = new Date(Date.now() - 5 * HOUR_MS).toISOString();
    const writeEntry = (severity: "MEDIUM" | "HIGH") => writeStore(file, [
      {
        id: `esc-empty-${severity}`,
        severity,
        original_severity: severity,
        source: "test",
        message: "no route",
        created_at: raisedAt,
        last_escalated_at: raisedAt,
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);

    writeEntry("MEDIUM");
    const mediumChanges = await esc.reescalateStale(file);
    expect(mediumChanges).toHaveLength(1);
    expect(mediumChanges[0]).toMatchObject({ from: "MEDIUM", to: "HIGH", delivered: false });
    expect(readStore(file)[0]).toMatchObject({ severity: "MEDIUM", reescalation_count: 0, last_escalated_at: raisedAt });
    expect(fetchMock).not.toHaveBeenCalled();

    const viewUrl = new URL("../../../scripts/lib/escalation-start.mjs", import.meta.url).href;
    const view = (await import(viewUrl)) as {
      escalationBlock(file: string, severities?: string[]): string | null;
      inboxSeveritiesOf(config: unknown): string[];
    };
    const config = JSON.parse(readFileSync(join(dir, "claude", ".omc-config.json"), "utf8")) as unknown;
    const block = view.escalationBlock(file, view.inboxSeveritiesOf(config));
    expect(block).toContain("MEDIUM");
    expect(block).toContain("esc-empty-MEDIUM");

    writeEntry("HIGH");
    const highChanges = await esc.reescalateStale(file);
    expect(highChanges).toHaveLength(1);
    expect(highChanges[0]).toMatchObject({ from: "HIGH", to: "CRITICAL", delivered: false });
    expect(readStore(file)[0]).toMatchObject({ severity: "HIGH", reescalation_count: 0, last_escalated_at: raisedAt });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a stale raise that reaches no platform is undone: the entry keeps its severity and count, and a later run raises it again", async () => {
    delete process.env.OMC_WEBHOOK;
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const raisedAt = new Date(Date.now() - 5 * HOUR_MS).toISOString();
    writeStore(file, [
      {
        id: "esc-quiet",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "quiet",
        created_at: raisedAt,
        last_escalated_at: raisedAt,
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);

    const changes = await esc.reescalateStale(file);

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ from: "MEDIUM", to: "HIGH", delivered: false });
    expect(readStore(file)[0]).toMatchObject({ severity: "MEDIUM", reescalation_count: 0, last_escalated_at: raisedAt });
    expect(fetchMock).not.toHaveBeenCalled();

    process.env.OMC_WEBHOOK = "1";
    expect(await esc.reescalateStale(file)).toMatchObject([{ from: "MEDIUM", to: "HIGH", delivered: true }]);
    expect(readStore(file)[0]).toMatchObject({ severity: "HIGH", reescalation_count: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("omc escalate says whether the notification was sent, not sent, or has no platform in its route", async () => {
    writeConfig({ routes: { critical: ["inbox", "webhook"], medium: ["inbox"] } });
    const { cli } = await load();

    expect(await run(cli, ["-s", "critical", "build red"])).toBe(0);
    expect(logged.join("\n")).toContain("Sent to webhook.");

    logged = [];
    delete process.env.OMC_WEBHOOK;
    expect(await run(cli, ["-s", "critical", "build red again"])).toBe(0);
    expect(logged.join("\n")).toContain("Not sent");
    expect(logged.join("\n")).not.toContain("Sent to");

    logged = [];
    expect(await run(cli, ["-s", "medium", "inbox only"])).toBe(0);
    expect(logged.join("\n")).toContain("the route has no platform");
  });

  it("omc escalate --json carries the delivery line, so a script sees whether the notification was sent", async () => {
    writeConfig({ routes: { critical: ["inbox", "webhook"] } });
    const { cli } = await load();

    expect(await run(cli, ["-s", "critical", "build red", "--json"])).toBe(0);

    const record = JSON.parse(logged.join("\n")) as { id: string; delivery?: string };
    expect(record.id).toMatch(/^esc-/);
    expect(record.delivery).toBe("Sent to webhook.");
  });

  it("an acknowledgement waits for the store lock and fails while another live holder has it", async () => {
    writeConfig({});
    const { esc } = await load();
    const file = esc.escalationStorePath();
    writeStore(file, [
      {
        id: "esc-held",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "held",
        created_at: new Date().toISOString(),
        last_escalated_at: new Date().toISOString(),
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);
    const hold = acquireFileLockSync(`${file}.lock`);
    expect(hold).not.toBeNull();
    try {
      expect(() => esc.ackEscalation(file, "esc-held", undefined)).toThrow(/Failed to acquire file lock/);
    } finally {
      releaseFileLockSync(hold!);
    }
    expect(readStore(file)[0]).toMatchObject({ acked_at: null });
  }, 20_000);

  it("a stale run waits for the store lock too: it fails and leaves the entry alone while another holder has it", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    writeStore(file, [
      {
        id: "esc-busy",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "busy",
        created_at: new Date(Date.now() - 5 * HOUR_MS).toISOString(),
        last_escalated_at: new Date(Date.now() - 5 * HOUR_MS).toISOString(),
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);
    const hold = acquireFileLockSync(`${file}.lock`);
    expect(hold).not.toBeNull();
    try {
      await expect(esc.reescalateStale(file)).rejects.toThrow(/Failed to acquire file lock/);
    } finally {
      releaseFileLockSync(hold!);
    }
    expect(readStore(file)[0]).toMatchObject({ severity: "MEDIUM", reescalation_count: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  }, 20_000);

  it("an acknowledgement made while a stale raise is being sent is kept when that raise is undone", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const raisedAt = new Date(Date.now() - 5 * HOUR_MS).toISOString();
    writeStore(file, [
      {
        id: "esc-race",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "race",
        created_at: raisedAt,
        last_escalated_at: raisedAt,
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);
    fetchMock.mockImplementationOnce(async () => {
      esc.ackEscalation(file, "esc-race", "seen");
      return { ok: false, status: 500 };
    });

    const changes = await esc.reescalateStale(file);

    expect(changes).toMatchObject([{ from: "MEDIUM", to: "HIGH", delivered: false }]);
    expect(readStore(file)[0]).toMatchObject({
      severity: "MEDIUM",
      reescalation_count: 0,
      last_escalated_at: raisedAt,
      ack_note: "seen",
    });
    expect(readStore(file)[0].acked_at).toEqual(expect.any(String));
  });

  it("an undo does not put back a severity over a newer raise made by another run meanwhile", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const raisedAt = new Date(Date.now() - 5 * HOUR_MS).toISOString();
    writeStore(file, [
      {
        id: "esc-newer",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "newer",
        created_at: raisedAt,
        last_escalated_at: raisedAt,
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);
    // Another run raised the entry an hour later than this one: the raise time differs, so the undo must leave it alone.
    const newer = new Date(Date.now() + HOUR_MS).toISOString();
    fetchMock.mockImplementationOnce(async () => {
      writeStore(file, [{ ...readStore(file)[0], severity: "CRITICAL", reescalation_count: 2, last_escalated_at: newer }]);
      return { ok: false, status: 500 };
    });

    await esc.reescalateStale(file);

    expect(readStore(file)[0]).toMatchObject({ severity: "CRITICAL", reescalation_count: 2, last_escalated_at: newer });
  });

  it("a second stale run leaves a pending raise alone, so both failures restore the entry", async () => {
    writeConfig({ routes: { medium: ["inbox"], high: ["webhook"] }, stale_threshold_minutes: 1 });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const raisedAt = new Date(Date.now() - 5 * HOUR_MS).toISOString();
    writeStore(file, [
      {
        id: "esc-pending",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "pending",
        created_at: raisedAt,
        last_escalated_at: raisedAt,
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);
    let finish: (result: { ok: boolean; status: number }) => void = () => {};
    const gate = new Promise<{ ok: boolean; status: number }>((resolve) => {
      finish = resolve;
    });
    fetchMock.mockImplementationOnce(() => gate);

    const first = esc.reescalateStale(file);
    for (let i = 0; i < 100 && fetchMock.mock.calls.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readStore(file)[0]).toMatchObject({ severity: "HIGH", reescalation_count: 1 });

    const second = await esc.reescalateStale(file, { now: new Date(Date.now() + 2 * HOUR_MS) });
    expect(second).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    finish({ ok: false, status: 500 });
    const changes = await first;
    expect(changes).toMatchObject([{ from: "MEDIUM", to: "HIGH", delivered: false }]);
    expect(readStore(file)[0]).toMatchObject({ severity: "MEDIUM", reescalation_count: 0, last_escalated_at: raisedAt });
    expect(readStore(file)[0].pending_raise).toBeUndefined();
  });

  it("renews queued pending leases before each delivery", async () => {
    const t0 = new Date("2026-12-20T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);
    try {
      writeConfig({ routes: { medium: ["inbox"], high: ["webhook"] }, stale_threshold_minutes: 1 });
      const { esc } = await load();
      const file = esc.escalationStorePath();
      const raisedAt = new Date(t0.getTime() - 5 * HOUR_MS).toISOString();
      const entry = (id: string) => ({
        id,
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: id,
        created_at: raisedAt,
        last_escalated_at: raisedAt,
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      });
      writeStore(file, [entry("esc-renew-a"), entry("esc-renew-b")]);
      let finish: (result: { ok: boolean; status: number }) => void = () => {};
      const gate = new Promise<{ ok: boolean; status: number }>((resolve) => {
        finish = resolve;
      });
      fetchMock.mockImplementationOnce(async () => {
        vi.setSystemTime(new Date(t0.getTime() + 2 * HOUR_MS));
        return { ok: true, status: 200 };
      });
      fetchMock.mockImplementationOnce(() => gate);

      const run = esc.reescalateStale(file, { now: t0 });
      for (let i = 0; i < 100 && fetchMock.mock.calls.length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const second = readStore(file).find((record) => record.id === "esc-renew-b")!;
      expect((second.pending_raise as { started_at: string }).started_at).toBe(
        new Date(t0.getTime() + 2 * HOUR_MS).toISOString(),
      );
      finish({ ok: false, status: 500 });
      await run;
    } finally {
      vi.useRealTimers();
    }
  });

  it("a queued raise acknowledged or closed during an earlier delivery is not sent and keeps its update", async () => {
    writeConfig({ routes: { medium: ["inbox"], high: ["webhook"] }, stale_threshold_minutes: 1 });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const raisedAt = new Date(Date.now() - 5 * HOUR_MS).toISOString();
    const entry = (id: string) => ({
      id,
      severity: "MEDIUM",
      original_severity: "MEDIUM",
      source: "test",
      message: id,
      created_at: raisedAt,
      last_escalated_at: raisedAt,
      acked_at: null,
      reescalation_count: 0,
      closed_at: null,
    });
    writeStore(file, [entry("esc-first"), entry("esc-acked"), entry("esc-closed")]);
    fetchMock.mockImplementationOnce(async () => {
      esc.ackEscalation(file, "esc-acked", "seen");
      esc.closeEscalation(file, "esc-closed", "done");
      return { ok: true, status: 200 };
    });

    const changes = await esc.reescalateStale(file);

    expect(changes).toMatchObject([
      { record: { id: "esc-first" }, delivered: true },
      { record: { id: "esc-acked" }, delivered: false },
      { record: { id: "esc-closed" }, delivered: false },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const records = readStore(file);
    const acked = records.find((record) => record.id === "esc-acked")!;
    const closed = records.find((record) => record.id === "esc-closed")!;
    expect(acked.acked_at).toEqual(expect.any(String));
    expect(acked.closed_at).toBeNull();
    expect(acked.pending_raise).toBeUndefined();
    expect(closed.closed_at).toEqual(expect.any(String));
    expect(closed.pending_raise).toBeUndefined();
  });

  it("an older batch skips a queued raise reclaimed by another runner without changing its state", async () => {
    writeConfig({ routes: { medium: ["inbox"], high: ["webhook"] }, stale_threshold_minutes: 1 });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const raisedAt = new Date(Date.now() - 5 * HOUR_MS).toISOString();
    const entry = (id: string) => ({
      id,
      severity: "MEDIUM",
      original_severity: "MEDIUM",
      source: "test",
      message: id,
      created_at: raisedAt,
      last_escalated_at: raisedAt,
      acked_at: null,
      reescalation_count: 0,
      closed_at: null,
    });
    writeStore(file, [entry("esc-owner"), entry("esc-reclaimed")]);
    const replacementMarker = {
      token: "replacement-token",
      pid: process.pid,
      started_at: new Date().toISOString(),
      before: { severity: "MEDIUM", reescalation_count: 0, last_escalated_at: raisedAt },
    };
    fetchMock.mockImplementationOnce(async () => {
      const store = readStore(file);
      writeStore(
        file,
        store.map((record) =>
          record.id === "esc-reclaimed"
            ? {
                ...record,
                severity: "CRITICAL",
                reescalation_count: 2,
                last_escalated_at: new Date().toISOString(),
                pending_raise: replacementMarker,
              }
            : record,
        ),
      );
      return { ok: true, status: 200 };
    });

    const changes = await esc.reescalateStale(file);

    expect(changes).toMatchObject([
      { record: { id: "esc-owner" }, delivered: true },
      { record: { id: "esc-reclaimed" }, delivered: false },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const records = readStore(file);
    expect(records.find((record) => record.id === "esc-owner")).toMatchObject({ severity: "HIGH", reescalation_count: 1 });
    expect(records.find((record) => record.id === "esc-owner")!.pending_raise).toBeUndefined();
    expect(records.find((record) => record.id === "esc-reclaimed")).toMatchObject({
      severity: "CRITICAL",
      reescalation_count: 2,
      pending_raise: replacementMarker,
    });
  });

  it("settles a delivered raise before waiting on the next delivery", async () => {
    writeConfig({ routes: { medium: ["inbox"], high: ["webhook"] }, stale_threshold_minutes: 1 });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const raisedAt = new Date(Date.now() - 5 * HOUR_MS).toISOString();
    const entry = (id: string) => ({
      id,
      severity: "MEDIUM",
      original_severity: "MEDIUM",
      source: "test",
      message: id,
      created_at: raisedAt,
      last_escalated_at: raisedAt,
      acked_at: null,
      reescalation_count: 0,
      closed_at: null,
    });
    writeStore(file, [entry("esc-first"), entry("esc-second")]);
    let finish: (result: { ok: boolean; status: number }) => void = () => {};
    const gate = new Promise<{ ok: boolean; status: number }>((resolve) => {
      finish = resolve;
    });
    fetchMock.mockImplementationOnce(async () => ({ ok: true, status: 200 }));
    fetchMock.mockImplementationOnce(() => gate);

    const run = esc.reescalateStale(file);
    for (let i = 0; i < 100 && fetchMock.mock.calls.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = readStore(file).find((record) => record.id === "esc-first")!;
    const second = readStore(file).find((record) => record.id === "esc-second")!;
    expect(first).toMatchObject({ severity: "HIGH", reescalation_count: 1 });
    expect(first.pending_raise).toBeUndefined();
    expect(second.pending_raise).toBeDefined();

    finish({ ok: false, status: 500 });
    await run;
  });

  it("an orphaned pending raise with a reused live pid is restored and raised again", async () => {
    writeConfig({ routes: { medium: ["inbox"], high: ["webhook"] }, stale_threshold_minutes: 1 });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const raisedAt = new Date(Date.now() - 5 * HOUR_MS).toISOString();
    const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
      writeStore(file, [
        {
          id: "esc-reused",
          severity: "HIGH",
          original_severity: "MEDIUM",
          source: "test",
          message: "reused pid",
          created_at: raisedAt,
          last_escalated_at: new Date().toISOString(),
          acked_at: null,
          reescalation_count: 1,
          closed_at: null,
          pending_raise: {
            token: "reused-token",
            pid: child.pid,
            started_at: new Date(Date.now() - 10 * 60_000).toISOString(),
            before: { severity: "MEDIUM", reescalation_count: 0, last_escalated_at: raisedAt },
          },
        },
      ]);

      const changes = await esc.reescalateStale(file);

      expect(changes).toMatchObject([{ from: "MEDIUM", to: "HIGH", delivered: true }]);
      expect(readStore(file)[0].pending_raise).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("an orphaned pending raise is restored and raised again after its runner is gone", async () => {
    writeConfig({ routes: { medium: ["inbox"], high: ["webhook"] }, stale_threshold_minutes: 1 });
    const { esc } = await load();
    const file = esc.escalationStorePath();
    const raisedAt = new Date(Date.now() - 5 * HOUR_MS).toISOString();
    writeStore(file, [
      {
        id: "esc-orphan",
        severity: "HIGH",
        original_severity: "MEDIUM",
        source: "test",
        message: "orphan",
        created_at: raisedAt,
        last_escalated_at: new Date().toISOString(),
        acked_at: null,
        reescalation_count: 1,
        closed_at: null,
        pending_raise: {
          token: "dead-token",
          pid: 0,
          started_at: new Date().toISOString(),
          before: { severity: "MEDIUM", reescalation_count: 0, last_escalated_at: raisedAt },
        },
      },
    ]);

    const changes = await esc.reescalateStale(file);

    expect(changes).toMatchObject([{ from: "MEDIUM", to: "HIGH", delivered: true }]);
    expect(readStore(file)[0]).toMatchObject({ severity: "HIGH", reescalation_count: 1 });
    expect(readStore(file)[0].pending_raise).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("an acknowledged old entry is left alone and sends nothing", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { esc, cli } = await load();
    const file = esc.escalationStorePath();
    writeStore(file, [
      {
        id: "esc-acked",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "acked",
        created_at: new Date(Date.now() - 5 * HOUR_MS).toISOString(),
        last_escalated_at: new Date(Date.now() - 5 * HOUR_MS).toISOString(),
        acked_at: new Date().toISOString(),
        reescalation_count: 0,
        closed_at: null,
      },
    ]);

    expect(await run(cli, ["stale"])).toBe(0);

    expect(readStore(file)[0]).toMatchObject({ severity: "MEDIUM", reescalation_count: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stale --dry-run reports the planned change without writing or sending", async () => {
    writeConfig({ routes: { high: ["inbox", "webhook"] } });
    const { esc, cli } = await load();
    const file = esc.escalationStorePath();
    writeStore(file, [
      {
        id: "esc-dry",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "dry",
        created_at: new Date(Date.now() - 5 * HOUR_MS).toISOString(),
        last_escalated_at: new Date(Date.now() - 5 * HOUR_MS).toISOString(),
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);

    expect(await run(cli, ["stale", "--dry-run"])).toBe(0);

    expect(readStore(file)[0]).toMatchObject({ severity: "MEDIUM", reescalation_count: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logged.join("\n")).toContain("esc-dry");
  });

  // A guard: the queued telegram message is accepted by the queue itself, so it is named as queued.
  it("says a chat message the queue took is queued for retry, not sent", async () => {
    writeChatConfig();
    dispatchOnce.result = {
      event: "escalation",
      results: [{ platform: "telegram", success: false, error: "connect ECONNREFUSED", queued: true }],
      anySuccess: true,
    };
    const { esc, cli } = await load();

    expect(await run(cli, ["-s", "high", "x"])).toBe(0);

    expect(readStore(esc.escalationStorePath())).toHaveLength(1);
    expect(logged).toContain("Queued for retry on telegram.");
    expect(logged.join("\n")).not.toContain("Sent to");
  });

  // A guard: this passes on today's code too. A failed send the queue did not take keeps its Not sent line.
  it("keeps the Not sent line for a chat send that failed and was not queued", async () => {
    writeChatConfig();
    dispatchOnce.result = {
      event: "escalation",
      results: [{ platform: "telegram", success: false, error: "HTTP 401" }],
      anySuccess: false,
    };
    const { cli } = await load();

    expect(await run(cli, ["-s", "high", "x"])).toBe(0);

    expect(logged).toContain("Not sent: telegram (HTTP 401).");
    expect(logged.join("\n")).not.toContain("Queued for retry");
  });

  // A failed platform is named as not sent even when another platform's message is queued.
  it("names a failed platform as not sent when another platform is queued", async () => {
    writeChatConfig(["telegram", "discord"]);
    dispatchOnce.result = {
      event: "escalation",
      results: [
        { platform: "telegram", success: false, error: "connect ECONNREFUSED", queued: true },
        { platform: "discord", success: false, error: "HTTP 401" },
      ],
      anySuccess: true,
    };
    const { cli } = await load();

    expect(await run(cli, ["-s", "high", "x"])).toBe(0);

    expect(logged).toContain("Queued for retry on telegram. Not sent: discord (HTTP 401).");
  });

  // A queued chat message with a refused key is not repeated by the queue, so its platform is named as not sent.
  it("does not count a queued chat message with a refused key as queued for retry", async () => {
    writeChatConfig();
    dispatchOnce.result = {
      event: "escalation",
      results: [
        {
          platform: "telegram",
          success: false,
          error: "HTTP 401: Unauthorized",
          queued: true,
          retry: { delivered: "no", refusedKey: true },
        },
      ],
      anySuccess: true,
    };
    const { esc, cli } = await load();

    expect(await run(cli, ["-s", "high", "x"])).toBe(0);

    expect(readStore(esc.escalationStorePath())).toHaveLength(1);
    expect(logged).toContain("Not sent: telegram (HTTP 401: Unauthorized).");
    expect(logged.join("\n")).not.toContain("Queued for retry");
  });

  // A guard: a platform that sent directly is named, and the queued one is not added to the Sent line.
  it("keeps the Sent line when a platform sent the message directly", async () => {
    writeChatConfig(["telegram", "discord"]);
    dispatchOnce.result = {
      event: "escalation",
      results: [
        { platform: "telegram", success: false, error: "connect ECONNREFUSED", queued: true },
        { platform: "discord", success: true },
      ],
      anySuccess: true,
    };
    const { cli } = await load();

    expect(await run(cli, ["-s", "high", "x"])).toBe(0);

    expect(logged).toContain("Sent to discord.");
    expect(logged.join("\n")).not.toContain("Not sent");
  });

  // A raise the chat queue took as its only result keeps its new level; the stale line says it is queued, not Raised.
  it("stale does not report a raise as Raised when the queue took it as the only result", async () => {
    writeChatConfig();
    dispatchOnce.result = {
      event: "escalation",
      results: [{ platform: "telegram", success: false, error: "connect ECONNREFUSED", queued: true }],
      anySuccess: true,
    };
    const { esc, cli } = await load();
    const file = esc.escalationStorePath();
    writeStore(file, [
      {
        id: "esc-queued",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "queued",
        created_at: new Date(Date.now() - 5 * HOUR_MS).toISOString(),
        last_escalated_at: new Date(Date.now() - 5 * HOUR_MS).toISOString(),
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);

    expect(await run(cli, ["stale"])).toBe(0);

    expect(readStore(file)[0]).toMatchObject({ severity: "HIGH", reescalation_count: 1 });
    expect(logged.join("\n")).toContain("esc-queued: MEDIUM -> HIGH (re-escalation 1). Queued for retry on telegram.");
    expect(logged.join("\n")).not.toContain("Raised");
  });

  // A raise whose chat message waits for a new key keeps its new level, so the next run does not send another copy; the line
  // names the platform as not sent.
  it("stale keeps a raise at its new level when its chat message waits for a new key, and names it as not sent", async () => {
    writeChatConfig();
    dispatchOnce.result = {
      event: "escalation",
      results: [
        {
          platform: "telegram",
          success: false,
          error: "HTTP 401: Unauthorized",
          queued: true,
          retry: { delivered: "no", refusedKey: true },
        },
      ],
      anySuccess: true,
    };
    const { esc, cli } = await load();
    const file = esc.escalationStorePath();
    writeStore(file, [
      {
        id: "esc-refused",
        severity: "MEDIUM",
        original_severity: "MEDIUM",
        source: "test",
        message: "refused",
        created_at: new Date(Date.now() - 5 * HOUR_MS).toISOString(),
        last_escalated_at: new Date(Date.now() - 5 * HOUR_MS).toISOString(),
        acked_at: null,
        reescalation_count: 0,
        closed_at: null,
      },
    ]);

    expect(await run(cli, ["stale"])).toBe(0);

    expect(readStore(file)[0]).toMatchObject({ severity: "HIGH", reescalation_count: 1 });
    expect(logged.join("\n")).toContain("Not sent: telegram (HTTP 401");
    expect(logged.join("\n")).not.toContain("Raised");
  });
});

describe("escalation settings", () => {
  it("a partial escalation section merges over the defaults and drops unknown routes", async () => {
    writeConfig({ routes: { high: ["webhook", "carrier-pigeon"] }, stale_threshold_minutes: 60 });
    const { esc } = await load();

    const settings = esc.getEscalationSettings();

    expect(settings.routes.HIGH).toEqual(["webhook"]);
    expect(settings.routes.MEDIUM).toEqual(["inbox"]);
    expect(settings.stale_threshold_minutes).toBe(60);
    expect(settings.max_reescalations).toBe(2);
  });
});

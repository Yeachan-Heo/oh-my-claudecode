import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  presenceGateEnabled,
  presenceHint,
  presenceHintCheck,
  presenceProfileForState,
  presenceSkipEvents,
  readPresence,
  runPresenceCommand,
  type PresenceCommandRunner,
} from "../presence.js";

const LINUX = "linux" as const;

describe("readPresence", () => {
  it("reads the idle seconds from OMC_PRESENCE_CMD and classifies them", async () => {
    const env = { OMC_PRESENCE_CMD: "echo 3" };
    expect(await readPresence({ env, platform: LINUX })).toEqual({ state: "active", idleSeconds: 3, source: "cmd" });
    expect(await readPresence({ env: { OMC_PRESENCE_CMD: "echo 900" }, platform: LINUX })).toEqual({
      state: "away",
      idleSeconds: 900,
      source: "cmd",
    });
  });

  it("treats idle time equal to the threshold as away", async () => {
    const env = { OMC_PRESENCE_CMD: "echo 10", OMC_PRESENCE_ACTIVE_SECONDS: "10" };
    expect((await readPresence({ env, platform: LINUX })).state).toBe("away");
    const below = { OMC_PRESENCE_CMD: "echo 9", OMC_PRESENCE_ACTIVE_SECONDS: "10" };
    expect((await readPresence({ env: below, platform: LINUX })).state).toBe("active");
  });

  it("caps the idle time at 30 days", async () => {
    const reading = await readPresence({ env: { OMC_PRESENCE_CMD: "echo 99999999999" }, platform: LINUX });
    expect(reading).toEqual({ state: "away", idleSeconds: 30 * 24 * 60 * 60, source: "cmd" });
  });

  it("falls through to unknown when the command fails or prints no number", async () => {
    expect(await readPresence({ env: { OMC_PRESENCE_CMD: "false" }, platform: LINUX })).toEqual({
      state: "unknown",
      source: "none",
    });
    expect(await readPresence({ env: { OMC_PRESENCE_CMD: "echo soon" }, platform: LINUX })).toEqual({
      state: "unknown",
      source: "none",
    });
  });

  it("reads tmux client activity from the tmux binary on PATH", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-presence-tmux-"));
    const previousPath = process.env.PATH;
    try {
      const argsFile = join(dir, "args.txt");
      writeFileSync(
        join(dir, "tmux"),
        `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nprintf '%s' 1700000000\n`,
      );
      chmodSync(join(dir, "tmux"), 0o755);
      process.env.PATH = `${dir}:${previousPath ?? ""}`;

      const nowMs = 1700000010 * 1000;
      const reading = await readPresence({ env: { TMUX: "/tmp/tmux-1000/default,1,0" }, platform: LINUX, nowMs });

      expect(reading).toEqual({ state: "active", idleSeconds: 10, source: "tmux" });
      expect(readFileSync(argsFile, "utf-8")).toContain("#{client_activity}");
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the macOS HIDIdleTime in nanoseconds", async () => {
    const run: PresenceCommandRunner = async (file, args) => {
      expect(file).toBe("ioreg");
      expect(args).toEqual(["-c", "IOHIDSystem"]);
      return '    |   "HIDIdleTime" = 900000000000\n';
    };
    expect(await readPresence({ env: {}, platform: "darwin", run })).toEqual({
      state: "away",
      idleSeconds: 900,
      source: "ioreg",
    });
  });

  it("reads xprintidle in milliseconds only when DISPLAY is set", async () => {
    const run = vi.fn<PresenceCommandRunner>(async () => "45000\n");
    expect(await readPresence({ env: { DISPLAY: ":0" }, platform: LINUX, run })).toEqual({
      state: "active",
      idleSeconds: 45,
      source: "xprintidle",
    });
    expect(run).toHaveBeenCalledWith("xprintidle", [], expect.anything());

    const headless = vi.fn<PresenceCommandRunner>(async () => "45000\n");
    expect(await readPresence({ env: {}, platform: LINUX, run: headless })).toEqual({
      state: "unknown",
      source: "none",
    });
    expect(headless).not.toHaveBeenCalled();
  });

  it("runs PowerShell by its System32 path when SystemRoot is set", async () => {
    const run = vi.fn<PresenceCommandRunner>(async () => "5000\r\n");
    await readPresence({ env: { SystemRoot: "C:\\Windows" }, platform: "win32", run });
    expect(run.mock.calls[0][0]).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });

  it("reads Windows idle time through PowerShell with an encoded script", async () => {
    const run = vi.fn<PresenceCommandRunner>(async () => "5000\r\n");
    const reading = await readPresence({ env: {}, platform: "win32", run });
    expect(reading).toEqual({ state: "active", idleSeconds: 5, source: "powershell" });

    const [file, args] = run.mock.calls[0];
    expect(file).toBe("powershell");
    expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    expect(Buffer.from(args[3], "base64").toString("utf16le")).toContain("GetLastInputInfo");
  });

  it("moves to the next source after a timeout", async () => {
    const run = vi.fn<PresenceCommandRunner>(async (file) => {
      if (file === "helper") throw new Error("ETIMEDOUT");
      return "45000\n";
    });
    const env = { OMC_PRESENCE_CMD: "helper --idle", DISPLAY: ":0" };
    expect(await readPresence({ env, platform: LINUX, run })).toEqual({
      state: "active",
      idleSeconds: 45,
      source: "xprintidle",
    });
    expect(run).toHaveBeenCalledWith("helper", ["--idle"], expect.objectContaining({ timeoutMs: 2000 }));
  });
});

describe("presence reading budget and record", () => {
  it("gives a source no more than the time left in the shared budget", async () => {
    const run = vi.fn<PresenceCommandRunner>(async () => "3\n");
    await readPresence({ env: { OMC_PRESENCE_CMD: "helper" }, platform: LINUX, run, budgetMs: 1000 });
    const options = run.mock.calls[0][2];
    expect(options.timeoutMs).toBeGreaterThan(0);
    expect(options.timeoutMs).toBeLessThanOrEqual(1000);
  });

  it("rejects a command that outlives its timeout", async () => {
    await expect(
      runPresenceCommand(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200, env: process.env }),
    ).rejects.toThrow();
  });

  it("records a reading that gives no line, so the reuse window starts at this prompt", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "omc-presence-record-"));
    const file = join(stateDir, "presence-s1.json");
    writeFileSync(file, JSON.stringify({ state: "away", readAtMs: 0 }));
    const nowMs = 1_000_000;

    const { line } = await presenceHintCheck({
      stateDir,
      sessionId: "s1",
      env: { OMC_PRESENCE_HINT: "1", OMC_PRESENCE_CMD: "echo 900" },
      platform: LINUX,
      nowMs,
    });

    expect(line).toBe("");
    expect(JSON.parse(readFileSync(file, "utf-8")).readAtMs).toBe(nowMs);
    rmSync(stateDir, { recursive: true, force: true });
  });
});

describe("presence switches", () => {
  it("enables the gate only for OMC_PRESENCE_GATE=1", () => {
    expect(presenceGateEnabled({ OMC_PRESENCE_GATE: "1" })).toBe(true);
    expect(presenceGateEnabled({ OMC_PRESENCE_GATE: "0" })).toBe(false);
    expect(presenceGateEnabled({})).toBe(false);
  });

  it("skips session-idle by default and never skips the blocking events", () => {
    expect([...presenceSkipEvents({})]).toEqual(["session-idle"]);
    expect([
      ...presenceSkipEvents({
        OMC_PRESENCE_SKIP_EVENTS: " session-idle, ask-user-question,approval-request,session-end ",
      }),
    ]).toEqual(["session-idle", "session-end"]);
    expect(presenceSkipEvents({ OMC_PRESENCE_SKIP_EVENTS: "" }).size).toBe(0);
  });

  it("chooses a profile by state only when both profile names are set", () => {
    const both = { OMC_PRESENCE_PROFILE_ACTIVE: "work", OMC_PRESENCE_PROFILE_AWAY: "tel" };
    expect(presenceProfileForState("active", both)).toBe("work");
    expect(presenceProfileForState("away", both)).toBe("tel");
    expect(presenceProfileForState("unknown", both)).toBeUndefined();
    expect(presenceProfileForState("away", { OMC_PRESENCE_PROFILE_AWAY: "tel" })).toBeUndefined();
  });
});

describe("presenceHint", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = join(mkdtempSync(join(tmpdir(), "omc-presence-hint-")), "state");
    mkdirSync(stateDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(join(stateDir, ".."), { recursive: true, force: true });
  });

  const env = (cmd: string) => ({ OMC_PRESENCE_HINT: "1", OMC_PRESENCE_CMD: cmd });

  it("returns nothing while the switch is off", async () => {
    expect(await presenceHint({ stateDir, sessionId: "s1", env: { OMC_PRESENCE_CMD: "echo 900" }, platform: LINUX })).toBe("");
  });

  it("returns the line once per state change, and always when forced", async () => {
    let nowMs = 1_000_000;
    const hint = (cmd: string, force = false) =>
      presenceHint({ stateDir, sessionId: "s1", env: env(cmd), platform: LINUX, force, nowMs });

    expect(await hint("echo 900")).toBe("user_presence=away");
    expect(await hint("echo 900")).toBe("");
    expect(await hint("echo 900", true)).toBe("user_presence=away");
    // The reading is reused for 30 s, so the next change is seen once it is older than that.
    nowMs += 31_000;
    expect(await hint("echo 3")).toBe("user_presence=active");
    expect(await hint("echo 3")).toBe("");
  });

  it("reuses a reading for 30 seconds before asking the source again", async () => {
    const run = vi.fn<PresenceCommandRunner>(async () => "900\n");
    const hint = (nowMs: number) =>
      presenceHint({ stateDir, sessionId: "s2", env: env("echo 900"), platform: LINUX, run, nowMs });

    expect(await hint(1_000_000)).toBe("user_presence=away");
    expect(await hint(1_010_000)).toBe("");
    expect(run).toHaveBeenCalledTimes(1);
    expect(await hint(1_031_000)).toBe("");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("rejects session ids that are not safe file name parts", async () => {
    const result = await presenceHint({
      stateDir,
      sessionId: "../escape",
      env: env("echo 900"),
      platform: LINUX,
    });
    expect(result).toBe("");
  });
});

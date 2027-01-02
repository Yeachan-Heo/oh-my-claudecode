/**
 * The foreground runs of the three background daemons under the service. With OMC_SERVICE=1 a run that finds its daemon
 * already running stops with SERVICE_BUSY_EXIT and prints nothing; without the variable it keeps its message and code 1.
 * The reply listener's claim keeps the saved cursors and gives the listener a new generation. The running daemon is a
 * child process this file starts; the state, PID and record files are real, in a temporary state directory.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SERVICE_BUSY_EXIT } from "../../lib/daemon-code.js";
import { acquireFileLockSync, releaseFileLockSync } from "../../lib/file-lock.js";
import { runDaemonForeground } from "../../features/rate-limit-wait/daemon.js";
import { runForeground } from "../../features/event-watch/daemon.js";
import { eventWatchDaemonFile } from "../../features/event-watch/paths.js";
import type { WatchOptions } from "../../features/event-watch/loop.js";
import * as platform from "../../platform/index.js";
import { getProcessStartIdentitySync } from "../../platform/index.js";
import {
  claimForegroundListener,
  createMinimalDaemonEnv,
  runReplyListenerForeground,
  type ReplyListenerState,
} from "../reply-listener.js";

// The state paths are fixed when the modules are loaded, so the state directory must be set before they are.
const stateHome = await vi.hoisted(async () => {
  const { mkdtempSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-service-foreground-")));
  process.env.OMC_HOME = dir;
  return dir;
});

// A live process that stands for the daemon already running; the records name its PID.
const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
if (live.pid === undefined) throw new Error("the test could not start the process that stands for a running daemon");
const LIVE_PID: number = live.pid;

const STATE_DIR = join(stateHome, "state");
const STATE_FILE = join(STATE_DIR, "reply-listener-state.json");
const PID_FILE = join(STATE_DIR, "reply-listener.pid");
const START_LOCK = join(STATE_DIR, "reply-listener-start.lock");
const RATE_LIMIT_PID_FILE = join(STATE_DIR, "rate-limit-daemon.pid");
const OLD_GENERATION = "generation-of-the-earlier-run";
const OPTIONS: WatchOptions = { gitRepos: [], intervalMs: 60_000, staleMs: 60_000, keywords: [] };

const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;

const silenceConsoleError = () => vi.spyOn(console, "error").mockImplementation(() => {});

/** The state an earlier run left: cursors 41 and 'd9', no running process. */
function writeStoppedState(): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const state: ReplyListenerState = {
    isRunning: false,
    pid: null,
    startedAt: new Date().toISOString(),
    lastPollAt: null,
    telegramLastUpdateId: 41,
    discordLastMessageId: "d9",
    messagesInjected: 0,
    errors: 0,
    generation: OLD_GENERATION,
  };
  writeFileSync(STATE_FILE, JSON.stringify(state));
}

/** The state and PID record of a listener whose process is still running. */
function writeRunningListener(): void {
  mkdirSync(STATE_DIR, { recursive: true });
  const state: ReplyListenerState = {
    isRunning: true,
    pid: LIVE_PID,
    startedAt: new Date().toISOString(),
    lastPollAt: null,
    telegramLastUpdateId: 41,
    discordLastMessageId: "d9",
    messagesInjected: 0,
    errors: 0,
    generation: OLD_GENERATION,
  };
  writeFileSync(STATE_FILE, JSON.stringify(state));
  writeFileSync(PID_FILE, JSON.stringify({ pid: LIVE_PID, generation: OLD_GENERATION }));
}

beforeEach(() => {
  delete process.env.OMC_SERVICE;
  delete process.env.OMC_DAEMON_HANDOFF;
  for (const file of [STATE_FILE, PID_FILE, START_LOCK, RATE_LIMIT_PID_FILE, eventWatchDaemonFile()]) {
    rmSync(file, { force: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.OMC_SERVICE;
});

afterAll(() => {
  live.kill();
  rmSync(stateHome, { recursive: true, force: true });
  delete process.env.OMC_HOME;
});

describe("service busy exit", () => {
  it("is 76, the code the service retries on without counting a failure", () => {
    expect(SERVICE_BUSY_EXIT).toBe(76);
  });
});

describe("claimForegroundListener", () => {
  it("keeps the saved cursors and gives this process a new generation", () => {
    writeStoppedState();

    expect(claimForegroundListener()).toBeNull();

    const state = readJson(STATE_FILE);
    expect(state).toMatchObject({
      isRunning: true,
      pid: process.pid,
      telegramLastUpdateId: 41,
      discordLastMessageId: "d9",
    });
    expect(state.generation).toEqual(expect.any(String));
    expect(state.generation).not.toBe(OLD_GENERATION);
    expect(readJson(PID_FILE)).toMatchObject({ pid: process.pid, generation: state.generation });
    expect(existsSync(START_LOCK)).toBe(false);
  });

  it("records this process's start identity in the PID record and the state when it takes over", () => {
    writeStoppedState();
    const spy = vi.spyOn(platform, "getProcessStartIdentitySync").mockReturnValue("own-start");

    expect(claimForegroundListener()).toBeNull();

    expect(spy).toHaveBeenCalledWith(process.pid);
    const generation = readJson(STATE_FILE).generation;
    expect(readJson(PID_FILE)).toEqual({ pid: process.pid, generation, processStartIdentity: "own-start" });
    expect(readJson(STATE_FILE)).toMatchObject({ processStartIdentity: "own-start" });
  });

  it("writes no start identity when the system does not provide one", () => {
    writeStoppedState();
    vi.spyOn(platform, "getProcessStartIdentitySync").mockReturnValue(null);

    expect(claimForegroundListener()).toBeNull();

    const generation = readJson(STATE_FILE).generation;
    expect(readJson(PID_FILE)).toEqual({ pid: process.pid, generation });
    expect(readJson(STATE_FILE)).not.toHaveProperty("processStartIdentity");
  });

  it("is refused while a listener runs, and changes nothing", () => {
    writeRunningListener();

    expect(claimForegroundListener()).toBe("Reply listener daemon is already running");

    expect(readJson(STATE_FILE)).toMatchObject({ pid: LIVE_PID, generation: OLD_GENERATION });
    expect(readJson(PID_FILE)).toEqual({ pid: LIVE_PID, generation: OLD_GENERATION });
  });

  it("takes over a record whose PID now runs another process", () => {
    writeRunningListener();
    writeFileSync(STATE_FILE, JSON.stringify({ ...readJson(STATE_FILE), processStartIdentity: "not-the-recorded-start" }));

    expect(claimForegroundListener()).toBeNull();

    expect(readJson(STATE_FILE)).toMatchObject({ isRunning: true, pid: process.pid });
    expect(readJson(PID_FILE)).toMatchObject({ pid: process.pid });
  });

  it("is refused while the recorded start identity is the one of the live process", () => {
    writeRunningListener();
    const identity = getProcessStartIdentitySync(LIVE_PID);
    writeFileSync(STATE_FILE, JSON.stringify({ ...readJson(STATE_FILE), processStartIdentity: identity ?? undefined }));

    expect(claimForegroundListener()).toBe("Reply listener daemon is already running");

    expect(readJson(PID_FILE)).toEqual({ pid: LIVE_PID, generation: OLD_GENERATION });
  });

  it("is refused while a start holds the start lock", () => {
    writeStoppedState();
    const held = acquireFileLockSync(START_LOCK, { staleLockMs: 0, incompleteGraceMs: 30_000 });
    if (held === null) throw new Error("the test could not take the start lock");

    try {
      expect(claimForegroundListener()).toBe("Reply listener is being replaced");
    } finally {
      releaseFileLockSync(held);
    }

    expect(readJson(STATE_FILE)).toMatchObject({ isRunning: false, generation: OLD_GENERATION });
    expect(existsSync(PID_FILE)).toBe(false);
  });
});

describe("runReplyListenerForeground", () => {
  it("with OMC_SERVICE=1 and a running listener stops with 76, prints nothing and leaves the listener", async () => {
    process.env.OMC_SERVICE = "1";
    writeRunningListener();
    const consoleError = silenceConsoleError();

    await expect(runReplyListenerForeground()).resolves.toBe(SERVICE_BUSY_EXIT);

    expect(consoleError).not.toHaveBeenCalled();
    expect(readJson(STATE_FILE)).toMatchObject({ pid: LIVE_PID, generation: OLD_GENERATION });
  });

  it("without OMC_SERVICE prints the refusal and stops with 1", async () => {
    writeRunningListener();
    const consoleError = silenceConsoleError();

    await expect(runReplyListenerForeground()).resolves.toBe(1);

    expect(consoleError).toHaveBeenCalledWith("Reply listener daemon is already running");
  });
});

describe("wait daemon foreground run", () => {
  beforeEach(() => {
    mkdirSync(dirname(RATE_LIMIT_PID_FILE), { recursive: true });
    writeFileSync(RATE_LIMIT_PID_FILE, String(LIVE_PID));
    vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
      throw new Error(`exit ${code}`);
    });
  });

  it("with OMC_SERVICE=1 exits with 76 and prints nothing", async () => {
    process.env.OMC_SERVICE = "1";
    const consoleError = silenceConsoleError();

    await expect(runDaemonForeground()).rejects.toThrow("exit 76");

    expect(consoleError).not.toHaveBeenCalled();
  });

  it("without OMC_SERVICE prints the refusal and exits with 1", async () => {
    const consoleError = silenceConsoleError();

    await expect(runDaemonForeground()).rejects.toThrow("exit 1");

    expect(consoleError).toHaveBeenCalledWith('Daemon is already running. Use "omc wait daemon stop" first.');
  });
});

describe("createMinimalDaemonEnv service markers", () => {
  it("passes none of the service markers, so a listener started from here is not a service run", () => {
    const names = ["OMC_SERVICE", "OMC_SERVICE_NAME", "OMC_SERVICE_LAUNCHER"] as const;
    const saved = names.map((name) => [name, process.env[name]] as const);
    process.env.OMC_SERVICE = "1";
    process.env.OMC_SERVICE_NAME = "omc";
    process.env.OMC_SERVICE_LAUNCHER = "/launcher.js";
    try {
      const env = createMinimalDaemonEnv();
      for (const name of names) expect(env).not.toHaveProperty(name);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("event-watch foreground run", () => {
  beforeEach(() => {
    mkdirSync(dirname(eventWatchDaemonFile()), { recursive: true });
    writeFileSync(eventWatchDaemonFile(), JSON.stringify({ pid: LIVE_PID, startedAt: new Date().toISOString() }));
  });

  it("with OMC_SERVICE=1 returns 76 and prints nothing", async () => {
    process.env.OMC_SERVICE = "1";
    const consoleError = silenceConsoleError();

    await expect(runForeground(OPTIONS)).resolves.toBe(SERVICE_BUSY_EXIT);

    expect(consoleError).not.toHaveBeenCalled();
  });

  it("without OMC_SERVICE prints the refusal and returns 1", async () => {
    const consoleError = silenceConsoleError();

    await expect(runForeground(OPTIONS)).resolves.toBe(1);

    expect(consoleError).toHaveBeenCalledWith("event-watch is already running");
  });
});

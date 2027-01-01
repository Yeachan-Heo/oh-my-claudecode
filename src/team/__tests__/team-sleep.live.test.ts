import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { captureTmuxServerIdentity } from "../tmux-session.js";
import { absPath, TeamPaths } from "../state-paths.js";
import { sleepTeam } from "../team-sleep.js";
import type { TeamConfig, TmuxServerIdentity, WorkerInfo } from "../types.js";

const execFileAsync = promisify(execFile);

// tmux is found the same way kill-pane-tree.live.test.ts finds it.
const TMUX_PATH = process.platform === "win32" ? "" : spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
const HAS_TMUX = TMUX_PATH !== "" && spawnSync(TMUX_PATH, ["-V"]).status === 0;
// Without tmux the suite is skipped, except on Linux CI, where a missing tmux fails it.
const RUNS = process.platform !== "win32" && (HAS_TMUX || (process.platform === "linux" && process.env.GITHUB_ACTIONS === "true"));

// Digits only: the tag is the fractional part of the sleep arguments, and every process of this run has it in its command line.
const TAG = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
// The server is private to this test process; no other server of the machine is addressed.
const SERVER = `omc-sleep-${process.pid}`;
const SESSION = "omc-sleep";
const TEAM = "sleep-team";
const INSTANCE = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const LAUNCH_NONCE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const TIMEOUT = 30_000;

const CHILD_SOURCE = "setInterval(() => {}, 1000);\n";
// Starts a detached child (its own session), writes both PIDs, and stays alive only in the "stay" mode.
const PARENT_SOURCE = `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const [pidFile, child, mode] = process.argv.slice(2);
const detached = spawn(process.execPath, [child], { detached: true, stdio: "ignore" });
detached.unref();
writeFileSync(pidFile, JSON.stringify({ parent: process.pid, child: detached.pid }));
if (mode === "stay") setInterval(() => {}, 1000);
`;

// The retirement is faked: it runs the read the caller passes before the provider is ended, then the cleanup, as the real one does.
// Everything else of the sleep runs for real: the tree read, the signals and the closing of the pane.
vi.mock("../worker-launch-ack.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worker-launch-ack.js")>();
  return {
    ...actual,
    retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (
      _attempt: unknown,
      _reason: string,
      cleanup: () => Promise<boolean>,
      beforeProviderTermination?: (persisted?: unknown) => Promise<unknown>,
    ) => {
      try {
        await beforeProviderTermination?.();
      } catch {
        // The real retirement ignores a failed read: it changes nothing about the provider.
      }
      return cleanup();
    }),
    // The provider of the worker is taken as exited: the pane it ran in is the only thing this test checks.
    observeWorkerLaunchProvider: vi.fn(async () => "dead"),
  };
});

vi.mock("../runtime-checkpoint.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runtime-checkpoint.js")>()),
  // No restore point is written for this test, so the stop does not depend on one.
  ensureRuntimeCheckpoints: vi.fn(async () => []),
}));

vi.mock("../worker-conversation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../worker-conversation.js")>()),
  // The worker has no conversation to resume, so the sleep records it as not resumable.
  resolveWorkerConversation: vi.fn(async () => null),
}));

type Proc = { pid: number; stat: string; args: string };

let dir = "";
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousStateDir: string | undefined;
let leader = "";
let helper = "";
let leaderSleep = 0;
let identity: TmuxServerIdentity | undefined;

const configPath = (): string => absPath(dir, TeamPaths.config(TEAM));

function tmuxEnv(): NodeJS.ProcessEnv {
  // A developer may run this inside a tmux pane; the private server must not see that session.
  const env = { ...process.env };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

async function tmux(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(TMUX_PATH, ["-L", SERVER, ...args], { env: tmuxEnv(), timeout: 5_000 });
  return stdout.trim();
}

async function killServer(): Promise<void> {
  // Only this test's own socket name is passed, so no other tmux server is touched.
  await execFileAsync(TMUX_PATH, ["-L", SERVER, "kill-server"], { env: tmuxEnv(), timeout: 5_000 }).catch(() => undefined);
}

async function processes(): Promise<Proc[]> {
  const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,stat=,args="], { timeout: 5_000 });
  const rows: Proc[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+\d+\s+(\S+)\s+(.*)$/);
    if (match) rows.push({ pid: Number(match[1]), stat: match[2], args: match[3] });
  }
  return rows;
}

/** A zombie has ended; it does not count as running. */
async function isLive(pid: number): Promise<boolean> {
  return (await processes()).some((p) => p.pid === pid && !p.stat.startsWith("Z"));
}

async function pidOf(args: string): Promise<number | undefined> {
  return (await processes()).find((p) => p.args === args && !p.stat.startsWith("Z"))?.pid;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPid(args: string): Promise<number> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const pid = await pidOf(args);
    if (pid !== undefined) return pid;
    if (Date.now() > deadline) throw new Error(`no process runs "${args}"`);
    await sleep(50);
  }
}

async function endsWithin(pid: number): Promise<boolean> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (!(await isLive(pid))) return true;
    await sleep(50);
  }
  return false;
}

async function readChildPids(file: string): Promise<{ parent: number; child: number }> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as { parent: number; child: number };
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
    await sleep(50);
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function parentCommand(pidFile: string, mode: "stay" | "exit"): string {
  return [
    shellQuote(process.execPath),
    shellQuote(join(dir, `parent-${TAG}.mjs`)),
    shellQuote(pidFile),
    shellQuote(join(dir, `child-${TAG}.mjs`)),
    mode,
  ].join(" ");
}

function setKillPaneTree(value: string | undefined): void {
  if (value === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
  else process.env.OMC_TEAM_KILL_PANE_TREE = value;
}

async function splitHelper(command: string): Promise<void> {
  helper = await tmux(["split-window", "-h", "-P", "-F", "#{pane_id}", "-t", leader, command]);
}

async function expectHelperGone(): Promise<void> {
  expect((await tmux(["list-panes", "-a", "-F", "#{pane_id}"])).split("\n")).not.toContain(helper);
}

async function expectLeaderSleeps(): Promise<void> {
  expect(await isLive(leaderSleep)).toBe(true);
}

function worker(name: string, paneId: string): WorkerInfo {
  return {
    name,
    index: Number(name.slice(-1)),
    role: "executor",
    assigned_tasks: [],
    worker_cli: "claude",
    launch_attempt_id: ATTEMPT_ID,
    pane_id: paneId,
  };
}

function baseConfig(): TeamConfig {
  return {
    name: TEAM,
    instance_id: INSTANCE,
    tmux_server_identity: identity,
    lifecycle_state: "active",
    task: "team sleep live test",
    agent_type: "claude",
    worker_launch_mode: "interactive",
    worker_count: 1,
    max_workers: 20,
    workers: [worker("worker-1", helper)],
    created_at: "2026-12-31T00:00:00.000Z",
    tmux_session: SESSION,
    leader_session_id: "session-1",
    next_task_id: 1,
    leader_pane_id: leader,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
  };
}

/** The launch identity a worker's launch writes; the loader reads it as the proof of the launch the worker names. */
function writeLaunchIdentity(workerName: string, paneId: string): void {
  const path = absPath(dir, TeamPaths.workerLaunchExpected(TEAM, workerName, ATTEMPT_ID));
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify({
    schema_version: 1,
    attempt_id: ATTEMPT_ID,
    nonce: LAUNCH_NONCE,
    instance_id: INSTANCE,
    team_name: TEAM,
    worker_name: workerName,
    pane_id: paneId,
    provider: "claude",
    created_at: new Date().toISOString(),
  }));
}

function writeConfig(config: TeamConfig): void {
  mkdirSync(join(configPath(), ".."), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config));
  for (const w of config.workers) {
    if (w.pane_id && w.launch_attempt_id) writeLaunchIdentity(w.name, w.pane_id);
  }
}

function readConfigFile(): TeamConfig {
  return JSON.parse(readFileSync(configPath(), "utf8")) as TeamConfig;
}

beforeAll(() => {
  if (!HAS_TMUX) throw new Error("tmux is not installed on this CI runner");
});

beforeEach(async () => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-sleep-live-")));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  delete process.env.OMC_STATE_DIR;
  writeFileSync(join(dir, `child-${TAG}.mjs`), CHILD_SOURCE);
  writeFileSync(join(dir, `parent-${TAG}.mjs`), PARENT_SOURCE);
  await killServer();
  leader = await tmux([
    "new-session", "-d", "-s", SESSION, "-x", "160", "-y", "40",
    "-P", "-F", "#{pane_id}", `exec sleep 600.${TAG}`,
  ]);
  const socketPath = await tmux(["display-message", "-p", "-t", leader, "#{socket_path}"]);
  identity = (await captureTmuxServerIdentity(socketPath)) ?? undefined;
  if (!identity) throw new Error("the tmux server identity could not be captured");
  leaderSleep = await waitForPid(`sleep 600.${TAG}`);
});

afterEach(async () => {
  delete process.env.OMC_TEAM_KILL_PANE_TREE;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousStateDir;
  try {
    await killServer();
    // Only processes whose command line carries this run's tag: the server is already gone, so nothing else is matched.
    for (const p of await processes()) {
      if (p.pid === process.pid || !p.args.includes(TAG)) continue;
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        /* already exited */
      }
    }
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!RUNS)("sleepTeam on a real tmux server", () => {
  it.each([
    { label: "with OMC_TEAM_KILL_PANE_TREE=1", flag: "1", childEnds: true },
    { label: "with OMC_TEAM_KILL_PANE_TREE=0", flag: "0", childEnds: false },
  ])("puts an idle team to sleep $label, and the leader window keeps running", async ({ flag, childEnds }) => {
    setKillPaneTree(flag);
    const pidFile = join(dir, `pids-${TAG}.json`);
    await splitHelper(parentCommand(pidFile, "stay"));
    const { child } = await readChildPids(pidFile);
    expect(await isLive(child)).toBe(true);
    writeConfig(baseConfig());

    const result = await sleepTeam(TEAM, dir, { instanceId: INSTANCE, reason: "user" });

    expect(result).toEqual({
      outcome: "asleep",
      workers: [{ name: "worker-1", stopped: true, resumable: false }],
    });
    const config = readConfigFile();
    expect(config.sleep?.phase).toBe("asleep");
    expect(config.workers[0]).not.toHaveProperty("pane_id");
    expect(config.workers[0]!.parked).toMatchObject({ pane_id: helper, reason: "sleep", conversation: null });
    await expectHelperGone();
    await expectLeaderSleeps();
    if (childEnds) expect(await endsWithin(child)).toBe(true);
    else expect(await isLive(child)).toBe(true);
  }, TIMEOUT);
});

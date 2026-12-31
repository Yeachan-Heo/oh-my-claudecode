import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  captureTmuxServerIdentity,
  killOwnedWorkerPane,
  type WorkerPaneOwnership,
} from "../tmux-session.js";
import type { TmuxServerIdentity } from "../types.js";

const execFileAsync = promisify(execFile);

// tmux is found the same way record-pane-frames.test.ts finds it.
const TMUX_PATH = process.platform === "win32" ? "" : spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
const HAS_TMUX = TMUX_PATH !== "" && spawnSync(TMUX_PATH, ["-V"]).status === 0;
// Without tmux the suite is skipped, except on Linux CI, where a missing tmux fails it.
const RUNS = process.platform !== "win32" && (HAS_TMUX || (process.platform === "linux" && process.env.GITHUB_ACTIONS === "true"));

// Digits only: the tag is the fractional part of the sleep arguments, and every process of this run has it in its command line.
const TAG = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
// A background sleep that ignores SIGHUP, so the pane's close does not end it and only the tree kill can. The shell then execs a
// second sleep once the first has ended, so the pane root stays alive and kill-pane still finds the pane.
const BACKGROUND_SLEEP_PANE = `nohup sleep 601.${TAG} >/dev/null 2>&1 & wait; exec sleep 603.${TAG}`;
// The server is private to this test process; no other server of the machine is addressed.
const SERVER = `omc-tree-${process.pid}`;
const SESSION = "omc-tree";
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

type Proc = { pid: number; stat: string; args: string };

let dir = "";
let leader = "";
let helper = "";
let leaderSleep = 0;
let identity: TmuxServerIdentity | undefined;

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

function workerOwnership(): WorkerPaneOwnership {
  if (!identity) throw new Error("the tmux server identity was not captured");
  return {
    provider: "tmux",
    providerTarget: SESSION,
    paneId: helper,
    splitTarget: leader,
    leaderPaneId: leader,
    reservedPaneIds: [],
    source: "split",
    tmuxServerIdentity: identity,
  };
}

async function expectHelperGone(): Promise<void> {
  expect((await tmux(["list-panes", "-a", "-F", "#{pane_id}"])).split("\n")).not.toContain(helper);
}

async function expectLeaderSleeps(): Promise<void> {
  expect(await isLive(leaderSleep)).toBe(true);
}

describe.skipIf(!RUNS)("the process tree of a worker pane on a real tmux server", () => {
  beforeAll(() => {
    if (!HAS_TMUX) throw new Error("tmux is not installed on this CI runner");
  });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "omc-tree-live-"));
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

  it.each([
    { label: "ends it with OMC_TEAM_KILL_PANE_TREE=1", flag: "1", survives: false },
    { label: "keeps it without OMC_TEAM_KILL_PANE_TREE", flag: undefined, survives: true },
  ])("a detached session whose parent still runs in the pane $label", async ({ flag, survives }) => {
    setKillPaneTree(flag);
    const pidFile = join(dir, `pids-${TAG}.json`);
    await splitHelper(parentCommand(pidFile, "stay"));
    const { parent, child } = await readChildPids(pidFile);
    expect(await isLive(parent)).toBe(true);
    expect(await isLive(child)).toBe(true);

    await killOwnedWorkerPane(workerOwnership());

    await expectHelperGone();
    await expectLeaderSleeps();
    if (survives) expect(await isLive(child)).toBe(true);
    else expect(await endsWithin(child)).toBe(true);
  }, TIMEOUT);

  it.each([
    { label: "with OMC_TEAM_KILL_PANE_TREE=1", flag: "1" },
    { label: "without OMC_TEAM_KILL_PANE_TREE", flag: undefined },
  ])("a detached session whose parent ended before the read stays alive $label", async ({ flag }) => {
    setKillPaneTree(flag);
    const pidFile = join(dir, `pids-${TAG}.json`);
    await splitHelper(`${parentCommand(pidFile, "exit")}; exec sleep 602.${TAG}`);
    const { parent, child } = await readChildPids(pidFile);
    // The shell runs `exec sleep` only after the parent has ended, so the pane has no descendant but the detached session.
    await waitForPid(`sleep 602.${TAG}`);
    expect(await endsWithin(parent)).toBe(true);
    expect(await isLive(child)).toBe(true);

    await killOwnedWorkerPane(workerOwnership());

    await expectHelperGone();
    await expectLeaderSleeps();
    expect(await isLive(child)).toBe(true);
  }, TIMEOUT);

  it("ends a plain background sleep of the worker pane with OMC_TEAM_KILL_PANE_TREE=1", async () => {
    setKillPaneTree("1");
    await splitHelper(BACKGROUND_SLEEP_PANE);
    const background = await waitForPid(`sleep 601.${TAG}`);

    await killOwnedWorkerPane(workerOwnership());

    await expectHelperGone();
    expect(await endsWithin(background)).toBe(true);
    await expectLeaderSleeps();
  }, TIMEOUT);

  it.each([
    { label: "with OMC_TEAM_KILL_PANE_TREE=1", flag: "1" },
    { label: "without OMC_TEAM_KILL_PANE_TREE", flag: undefined },
  ])("keeps a sleep of the leader pane $label", async ({ flag }) => {
    setKillPaneTree(flag);
    await splitHelper(BACKGROUND_SLEEP_PANE);
    await waitForPid(`sleep 601.${TAG}`);

    await killOwnedWorkerPane(workerOwnership());

    await expectHelperGone();
    await expectLeaderSleeps();
  }, TIMEOUT);
});

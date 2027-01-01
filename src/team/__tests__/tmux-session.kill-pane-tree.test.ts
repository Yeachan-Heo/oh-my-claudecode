import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

const tmuxUtilsMocks = vi.hoisted(() => ({
  tmuxExec: vi.fn(),
  tmuxExecAsync: vi.fn(),
  tmuxShell: vi.fn(),
  tmuxCmdAsync: vi.fn(),
}));

vi.mock("../../cli/tmux-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../cli/tmux-utils.js")>()),
  tmuxExec: tmuxUtilsMocks.tmuxExec,
  tmuxExecAsync: tmuxUtilsMocks.tmuxExecAsync,
  tmuxShell: tmuxUtilsMocks.tmuxShell,
  tmuxCmdAsync: tmuxUtilsMocks.tmuxCmdAsync,
}));

// Defaults to the real check; the warning tests replace it so that no real PID decides their result.
const processUtilsMocks = vi.hoisted(() => ({
  hasProcessEnded: null as ((pid: number) => boolean) | null,
}));

vi.mock("../../platform/process-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../platform/process-utils.js")>();
  return {
    ...original,
    hasProcessEnded: (pid: number) => (processUtilsMocks.hasProcessEnded ?? original.hasProcessEnded)(pid),
  };
});

import {
  capturePaneProcessTree,
  killOwnedWorkerPane,
  terminatePaneProcessTree,
  warnPaneTreeSurvivors,
  type PaneProcessTree,
  type PaneProcessTreeDependencies,
  type WorkerPaneOwnership,
} from "../tmux-session.js";
import { currentStrictProcessStartIdentity } from "../team-owner-epoch.js";

// The capture-then-terminate sequence the production callers in scaling.ts run.
async function captureThenTerminatePaneTree(
  identity: Parameters<typeof capturePaneProcessTree>[0],
  paneId: string,
  dependencies: PaneProcessTreeDependencies = {},
): Promise<void> {
  await terminatePaneProcessTree(
    await capturePaneProcessTree(identity, paneId, dependencies),
    dependencies,
  );
}

const execFileAsync = promisify(execFile);

// Digits only: the fixture encodes this tag as the fractional part of a sleep argument.
const TAG = `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
const IDENTITY = {
  socket_path: "/tmp/omc-kill-pane-tree-test.sock",
  server_pid: 1,
  process_started_at: "kill-pane-tree-test",
};

const spawned: ChildProcess[] = [];

/**
 * Stands in for the tmux pane: the mocked guarded query answers `#{pane_pid} #{pane_dead}` with this PID and a live pane. `afterwards`
 * are the answers to the queries after the first (the last one repeats): another PID, or a dead pane. Without it the pane stays alive
 * on the same PID.
 */
function mockPanePid(panePid: number, ...afterwards: Array<{ pid: number; dead?: boolean }>): void {
  let queries = 0;
  tmuxUtilsMocks.tmuxCmdAsync.mockImplementation(async (args: string[]) => {
    const marker = args.join(" ").match(/OMC_TMUX_GUARD_OK_[A-Za-z0-9_]+/)?.[0];
    if (!marker) return { stdout: "", stderr: "" };
    const answer =
      queries === 0 || afterwards.length === 0
        ? { pid: panePid, dead: false }
        : afterwards[Math.min(queries - 1, afterwards.length - 1)]!;
    queries += 1;
    return { stdout: `${answer.pid} ${answer.dead ? 1 : 0}\n${marker}\n`, stderr: "" };
  });
}

/** Starts a pane root process; the root is `sh`, and `script` runs inside it. */
function startPane(script: string): ChildProcess {
  const child = spawn("sh", ["-c", script], { stdio: "ignore" });
  spawned.push(child);
  return child;
}

async function listProcesses(): Promise<Array<{ pid: number; ppid: number; args: string }>> {
  const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,args="], { timeout: 5_000 });
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] }));
}

/** Sleep processes started by this test: the whole command line is `sleep <secs>.<TAG>`. */
async function taggedSleeps(secs: string): Promise<Array<{ pid: number; ppid: number; args: string }>> {
  const re = new RegExp(`^sleep ${secs}\\.${TAG}$`);
  return (await listProcesses()).filter((p) => re.test(p.args));
}

/** Kills every process of this run (fixture shells and their sleeps) by PID, from the process table. */
async function killTagged(): Promise<void> {
  for (const p of (await listProcesses()).filter((x) => x.args.includes(TAG))) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
      /* already exited */
    }
  }
}

async function waitForTaggedSleeps(secs: string, count: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if ((await taggedSleeps(secs)).length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`fixture processes sleep ${secs}.${TAG} did not start`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

beforeEach(() => {
  tmuxUtilsMocks.tmuxCmdAsync.mockReset();
  tmuxUtilsMocks.tmuxExecAsync.mockReset();
  delete process.env.OMC_TEAM_KILL_PANE_TREE;
});

afterEach(async () => {
  delete process.env.OMC_TEAM_KILL_PANE_TREE;
  vi.restoreAllMocks();
  for (const child of spawned.splice(0)) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already exited */
    }
  }
  await killTagged();
});

afterAll(async () => {
  await killTagged();
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect((await listProcesses()).filter((p) => p.args.includes(TAG)).map((p) => p.pid)).toEqual([]);
});

describe("captureThenTerminatePaneTree (opt-in OMC_TEAM_KILL_PANE_TREE=1)", () => {
  it("does nothing without the variable: no tmux query and descendants keep running", async () => {
    const pane = startPane(`sh -c 'sleep 240.${TAG}' & sleep 241.${TAG} & wait`);
    await waitForTaggedSleeps("240", 1);
    await waitForTaggedSleeps("241", 1);
    mockPanePid(pane.pid!);

    await captureThenTerminatePaneTree(IDENTITY, "%7");

    expect(tmuxUtilsMocks.tmuxCmdAsync).not.toHaveBeenCalled();
    expect((await taggedSleeps("240")).length).toBe(1);
    expect((await taggedSleeps("241")).length).toBe(1);
  });

  it("with the variable set: terminates all descendants, including grandchildren, and leaves the pane root", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    const pane = startPane(`sh -c 'sleep 240.${TAG}' & sleep 241.${TAG} & wait`);
    await waitForTaggedSleeps("240", 1);
    await waitForTaggedSleeps("241", 1);
    mockPanePid(pane.pid!);
    const killSpy = vi.spyOn(process, "kill");

    await captureThenTerminatePaneTree(IDENTITY, "%7");

    expect((await taggedSleeps("240")).length).toBe(0);
    expect((await taggedSleeps("241")).length).toBe(0);
    expect(killSpy.mock.calls.some(([pid]) => pid === pane.pid)).toBe(false);
  });

  it("returns without waiting when the pane root has no descendants", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    const pane = startPane(`exec sleep 240.${TAG}`);
    await waitForTaggedSleeps("240", 1);
    mockPanePid(pane.pid!);

    const started = Date.now();
    await captureThenTerminatePaneTree(IDENTITY, "%7");

    expect(Date.now() - started).toBeLessThan(1_500);
    expect(isAlive(pane.pid!)).toBe(true);
  });

  it.skipIf(currentStrictProcessStartIdentity(process.pid) === null)(
    "with the variable set: SIGKILLs a descendant that ignores SIGTERM, using the default identity reader",
    async () => {
      process.env.OMC_TEAM_KILL_PANE_TREE = "1";
      // The child shell ignores SIGTERM and `exec` keeps that disposition, so the sleep survives SIGTERM.
      // The root execs a longer sleep so it outlives its child, which is killed during the test.
      const pane = startPane(`sh -c 'trap "" TERM; exec sleep 240.${TAG}' & exec sleep 243.${TAG}`);
      await waitForTaggedSleeps("240", 1);
      mockPanePid(pane.pid!);

      await captureThenTerminatePaneTree(IDENTITY, "%7");

      expect((await taggedSleeps("240")).length).toBe(0);
      expect(isAlive(pane.pid!)).toBe(true);
    },
    30_000,
  );

  it("never signals its own process when the reported pane PID is this process", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    const killSpy = vi.spyOn(process, "kill");
    mockPanePid(process.pid);

    await captureThenTerminatePaneTree(IDENTITY, "%7");

    expect(killSpy).not.toHaveBeenCalled();
  });

  it("does nothing when the guarded tmux read is not executed", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    const pane = startPane(`sh -c 'sleep 240.${TAG}' & wait`);
    await waitForTaggedSleeps("240", 1);
    tmuxUtilsMocks.tmuxCmdAsync.mockResolvedValue({ stdout: "", stderr: "tmux_server_unavailable" });

    await captureThenTerminatePaneTree(IDENTITY, "%7");

    expect((await taggedSleeps("240")).length).toBe(1);
    expect(isAlive(pane.pid!)).toBe(true);
  });
});

describe("captureThenTerminatePaneTree with a pane root that is not the one it read (real processes)", () => {
  it("signals nothing when the pane is dead at the second read: the descendants keep running and the root is not touched", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    const pane = startPane(`sh -c 'sleep 240.${TAG}' & sleep 241.${TAG} & wait`);
    await waitForTaggedSleeps("240", 1);
    await waitForTaggedSleeps("241", 1);
    mockPanePid(pane.pid!, { pid: pane.pid!, dead: true });
    const killSpy = vi.spyOn(process, "kill");

    await captureThenTerminatePaneTree(IDENTITY, "%7");

    expect((await taggedSleeps("240")).length).toBe(1);
    expect((await taggedSleeps("241")).length).toBe(1);
    expect(killSpy.mock.calls.filter(([, signal]) => signal === "SIGTERM" || signal === "SIGKILL")).toEqual([]);
    expect(isAlive(pane.pid!)).toBe(true);
  });
});

describe("captureThenTerminatePaneTree SIGKILL identity check (injected dependencies, no real signals)", () => {
  const FAKE_PANE_PID = 4_000_000;
  const CHILD = 4_000_001;
  const GRANDCHILD = 4_000_002;
  const sleepArgs: number[] = [];
  // How many waits had been taken when each SIGKILL was sent.
  const sleepsAtKill: number[] = [];

  /** Runs the tree kill against a fake process table; every signal goes to the recorder. */
  async function run(options: {
    identityAfterTerm: (pid: number) => string | null;
    aliveAfterTerm?: (pid: number) => boolean;
  }): Promise<Array<[number, NodeJS.Signals | 0]>> {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    mockPanePid(FAKE_PANE_PID);
    const calls: Array<[number, NodeJS.Signals | 0]> = [];
    sleepArgs.length = 0;
    sleepsAtKill.length = 0;
    const termed = new Set<number>();
    let waited = false;
    await captureThenTerminatePaneTree(IDENTITY, "%7", {
      readProcessRecords: async () =>
        new Map([
          [CHILD, { ppid: FAKE_PANE_PID }],
          [GRANDCHILD, { ppid: CHILD }],
        ]),
      processIdentity: (pid) => (waited ? options.identityAfterTerm(pid) : `start-${pid}`),
      hasEnded: (pid) => termed.has(pid) && !(options.aliveAfterTerm?.(pid) ?? true),
      killProcess: (pid, signal) => {
        calls.push([pid, signal]);
        if (signal === "SIGTERM") termed.add(pid);
        if (signal === "SIGKILL") sleepsAtKill.push(sleepArgs.length);
      },
      sleep: async (ms) => {
        sleepArgs.push(ms);
        waited = true;
      },
    });
    return calls;
  }

  const sigkills = (calls: Array<[number, NodeJS.Signals | 0]>): number[] =>
    calls.filter(([, signal]) => signal === "SIGKILL").map(([pid]) => pid);

  it("sends SIGKILL to a survivor whose start identity is unchanged", async () => {
    const calls = await run({ identityAfterTerm: (pid) => `start-${pid}` });

    expect(calls.filter(([, signal]) => signal === "SIGTERM").map(([pid]) => pid)).toEqual([GRANDCHILD, CHILD]);
    expect(sigkills(calls)).toEqual([GRANDCHILD, CHILD]);
    expect(calls.some(([pid]) => pid === FAKE_PANE_PID)).toBe(false);
  });

  it("checks 40 times after SIGTERM and 20 times after SIGKILL, 50 ms apart, when the survivors never end", async () => {
    await run({ identityAfterTerm: (pid) => `start-${pid}` });

    expect(sleepArgs).toEqual(Array(60).fill(50));
    expect(sleepsAtKill).toEqual([40, 40]);
  });

  it("does not wait when the pane root has no descendants", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    mockPanePid(FAKE_PANE_PID);
    const calls: Array<[number, NodeJS.Signals | 0]> = [];
    const waits: number[] = [];

    await captureThenTerminatePaneTree(IDENTITY, "%7", {
      readProcessRecords: async () => new Map(),
      processIdentity: (pid) => (pid === FAKE_PANE_PID ? "root-incarnation" : null),
      killProcess: (pid, signal) => {
        calls.push([pid, signal]);
      },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });

    expect(calls).toEqual([]);
    expect(waits).toEqual([]);
  });

  it("sends no SIGKILL when the start identity throws after the wait", async () => {
    const calls = await run({
      identityAfterTerm: () => {
        throw new Error("identity unreadable");
      },
    });

    expect(calls.filter(([, signal]) => signal === "SIGTERM").map(([pid]) => pid)).toEqual([GRANDCHILD, CHILD]);
    expect(sigkills(calls)).toEqual([]);
  });

  it("does not send SIGKILL to a PID that was reused by a different process", async () => {
    const calls = await run({
      identityAfterTerm: (pid) => (pid === CHILD ? "start-of-an-unrelated-process" : `start-${pid}`),
    });

    expect(sigkills(calls)).toEqual([GRANDCHILD]);
  });

  it("does not send SIGKILL to a PID that is no longer alive", async () => {
    const calls = await run({
      identityAfterTerm: (pid) => `start-${pid}`,
      aliveAfterTerm: (pid) => pid !== GRANDCHILD,
    });

    expect(sigkills(calls)).toEqual([CHILD]);
  });

  it("skips a PID whose start identity cannot be read after the wait", async () => {
    const calls = await run({ identityAfterTerm: () => null });

    expect(sigkills(calls)).toEqual([]);
  });

  it("signals nothing for a PID whose start identity could not be read when the tree was read", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    mockPanePid(FAKE_PANE_PID);
    const calls: Array<[number, NodeJS.Signals | 0]> = [];
    const waits: number[] = [];

    await captureThenTerminatePaneTree(IDENTITY, "%7", {
      readProcessRecords: async () => new Map([[CHILD, { ppid: FAKE_PANE_PID }]]),
      processIdentity: (pid) => (pid === FAKE_PANE_PID ? "root-incarnation" : null),
      hasEnded: () => false,
      killProcess: (pid, signal) => {
        calls.push([pid, signal]);
      },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });

    expect(calls).toEqual([]);
    expect(waits).toEqual([]);
  });
});

describe("pane process tree captured first and terminated later (injected dependencies, no real signals)", () => {
  const FAKE_PANE_PID = 4_000_000;
  const CHILD = 4_000_001;
  const GRANDCHILD = 4_000_002;
  const records = async () =>
    new Map([
      [CHILD, { ppid: FAKE_PANE_PID }],
      [GRANDCHILD, { ppid: CHILD }],
    ]);

  it("without the variable the capture is null and reads neither tmux nor the process table", async () => {
    const readProcessRecords = vi.fn(records);
    mockPanePid(FAKE_PANE_PID);

    await expect(capturePaneProcessTree(IDENTITY, "%7", { readProcessRecords })).resolves.toBeNull();

    expect(tmuxUtilsMocks.tmuxCmdAsync).not.toHaveBeenCalled();
    expect(readProcessRecords).not.toHaveBeenCalled();
  });

  it("the capture records the descendants breadth first with their start identities and signals nothing", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    mockPanePid(FAKE_PANE_PID);
    const killProcess = vi.fn();

    const tree = await capturePaneProcessTree(IDENTITY, "%7", {
      readProcessRecords: records,
      processIdentity: (pid) => `start-${pid}`,
      killProcess,
    });

    expect(tree).toEqual({
      panePid: FAKE_PANE_PID,
      pids: [CHILD, GRANDCHILD],
      startIdentities: new Map([
        [CHILD, `start-${CHILD}`],
        [GRANDCHILD, `start-${GRANDCHILD}`],
      ]),
    });
    expect(killProcess).not.toHaveBeenCalled();
  });

  it("records only the descendants that keep their parent in a second read of the process table (a reused PID shows another parent)", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    mockPanePid(FAKE_PANE_PID);
    const LATER = 4_000_003;
    const first = new Map([
      [CHILD, { ppid: FAKE_PANE_PID }],
      [GRANDCHILD, { ppid: CHILD }],
      [LATER, { ppid: CHILD }],
    ]);
    // GRANDCHILD exited and its PID went to an unrelated process (another parent); LATER exited and is not in the table any more
    const second = new Map([
      [CHILD, { ppid: FAKE_PANE_PID }],
      [GRANDCHILD, { ppid: 1 }],
    ]);
    const readProcessRecords = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(second);

    const tree = await capturePaneProcessTree(IDENTITY, "%7", {
      readProcessRecords,
      processIdentity: (pid) => `start-${pid}`,
    });

    expect(readProcessRecords).toHaveBeenCalledTimes(2);
    expect(tree?.pids).toEqual([CHILD]);
  });

  it("a capture whose descendants all changed parent before the second read is null, so nothing is signalled later", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    mockPanePid(FAKE_PANE_PID);
    const readProcessRecords = vi
      .fn()
      .mockResolvedValueOnce(new Map([[CHILD, { ppid: FAKE_PANE_PID }]]))
      .mockResolvedValue(new Map([[CHILD, { ppid: 1 }]]));

    await expect(
      capturePaneProcessTree(IDENTITY, "%7", { readProcessRecords, processIdentity: (pid) => `start-${pid}` }),
    ).resolves.toBeNull();
  });

  describe("a descendant is kept only with an unbroken chain of kept ancestors in the second read", () => {
    const UNRELATED = 4_000_099;
    const INTERMEDIATE = CHILD;
    const REPLACEMENT_CHILD = GRANDCHILD;

    it("an unrelated process that took the PID of an intermediate descendant and started a child on the PID of the old child is not signalled", async () => {
      process.env.OMC_TEAM_KILL_PANE_TREE = "1";
      mockPanePid(FAKE_PANE_PID);
      // The first read shows INTERMEDIATE below the pane and REPLACEMENT_CHILD below it. Both exit after that read; an unrelated process
      // takes the PID INTERMEDIATE (another parent) and starts a child that takes the PID REPLACEMENT_CHILD, so in the second read the
      // child has the parent number the old child had. The identities are read between the two reads, so they are the replacements'.
      const first = new Map([
        [INTERMEDIATE, { ppid: FAKE_PANE_PID }],
        [REPLACEMENT_CHILD, { ppid: INTERMEDIATE }],
      ]);
      const second = new Map([
        [INTERMEDIATE, { ppid: UNRELATED }],
        [REPLACEMENT_CHILD, { ppid: INTERMEDIATE }],
      ]);
      let reads = 0;
      const readProcessRecords = async () => (++reads === 1 ? first : second);
      const replaced = new Set([INTERMEDIATE, REPLACEMENT_CHILD]);
      const processIdentity = (pid: number) => (replaced.has(pid) && reads >= 1 ? `replacement-${pid}` : `original-${pid}`);
      const killProcess = vi.fn();
      const sleep = vi.fn(async () => undefined);

      const tree = await capturePaneProcessTree(IDENTITY, "%7", { readProcessRecords, processIdentity });
      expect(reads).toBe(2);
      expect(tree).toBeNull();

      // the whole flow as a kill of the pane runs it: nothing is signalled and nothing is waited for
      reads = 0;
      mockPanePid(FAKE_PANE_PID);
      await captureThenTerminatePaneTree(IDENTITY, "%7", { readProcessRecords, processIdentity, killProcess, sleep });
      expect(killProcess).not.toHaveBeenCalled();
      expect(sleep).not.toHaveBeenCalled();
    });

    it("the same replacement beside an intact branch signals only the intact branch, deepest first", async () => {
      process.env.OMC_TEAM_KILL_PANE_TREE = "1";
      mockPanePid(FAKE_PANE_PID);
      const SIBLING = 4_000_004;
      const SIBLING_CHILD = 4_000_005;
      const first = new Map([
        [INTERMEDIATE, { ppid: FAKE_PANE_PID }],
        [SIBLING, { ppid: FAKE_PANE_PID }],
        [REPLACEMENT_CHILD, { ppid: INTERMEDIATE }],
        [SIBLING_CHILD, { ppid: SIBLING }],
      ]);
      const second = new Map([
        [INTERMEDIATE, { ppid: UNRELATED }],
        [SIBLING, { ppid: FAKE_PANE_PID }],
        [REPLACEMENT_CHILD, { ppid: INTERMEDIATE }],
        [SIBLING_CHILD, { ppid: SIBLING }],
      ]);
      let reads = 0;
      const calls: Array<[number, NodeJS.Signals | 0]> = [];
      await captureThenTerminatePaneTree(IDENTITY, "%7", {
        readProcessRecords: async () => (++reads === 1 ? first : second),
        processIdentity: (pid) => `identity-${pid}`,
        hasEnded: () => false,
        killProcess: (pid, signal) => {
          calls.push([pid, signal]);
        },
        sleep: async () => undefined,
      });
      expect(calls.filter(([, signal]) => signal === "SIGTERM").map(([pid]) => pid)).toEqual([SIBLING_CHILD, SIBLING]);
      expect(calls.some(([pid]) => pid === REPLACEMENT_CHILD || pid === INTERMEDIATE)).toBe(false);
    });

    // A (below the pane) -> B -> C, and S (below the pane) -> T. The first read breadth first is A, S, B, T, C.
    const A = 4_000_001;
    const B = 4_000_002;
    const C = 4_000_003;
    const S = 4_000_004;
    const T = 4_000_005;
    const firstRead = (): Map<number, { ppid: number }> =>
      new Map([
        [A, { ppid: FAKE_PANE_PID }],
        [B, { ppid: A }],
        [C, { ppid: B }],
        [S, { ppid: FAKE_PANE_PID }],
        [T, { ppid: S }],
      ]);
    const secondRead = (change: (table: Map<number, { ppid: number }>) => void): Map<number, { ppid: number }> => {
      const table = firstRead();
      change(table);
      return table;
    };
    const grid: Array<[string, (table: Map<number, { ppid: number }>) => void, number[] | null]> = [
      ["nothing changed", () => undefined, [A, S, B, T, C]],
      ["the second table lists the processes in another order", (table) => {
        const entries = [...table].reverse();
        table.clear();
        for (const [pid, record] of entries) table.set(pid, record);
      }, [A, S, B, T, C]],
      ["A has another parent", (table) => table.set(A, { ppid: UNRELATED }), [S, T]],
      ["A is gone", (table) => table.delete(A), [S, T]],
      ["B has another parent", (table) => table.set(B, { ppid: UNRELATED }), [A, S, T]],
      ["B is gone", (table) => table.delete(B), [A, S, T]],
      ["C has another parent", (table) => table.set(C, { ppid: UNRELATED }), [A, S, B, T]],
      ["C moved below the other branch", (table) => table.set(C, { ppid: S }), [A, S, B, T]],
      ["C is gone", (table) => table.delete(C), [A, S, B, T]],
      ["S has another parent", (table) => table.set(S, { ppid: UNRELATED }), [A, B, C]],
      ["S is gone", (table) => table.delete(S), [A, B, C]],
      ["T has another parent", (table) => table.set(T, { ppid: UNRELATED }), [A, S, B, C]],
      ["A and S have other parents", (table) => { table.set(A, { ppid: UNRELATED }); table.set(S, { ppid: UNRELATED }); }, null],
      ["B and T have other parents, A and S keep theirs", (table) => { table.set(B, { ppid: UNRELATED }); table.set(T, { ppid: UNRELATED }); }, [A, S]],
    ];
    it.each(grid)("grid of second reads: %s", async (_label, change, expected) => {
      process.env.OMC_TEAM_KILL_PANE_TREE = "1";
      mockPanePid(FAKE_PANE_PID);
      const readProcessRecords = vi.fn().mockResolvedValueOnce(firstRead()).mockResolvedValue(secondRead(change));

      const tree = await capturePaneProcessTree(IDENTITY, "%7", { readProcessRecords, processIdentity: (pid) => `start-${pid}` });

      expect(tree?.pids ?? null).toEqual(expected);
    });

    it("what is not kept in the capture is not signalled by the termination that follows", async () => {
      process.env.OMC_TEAM_KILL_PANE_TREE = "1";
      mockPanePid(FAKE_PANE_PID);
      const readProcessRecords = vi
        .fn()
        .mockResolvedValueOnce(firstRead())
        .mockResolvedValue(secondRead((table) => table.set(B, { ppid: UNRELATED })));
      const killProcess = vi.fn();

      await captureThenTerminatePaneTree(IDENTITY, "%7", {
        readProcessRecords,
        processIdentity: (pid) => `start-${pid}`,
        hasEnded: () => false,
        killProcess,
        sleep: async () => undefined,
      });

      expect(killProcess.mock.calls.filter(([, signal]) => signal === "SIGTERM").map(([pid]) => pid)).toEqual([T, S, A]);
    });
  });

  describe("the pane root is revalidated before its descendants are trusted", () => {
    const OTHER = 4_000_009;
    const identities = (pid: number) => `start-${pid}`;
    const capture = (extra: Parameters<typeof capturePaneProcessTree>[2] = {}) =>
      capturePaneProcessTree(IDENTITY, "%7", { readProcessRecords: records, processIdentity: identities, ...extra });

    beforeEach(() => {
      process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    });

    it("asks tmux for the root PID and whether the pane is dead, once before and once after the process table reads", async () => {
      mockPanePid(FAKE_PANE_PID);
      const readProcessRecords = vi.fn(records);

      await expect(capture({ readProcessRecords })).resolves.not.toBeNull();

      const queries = tmuxUtilsMocks.tmuxCmdAsync.mock.invocationCallOrder;
      const tables = readProcessRecords.mock.invocationCallOrder;
      expect(queries).toHaveLength(2);
      expect(tables).toHaveLength(2);
      expect(queries[0]!).toBeLessThan(tables[0]!);
      expect(queries[1]!).toBeGreaterThan(tables[1]!);
      for (const call of tmuxUtilsMocks.tmuxCmdAsync.mock.calls) {
        expect((call[0] as string[]).join(" ")).toContain("#{pane_pid} #{pane_dead}");
      }
    });

    it("a pane that reports another root PID after the reads (its process exited and the PID went to another process) gives no tree", async () => {
      mockPanePid(FAKE_PANE_PID, { pid: OTHER });
      await expect(capture()).resolves.toBeNull();
    });

    it("a pane that is dead after the reads gives no tree, even on the same PID (remain-on-exit keeps the PID)", async () => {
      mockPanePid(FAKE_PANE_PID, { pid: FAKE_PANE_PID, dead: true });
      await expect(capture()).resolves.toBeNull();
    });

    it("a pane that cannot be read the second time gives no tree", async () => {
      let queries = 0;
      tmuxUtilsMocks.tmuxCmdAsync.mockImplementation(async (args: string[]) => {
        const marker = args.join(" ").match(/OMC_TMUX_GUARD_OK_[A-Za-z0-9_]+/)?.[0];
        queries += 1;
        if (queries > 1) return { stdout: "", stderr: "tmux_server_unavailable" };
        return { stdout: `${FAKE_PANE_PID} 0\n${marker}\n`, stderr: "" };
      });
      await expect(capture()).resolves.toBeNull();
    });

    it("a pane that is dead at the first read gives no tree and the process table is not read", async () => {
      mockPanePid(FAKE_PANE_PID);
      tmuxUtilsMocks.tmuxCmdAsync.mockImplementation(async (args: string[]) => {
        const marker = args.join(" ").match(/OMC_TMUX_GUARD_OK_[A-Za-z0-9_]+/)?.[0];
        return { stdout: `${FAKE_PANE_PID} 1\n${marker}\n`, stderr: "" };
      });
      const readProcessRecords = vi.fn(records);
      await expect(capture({ readProcessRecords })).resolves.toBeNull();
      expect(readProcessRecords).not.toHaveBeenCalled();
    });

    it("a root process whose start identity changed between the reads (a pane respawned onto the same PID) gives no tree", async () => {
      mockPanePid(FAKE_PANE_PID);
      let rootReads = 0;
      const processIdentity = (pid: number) => (pid === FAKE_PANE_PID ? `root-incarnation-${++rootReads}` : identities(pid));
      await expect(capture({ processIdentity })).resolves.toBeNull();
      expect(rootReads).toBe(2);
    });

    it("a root process whose start identity cannot be read at the first read gives no tree, and a kill signals nothing", async () => {
      mockPanePid(FAKE_PANE_PID);
      const processIdentity = (pid: number) => (pid === FAKE_PANE_PID ? null : identities(pid));
      await expect(capture({ processIdentity })).resolves.toBeNull();

      const killProcess = vi.fn();
      const sleep = vi.fn(async () => undefined);
      mockPanePid(FAKE_PANE_PID);
      await captureThenTerminatePaneTree(IDENTITY, "%7", { readProcessRecords: records, processIdentity, killProcess, sleep });
      expect(killProcess).not.toHaveBeenCalled();
      expect(sleep).not.toHaveBeenCalled();
    });

    it("a root process whose start identity can be read at the first read but not at the second gives no tree", async () => {
      mockPanePid(FAKE_PANE_PID);
      let rootReads = 0;
      const processIdentity = (pid: number) => (pid === FAKE_PANE_PID ? (++rootReads === 1 ? "root-incarnation" : null) : identities(pid));
      await expect(capture({ processIdentity })).resolves.toBeNull();
      expect(rootReads).toBe(2);
    });

    it("a root identity that throws is treated as unreadable: no tree, and no failure of the capture", async () => {
      mockPanePid(FAKE_PANE_PID);
      const throwing = (pid: number) => {
        if (pid === FAKE_PANE_PID) throw new Error("no such process");
        return identities(pid);
      };
      await expect(capture({ processIdentity: throwing })).resolves.toBeNull();

      let rootReads = 0;
      const throwsSecond = (pid: number) => {
        if (pid !== FAKE_PANE_PID) return identities(pid);
        if (++rootReads > 1) throw new Error("no such process");
        return "root-incarnation";
      };
      await expect(capture({ processIdentity: throwsSecond })).resolves.toBeNull();
    });

    it("a grid of root identity reads at the first and the second read gives a tree only when both are readable and equal", async () => {
      const reads: Array<[string | null, string | null, boolean]> = [
        ["a", "a", true],
        ["a", "b", false],
        ["a", null, false],
        [null, "a", false],
        [null, null, false],
      ];
      for (const [first, second, expectTree] of reads) {
        mockPanePid(FAKE_PANE_PID);
        let rootReads = 0;
        const processIdentity = (pid: number) => (pid === FAKE_PANE_PID ? (++rootReads === 1 ? first : second) : identities(pid));
        const tree = await capture({ processIdentity });
        expect(tree !== null, `${first} then ${second}`).toBe(expectTree);
      }
    });
  });

  it("terminating a null capture does nothing", async () => {
    const killProcess = vi.fn();
    const sleep = vi.fn(async () => undefined);

    await terminatePaneProcessTree(null, { killProcess, sleep });

    expect(killProcess).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  /** Captures with every identity readable, then terminates with `identityNow` as the identity reader. */
  async function captureThenTerminate(identityNow: (pid: number, waited: boolean) => string | null) {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    mockPanePid(FAKE_PANE_PID);
    const tree = await capturePaneProcessTree(IDENTITY, "%7", {
      readProcessRecords: records,
      processIdentity: (pid) => `start-${pid}`,
    });
    const calls: Array<[number, NodeJS.Signals | 0]> = [];
    const waits: number[] = [];
    const sleepsAtKill: number[] = [];
    let waited = false;
    const result = await terminatePaneProcessTree(tree, {
      processIdentity: (pid) => identityNow(pid, waited),
      hasEnded: () => false,
      killProcess: (pid, signal) => {
        calls.push([pid, signal]);
        if (signal === "SIGKILL") sleepsAtKill.push(waits.length);
      },
      sleep: async (ms) => {
        waits.push(ms);
        waited = true;
      },
    });
    return { calls, waits, sleepsAtKill, result };
  }
  const withSignal = (calls: Array<[number, NodeJS.Signals | 0]>, signal: NodeJS.Signals): number[] =>
    calls.filter(([, s]) => s === signal).map(([pid]) => pid);

  it("signals the descendants deepest first when their identities are unchanged", async () => {
    const { calls, waits, sleepsAtKill, result } = await captureThenTerminate((pid) => `start-${pid}`);

    expect(withSignal(calls, "SIGTERM")).toEqual([GRANDCHILD, CHILD]);
    expect(withSignal(calls, "SIGKILL")).toEqual([GRANDCHILD, CHILD]);
    expect(sleepsAtKill).toEqual([40, 40]);
    expect(waits).toEqual(Array(60).fill(50));
    expect(result).toEqual({ outcome: "unverifiable", survivors: [CHILD, GRANDCHILD] });
  });

  it("sends no SIGTERM, and later no SIGKILL, to a PID that was reused after the capture", async () => {
    const { calls } = await captureThenTerminate((pid) => (pid === CHILD ? "start-of-an-unrelated-process" : `start-${pid}`));

    expect(withSignal(calls, "SIGTERM")).toEqual([GRANDCHILD]);
    expect(withSignal(calls, "SIGKILL")).toEqual([GRANDCHILD]);
    expect(calls.some(([pid]) => pid === CHILD)).toBe(false);
  });

  it("sends nothing and does not wait when no identity can be read at termination time", async () => {
    const { calls, waits, result } = await captureThenTerminate(() => null);

    expect(calls).toEqual([]);
    expect(waits).toEqual([]);
    // An identity that cannot be read is never taken as a sign that the process ended.
    expect(result).toEqual({ outcome: "unverifiable", survivors: [CHILD, GRANDCHILD] });
  });

  it("a descendant that left the pane tree after the capture is still terminated, and a fresh read no longer finds it", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    const pane = startPane(`sh -c 'sleep 240.${TAG}' & sleep 241.${TAG} & wait`);
    await waitForTaggedSleeps("240", 1);
    await waitForTaggedSleeps("241", 1);
    mockPanePid(pane.pid!);

    const tree = await capturePaneProcessTree(IDENTITY, "%7");
    expect(tree?.pids.length).toBeGreaterThanOrEqual(2);

    // The pane's root goes away first, as the provider does in the shutdown loop: its children are reparented.
    pane.kill("SIGKILL");
    await new Promise<void>((resolve) => pane.once("exit", () => resolve()));
    await captureThenTerminatePaneTree(IDENTITY, "%7");
    expect((await taggedSleeps("240")).length).toBe(1);
    expect((await taggedSleeps("241")).length).toBe(1);

    await terminatePaneProcessTree(tree);
    expect((await taggedSleeps("240")).length).toBe(0);
    expect((await taggedSleeps("241")).length).toBe(0);
  }, 30_000);
});

describe("pane process tree termination result (injected dependencies, no real signals)", () => {
  const FAKE_PANE_PID = 4_000_000;
  const CHILD = 4_000_001;
  const GRANDCHILD = 4_000_002;
  const start = (pid: number): string => `start-${pid}`;
  const oneChild: PaneProcessTree = {
    panePid: FAKE_PANE_PID,
    pids: [CHILD],
    startIdentities: new Map([[CHILD, start(CHILD)]]),
  };

  afterEach(() => {
    processUtilsMocks.hasProcessEnded = null;
  });

  it("is unverifiable, with the PID as a survivor, when the signal does nothing and the identity is unchanged", async () => {
    const result = await terminatePaneProcessTree(oneChild, {
      processIdentity: start,
      hasEnded: () => false,
      killProcess: () => undefined,
      sleep: async () => undefined,
    });

    expect(result).toEqual({ outcome: "unverifiable", survivors: [CHILD] });
  });

  it("is exited after one 50 ms wait when the process ends on SIGTERM, with no SIGKILL", async () => {
    const ended = new Set<number>();
    const killProcess = vi.fn((pid: number, signal: NodeJS.Signals) => {
      if (signal === "SIGTERM") ended.add(pid);
    });
    const waits: number[] = [];

    const result = await terminatePaneProcessTree(oneChild, {
      processIdentity: start,
      hasEnded: (pid) => ended.has(pid),
      killProcess,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });

    expect(result).toEqual({ outcome: "exited", survivors: [] });
    expect(waits).toEqual([50]);
    expect(killProcess.mock.calls.filter(([, signal]) => signal === "SIGKILL")).toEqual([]);
  });

  it("is exited for a zombie, which is neither signalled nor waited for", async () => {
    const killProcess = vi.fn();
    const sleep = vi.fn(async () => undefined);

    const result = await terminatePaneProcessTree(oneChild, {
      processIdentity: start,
      hasEnded: () => true,
      killProcess,
      sleep,
    });

    expect(result).toEqual({ outcome: "exited", survivors: [] });
    expect(killProcess).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("writes no warning when there is no tree", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const result = await terminatePaneProcessTree(null);
    warnPaneTreeSurvivors("worker-1", [result]);

    expect(result).toEqual({ outcome: "unverifiable", survivors: [] });
    expect(warn).not.toHaveBeenCalled();
  });

  it("writes one warning line when two results name the same PID", async () => {
    const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    processUtilsMocks.hasProcessEnded = () => false;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      warnPaneTreeSurvivors("worker-1", [
        { outcome: "unverifiable", survivors: [CHILD] },
        { outcome: "unverifiable", survivors: [CHILD, GRANDCHILD] },
      ]);
    } finally {
      Object.defineProperty(process, "platform", REAL_PLATFORM);
    }

    const list = `${CHILD},${GRANDCHILD}`;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      `[OMC] worker-1: these processes started in its pane may still be running: ${list}. Check them with: ps -p ${list}`,
    );
  });

  it("names Get-Process as the check on native Windows", async () => {
    const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    processUtilsMocks.hasProcessEnded = () => false;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      warnPaneTreeSurvivors("worker-1", [{ outcome: "unverifiable", survivors: [CHILD] }]);
    } finally {
      Object.defineProperty(process, "platform", REAL_PLATFORM);
    }

    expect(warn).toHaveBeenCalledWith(
      `[OMC] worker-1: these processes started in its pane may still be running: ${CHILD}. Check them with: Get-Process -Id ${CHILD}`,
    );
  });

  it("reads each PID's identity right before signalling that same PID, for SIGTERM and SIGKILL", async () => {
    const log: string[] = [];
    await terminatePaneProcessTree(
      {
        panePid: FAKE_PANE_PID,
        pids: [CHILD, GRANDCHILD],
        startIdentities: new Map([
          [CHILD, start(CHILD)],
          [GRANDCHILD, start(GRANDCHILD)],
        ]),
      },
      {
        processIdentity: (pid) => {
          log.push(`identity ${pid}`);
          return start(pid);
        },
        hasEnded: () => false,
        killProcess: (pid, signal) => {
          log.push(`${signal} ${pid}`);
        },
        sleep: async () => undefined,
      },
    );

    const signalled = log.flatMap((entry, index) => (entry.startsWith("SIG") ? [{ entry, index }] : []));
    expect(signalled.map(({ entry }) => entry)).toEqual([
      `SIGTERM ${GRANDCHILD}`,
      `SIGTERM ${CHILD}`,
      `SIGKILL ${GRANDCHILD}`,
      `SIGKILL ${CHILD}`,
    ]);
    for (const { entry, index } of signalled) {
      const pid = entry.split(" ")[1];
      expect(log[index - 1]).toBe(`identity ${pid}`);
    }
  });

  it("leaves out a survivor that has ended since the termination", async () => {
    const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    processUtilsMocks.hasProcessEnded = (pid) => pid === CHILD;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      warnPaneTreeSurvivors("worker-1", [{ outcome: "unverifiable", survivors: [CHILD, GRANDCHILD] }]);
    } finally {
      Object.defineProperty(process, "platform", REAL_PLATFORM);
    }

    expect(warn).toHaveBeenCalledWith(
      `[OMC] worker-1: these processes started in its pane may still be running: ${GRANDCHILD}. Check them with: ps -p ${GRANDCHILD}`,
    );
  });
});

describe("pane process tree on native Windows (platform win32; powershell is a fake on PATH, no readProcessRecords injected)", () => {
  const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, "platform");
  const realPath = process.env.PATH ?? "";
  let fakeDir = "";

  /** A powershell on PATH that prints `table`, the rows of the Win32_Process read: `<pid>|<parent pid>|<start ticks>|<creation ticks>|<name>|<command line>`, here with both ticks equal. */
  function fakePowershell(table: string): void {
    writeFileSync(join(fakeDir, "powershell"), `#!/bin/sh\ncat <<'OMC_TABLE'\n${table}OMC_TABLE\n`, { mode: 0o755 });
  }

  // Identities are the PIDs: the test has no real Windows processes, and each PID keeps one identity in both reads.
  const processIdentity = (pid: number): string => `win32:${pid}`;

  beforeEach(() => {
    fakeDir = mkdtempSync(join(tmpdir(), "omc-fake-powershell-"));
    process.env.PATH = `${fakeDir}${delimiter}${realPath}`;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
  });

  afterEach(() => {
    if (REAL_PLATFORM) Object.defineProperty(process, "platform", REAL_PLATFORM);
    process.env.PATH = realPath;
    rmSync(fakeDir, { recursive: true, force: true });
  });

  it("reads the descendants of the pane root from the Win32_Process table read through powershell", async () => {
    // 0 is the System Idle Process row; 5000 is unrelated, its parent is not listed.
    fakePowershell("0|0||||\n4242|100|1000|1000|pwsh.exe|pwsh\n4243|4242|2000|2000|node.exe|node\n4244|4243|3000|3000|node.exe|node\n5000|1|9|9|explorer.exe|explorer\n");
    mockPanePid(4242);

    const tree = await capturePaneProcessTree(IDENTITY, "%7", { processIdentity });

    expect(tree?.panePid).toBe(4242);
    expect(tree?.pids).toEqual([4243, 4244]);
  });

  it("an orphan that started before the pane root, and everything below it, is never signalled", async () => {
    // 5000 still names PID 4242 as parent, but it started before the root 4242 did: the number was reused. 5001 started after
    // 5000, so its own link holds, yet the tree never reaches 5000.
    fakePowershell("0|0||||\n4242|100|1000|1000|pwsh.exe|pwsh\n4243|4242|2000|2000|node.exe|node\n5000|4242|500|500|node.exe|node\n5001|5000|600|600|node.exe|node\n");
    mockPanePid(4242);
    const killProcess = vi.fn();
    const sleep = vi.fn(async () => {});

    const tree = await capturePaneProcessTree(IDENTITY, "%7", { processIdentity });
    await terminatePaneProcessTree(tree, { processIdentity, hasEnded: () => false, killProcess, sleep });

    expect(tree?.pids).toEqual([4243]);
    expect(new Set(killProcess.mock.calls.map(([pid]) => pid))).toEqual(new Set([4243]));
  });
});

describe.skipIf(currentStrictProcessStartIdentity(process.pid) === null)("killOwnedWorkerPane (tmux) and the pane process tree", () => {
  const PANE_ID = "%7";
  // The identity of this very process, so that the real server identity and ownership checks pass against the mocked tmux.
  const OWN_IDENTITY = {
    socket_path: "/tmp/omc-kill-pane-tree-test.sock",
    server_pid: process.pid,
    process_started_at: currentStrictProcessStartIdentity(process.pid) ?? "unavailable",
  };
  const ownership: WorkerPaneOwnership = {
    provider: "tmux",
    providerTarget: "leader-session:0",
    paneId: PANE_ID,
    splitTarget: "",
    leaderPaneId: "%1",
    reservedPaneIds: [],
    source: "adopted",
    tmuxServerIdentity: OWN_IDENTITY,
  };

  /** Answers the identity probe, the membership list and the two guarded commands; records their order. */
  function mockTmuxServer(
    panePid: number,
    options: { killPaneRefused?: boolean } = {},
  ): { events: string[]; sleepsAtKillPane: number[] } {
    const events: string[] = [];
    const sleepsAtKillPane: number[] = [];
    tmuxUtilsMocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args.includes("list-panes") ? `${PANE_ID}\n%1\n` : "",
      stderr: "",
    }));
    tmuxUtilsMocks.tmuxCmdAsync.mockImplementation(async (args: string[]) => {
      if (args[2] === "display-message") return { stdout: `${process.pid}\n`, stderr: "" };
      const joined = args.join(" ");
      const marker = joined.match(/OMC_TMUX_GUARD_OK_[A-Za-z0-9_]+/)?.[0];
      if (args[2] !== "if-shell" || !marker) return { stdout: "", stderr: "" };
      if (joined.includes("#{pane_pid}")) {
        events.push("pane-pid-query");
        return { stdout: `${panePid} 0\n${marker}\n`, stderr: "" };
      }
      if (joined.includes("kill-pane")) {
        events.push("kill-pane");
        sleepsAtKillPane.push((await taggedSleeps("240")).length, (await taggedSleeps("241")).length);
        // A refused guard answers with the failure marker, which the kill reads as not executed.
        if (options.killPaneRefused) return { stdout: `OMC_TMUX_GUARD_FAIL_${marker}\n`, stderr: "" };
        return { stdout: `${marker}\n`, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });
    return { events, sleepsAtKillPane };
  }

  it("with the variable set: the descendants are gone before kill-pane is issued", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    const pane = startPane(`sh -c 'sleep 240.${TAG}' & sleep 241.${TAG} & wait`);
    await waitForTaggedSleeps("240", 1);
    await waitForTaggedSleeps("241", 1);
    const { events, sleepsAtKillPane } = mockTmuxServer(pane.pid!);
    const killSpy = vi.spyOn(process, "kill");

    await killOwnedWorkerPane(ownership);

    // the root is read before and after the process table; both reads come before the pane is killed
    expect(events).toEqual(["pane-pid-query", "pane-pid-query", "kill-pane"]);
    expect(sleepsAtKillPane).toEqual([0, 0]);
    // The pane root is left to the pane kill: it is never signalled by the tree kill.
    expect(killSpy.mock.calls.some(([pid]) => pid === pane.pid)).toBe(false);
  }, 30_000);

  // The proof of membership precedes the read of the tree: a pane that has left its target (and may have been respawned) while the tree was
  // read is not the pane of the team any more, so the tree read from it is not signalled and the pane is not killed.
  it("with the variable set: a pane that left its target while its tree was read is neither signalled nor killed", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    const pane = startPane(`sh -c 'sleep 240.${TAG}' & sleep 241.${TAG} & wait`);
    await waitForTaggedSleeps("240", 1);
    await waitForTaggedSleeps("241", 1);
    const { events } = mockTmuxServer(pane.pid!);
    const answerGuarded = tmuxUtilsMocks.tmuxCmdAsync.getMockImplementation()!;
    let left = false;
    tmuxUtilsMocks.tmuxCmdAsync.mockImplementation(async (args: string[]) => {
      if (args.join(" ").includes("#{pane_pid}")) left = true; // the pane leaves the target as its tree is read
      return answerGuarded(args);
    });
    tmuxUtilsMocks.tmuxExecAsync.mockImplementation(async (args: string[]) => ({
      stdout: args.includes("list-panes") ? (left ? "%1\n" : `${PANE_ID}\n%1\n`) : "",
      stderr: "",
    }));
    const killSpy = vi.spyOn(process, "kill");

    await expect(killOwnedWorkerPane(ownership)).rejects.toThrow("owned_pane_membership_unverified");

    expect(events).toEqual(["pane-pid-query", "pane-pid-query"]); // the tree was read, and the pane was not killed
    expect(killSpy.mock.calls.filter(([, signal]) => signal === "SIGTERM" || signal === "SIGKILL")).toEqual([]);
    expect((await taggedSleeps("240")).length).toBe(1);
    expect((await taggedSleeps("241")).length).toBe(1);
  }, 30_000);

  it("with the variable set: a refused kill-pane names the descendants that the tree kill could not end", async () => {
    process.env.OMC_TEAM_KILL_PANE_TREE = "1";
    const pane = startPane(`sh -c 'sleep 240.${TAG}' & sleep 241.${TAG} & wait`);
    await waitForTaggedSleeps("240", 1);
    await waitForTaggedSleeps("241", 1);
    const { events } = mockTmuxServer(pane.pid!, { killPaneRefused: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // Every signal to the descendants is swallowed, so they survive the tree kill and the refused kill of the pane is what is left to report.
    vi.spyOn(process, "kill").mockImplementation(() => true);

    await expect(killOwnedWorkerPane(ownership)).rejects.toThrow("owned_pane_tmux_server_guard_failed");

    expect(events).toEqual(["pane-pid-query", "pane-pid-query", "kill-pane"]);
    const sleepPids = [...(await taggedSleeps("240")), ...(await taggedSleeps("241"))].map((p) => p.pid);
    expect(sleepPids).toHaveLength(2);
    const lines = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("may still be running"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[OMC\] pane %7: these processes started in its pane may still be running: [\d,]+\. Check them with: /);
    const listed = lines[0]!.match(/running: ([\d,]+)\./)![1]!.split(",").map(Number);
    expect(listed).toEqual(expect.arrayContaining(sleepPids));
  }, 30_000);

  it("without the variable: the pane is killed with no tree query and the descendants are left alone", async () => {
    const pane = startPane(`sh -c 'sleep 240.${TAG}' & sleep 241.${TAG} & wait`);
    await waitForTaggedSleeps("240", 1);
    await waitForTaggedSleeps("241", 1);
    const { events, sleepsAtKillPane } = mockTmuxServer(pane.pid!);

    await killOwnedWorkerPane(ownership);

    expect(events).toEqual(["kill-pane"]);
    expect(sleepsAtKillPane).toEqual([1, 1]);
  });
});

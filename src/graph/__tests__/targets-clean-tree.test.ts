/**
 * The clean-tree check of a first start on a graph target: the files of the OMC state directory (graph run
 * state files, budget-report.md, run-limit.json) are runtime state, not changes of the user, while the same
 * files once tracked still count.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { addGraphTarget, GraphTargetError, prepareGraphTarget } from "../runtime/targets.js";

const POSIX = process.platform !== "win32";
const ENABLED = { OMC_GRAPH_TARGETS: "1" };

let ROOT = "";
const savedEnv = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, windowsHide: true, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
}

interface Fixture {
  readonly repo: string;
  readonly stateRoot: string;
}

/**
 * A repository whose .omc is not ignored. The target registry and the runs root sit in .omc, as they do
 * in a real project; the graph run state file of the run is written by the CLI under the same state root.
 */
function fixture(name: string): Fixture {
  const repo = join(ROOT, name);
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  writeFileSync(join(repo, "hello.txt"), "committed\n");
  git(repo, ["add", "hello.txt"]);
  git(repo, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"]);
  const stateRoot = join(repo, ".omc");
  addGraphTarget(join(stateRoot, "graph-targets.json"), "box", { kind: "docker", image: "img:1" });
  return { repo, stateRoot };
}

function prepareRun(fx: Fixture, runId: string) {
  return prepareGraphTarget({
    env: ENABLED,
    targetName: "box",
    runsRoot: join(fx.stateRoot, "graph-runs"),
    runId,
    repoDir: fx.repo,
    registryPath: join(fx.stateRoot, "graph-targets.json"),
    stateRoot: fx.stateRoot,
  });
}

/** Writes a file under the state directory of the OMC state root, creating its folders. */
function writeStateFile(fx: Fixture, relative: string, content: string): void {
  const path = join(fx.stateRoot, "state", relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** The state file the CLI writes for a run (see setGraphRunState in src/cli/graph.ts). */
function writeGraphRunState(fx: Fixture, runId: string): void {
  writeStateFile(fx, join("graph-runs", `${encodeURIComponent(runId)}.json`), `${JSON.stringify({ active: false, run_id: runId })}\n`);
}

describe.skipIf(!POSIX)("graph target clean-tree check and graph run state files", () => {
  beforeAll(() => {
    ROOT = realpathSync(mkdtempSync(join(tmpdir(), "omc-targets-clean-")));
    // Git reads only this temporary configuration: no real HOME and no system configuration.
    process.env.HOME = ROOT;
    process.env.GIT_CONFIG_GLOBAL = join(ROOT, "gitconfig");
    process.env.GIT_CONFIG_NOSYSTEM = "1";
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(ROOT, { recursive: true, force: true });
  });

  it("a second start on a target is not refused by the graph run state file of the first run", () => {
    const fx = fixture("state-file-not-dirty");
    expect(prepareRun(fx, "run-1")).toBeDefined();
    writeGraphRunState(fx, "run-1");

    expect(() => prepareRun(fx, "run-2")).not.toThrow();
  });

  it("a user's untracked file still refuses a start on a target after a graph run state file exists", () => {
    const fx = fixture("untracked-user-file");
    expect(prepareRun(fx, "run-1")).toBeDefined();
    writeGraphRunState(fx, "run-1");
    writeFileSync(join(fx.repo, "notes.txt"), "mine\n");

    expect(() => prepareRun(fx, "run-2")).toThrow(GraphTargetError);
  });

  it("the budget report and the run limit file of the state directory do not refuse a second start", () => {
    const fx = fixture("budget-files");
    expect(prepareRun(fx, "run-1")).toBeDefined();
    writeStateFile(fx, "budget-report.md", "# Budget\n");
    writeStateFile(fx, "run-limit.json", `${JSON.stringify({ mode: "graph", usd: 1 })}\n`);

    expect(() => prepareRun(fx, "run-2")).not.toThrow();
  });

  it("an edited tracked file in the state directory refuses a start on a target", () => {
    const fx = fixture("tracked-state-edit");
    writeStateFile(fx, "tracked.json", "{}\n");
    git(fx.repo, ["add", ".omc/state/tracked.json"]);
    git(fx.repo, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "state"]);
    writeStateFile(fx, "tracked.json", `${JSON.stringify({ edited: true })}\n`);

    expect(() => prepareRun(fx, "run-1")).toThrow(GraphTargetError);
  });

  it("an edited tracked file still refuses a start on a target inside the state root", () => {
    const fx = fixture("tracked-edit");
    expect(prepareRun(fx, "run-1")).toBeDefined();
    writeGraphRunState(fx, "run-1");
    writeFileSync(join(fx.repo, "hello.txt"), "edited\n");

    expect(() => prepareRun(fx, "run-2")).toThrow(GraphTargetError);
  });
});

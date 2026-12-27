/**
 * Graph execution targets (OMC_GRAPH_TARGETS=1): registry, source revision, container and
 * Kubernetes command nodes, agent cwd and resume identity.
 *
 * docker, podman and kubectl are fakes on PATH that record their argv (and the stdin of
 * `kubectl run`). Nothing here starts a real container. POSIX only: the graph runtime is POSIX-only.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { sealGraphDescriptor } from "../descriptor.js";
import { AgentNodeExecutor } from "../runtime/executors/agent.js";
import { CommandNodeExecutor, installGraphSignalCleanup } from "../runtime/executors/command.js";
import { runGraph } from "../runtime/runner.js";
import {
  addGraphTarget,
  listGraphTargets,
  prepareGraphTarget,
  removeGraphTarget,
} from "../runtime/targets.js";
import type { ResolvedGraphTarget } from "../runtime/targets.js";
import type { NodeExecutionContext, NodeExecutionOutput } from "../runtime/types.js";
import type { SealedGraphDescriptor } from "../types.js";

const POSIX = process.platform !== "win32";
const ENABLED = { OMC_GRAPH_TARGETS: "1" };
const RUN = "run-targets";

const FAKE_BINARIES = ["docker", "podman", "kubectl"] as const;

let ROOT = "";
let BIN = "";
let CALL_LOG = "";
let STDIN_FILE = "";
let HANG_FLAG = "";
let KUBECONFIG_LOG = "";
let ENV_LOG = "";
let FAIL_FLAG = "";
let SLOW_FLAG = "";
let CONTAINER_FLAG = "";
let counter = 0;
const savedPath = process.env.PATH;

/**
 * Fake runtime. Its config comes from files, not environment: the command executor passes only the
 * allowlisted environment to the client it spawns. `run` reads stdin into STDIN_FILE, then hangs
 * while the hang flag exists; every other call records its argv and the KUBECONFIG it was given.
 */
function fakeScript(): string {
  return `#!/bin/sh
printf '%s\\n' "$(basename "$0")" "$@" '---' >> "${CALL_LOG}"
printf '%s\\n' "$KUBECONFIG" >> "${KUBECONFIG_LOG}"
printf '%s=%s\n' GRAPH_TEST_SECRET "$GRAPH_TEST_SECRET" CONTAINER_HOST "$CONTAINER_HOST" CONTAINER_CONNECTION "$CONTAINER_CONNECTION" SSH_AUTH_SOCK "$SSH_AUTH_SOCK" HTTPS_PROXY "$HTTPS_PROXY" >> "${ENV_LOG}"
case " $* " in
  *" run "*)
    # A killed client creates its container a moment later, as a real one does: the removal after the close must find it.
    trap 'sleep 0.3; touch "${CONTAINER_FLAG}"; exit 143' TERM
    cat > "${STDIN_FILE}"
    if [ -f "${HANG_FLAG}" ]; then sleep 30; fi
    ;;
  *" rm "*|*" delete "*)
    # FAIL_FLAG holds the stderr text of a removal that fails.
    # SLOW_FLAG: the removal takes longer than the escalation delay.
    if [ -f "${SLOW_FLAG}" ]; then sleep 7; fi
    if [ -s "${FAIL_FLAG}" ]; then cat "${FAIL_FLAG}" >&2; exit 1; fi
    # CONTAINER_FLAG: the container of the client; a removal finds none until the client has created it.
    if [ -f "${CONTAINER_FLAG}" ]; then rm -f "${CONTAINER_FLAG}"; else echo "Error: no such container: not created yet" >&2; exit 1; fi
    ;;
esac
exit 0
`;
}

/** Polls `condition` every 25 ms for up to 20 s. */
async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((done) => setTimeout(done, 25));
  }
}

/** Argv of every recorded call to `binary`, without the binary name. */
function callsOf(binary: string): string[][] {
  if (!existsSync(CALL_LOG)) return [];
  return readFileSync(CALL_LOG, "utf8")
    .split("---\n")
    // Each recorded line ends with a newline, so only the last element is the empty tail; an empty argument stays.
    .map((chunk) => chunk.split("\n").slice(0, -1))
    .filter((call) => call[0] === binary)
    .map((call) => call.slice(1));
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

interface Fixture {
  readonly repo: string;
  readonly runsRoot: string;
  readonly registry: string;
}

/** A repository with one committed file and one git-ignored file that is not part of HEAD. */
function fixture(): Fixture {
  counter += 1;
  const repo = join(ROOT, `repo-${counter}`);
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q"]);
  writeFileSync(join(repo, "hello.txt"), "committed\n");
  writeFileSync(join(repo, ".gitignore"), "secret.txt\n");
  git(repo, ["add", "hello.txt", ".gitignore"]);
  git(repo, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"]);
  writeFileSync(join(repo, "secret.txt"), "ignored-content\n");
  return {
    repo,
    runsRoot: join(ROOT, `runs-${counter}`),
    registry: join(ROOT, `targets-${counter}.json`),
  };
}

function prepareFor(fx: Fixture, runId: string, targetName?: string): ResolvedGraphTarget | undefined {
  return prepareGraphTarget({
    env: ENABLED,
    ...(targetName === undefined ? {} : { targetName }),
    runsRoot: fx.runsRoot,
    runId,
    repoDir: fx.repo,
    registryPath: fx.registry,
  });
}

function commandDescriptor(runId: string, command: string, timeoutMs = 60_000): SealedGraphDescriptor {
  return sealGraphDescriptor({
    descriptor_version: 1,
    run_id: runId,
    revision_id: `rev-${runId}`,
    goal: "graph target test",
    nodes: [
      {
        id: "cmd",
        kind: "command",
        title: "Command",
        timeout_ms: timeoutMs,
        max_attempts: 1,
        effect_policy: { policy: "side_effect_free" },
        command,
      },
    ],
    edges: [],
    entry_node_ids: ["cmd"],
    concurrency_limit: 1,
    terminal_verification_node_id: "cmd",
  });
}

function contextFor(sealed: SealedGraphDescriptor, nodeId: string): NodeExecutionContext {
  const node = sealed.nodes.find((candidate) => candidate.id === nodeId);
  if (node === undefined || (node.kind !== "command" && node.kind !== "agent")) {
    throw new Error(`no executable node ${nodeId}`);
  }
  return { descriptor: sealed, node, activation_id: "act-1", attempt_id: "att-1", attempt_no: 1 };
}

async function executeCommand(
  resolved: ResolvedGraphTarget,
  sealed: SealedGraphDescriptor,
): Promise<NodeExecutionOutput> {
  return new CommandNodeExecutor(process.cwd(), resolved).execute(contextFor(sealed, "cmd"));
}

/** Value that follows `flag` in an argv, failing the test when the flag is absent. */
function valueAfter(argv: readonly string[], flag: string): string {
  const index = argv.indexOf(flag);
  expect(index).toBeGreaterThanOrEqual(0);
  return argv[index + 1]!;
}

describe.skipIf(!POSIX)("graph execution targets", () => {
  beforeAll(() => {
    ROOT = realpathSync(mkdtempSync(join(homedir(), "graph-targets-test-")));
    BIN = join(ROOT, "bin");
    CALL_LOG = join(ROOT, "calls.log");
    STDIN_FILE = join(ROOT, "stdin.bin");
    HANG_FLAG = join(ROOT, "hang");
    KUBECONFIG_LOG = join(ROOT, "kubeconfig.log");
    ENV_LOG = join(ROOT, "env.log");
    FAIL_FLAG = join(ROOT, "fail");
    SLOW_FLAG = join(ROOT, "slow");
    CONTAINER_FLAG = join(ROOT, "container");
    mkdirSync(BIN, { recursive: true });
    for (const binary of FAKE_BINARIES) {
      writeFileSync(join(BIN, binary), fakeScript());
      chmodSync(join(BIN, binary), 0o755);
    }
  });

  afterAll(() => {
    rmSync(ROOT, { recursive: true, force: true });
  });

  beforeEach(() => {
    process.env.PATH = [BIN, savedPath ?? ""].join(delimiter);
    rmSync(CALL_LOG, { force: true });
    rmSync(STDIN_FILE, { force: true });
    rmSync(KUBECONFIG_LOG, { force: true });
    rmSync(ENV_LOG, { force: true });
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    rmSync(HANG_FLAG, { force: true });
    rmSync(FAIL_FLAG, { force: true });
    rmSync(SLOW_FLAG, { force: true });
    rmSync(CONTAINER_FLAG, { force: true });
    delete process.env.GRAPH_TEST_SECRET;
    delete process.env.CONTAINER_HOST;
    delete process.env.CONTAINER_CONNECTION;
    delete process.env.SSH_AUTH_SOCK;
    delete process.env.HTTPS_PROXY;
    delete process.env.KUBECONFIG;
  });

  describe("registry", () => {
    it("adds, lists and removes named targets and rejects malformed ones", () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      addGraphTarget(fx.registry, "pod", {
        kind: "kubernetes",
        image: "img:1",
        namespace: "team",
        context: "ctx-a",
      });
      expect(listGraphTargets(fx.registry)).toEqual({
        box: { kind: "docker", image: "img:1" },
        pod: { kind: "kubernetes", image: "img:1", namespace: "team", context: "ctx-a" },
      });

      removeGraphTarget(fx.registry, "box");
      expect(Object.keys(listGraphTargets(fx.registry))).toEqual(["pod"]);

      expect(() => addGraphTarget(fx.registry, "bad", { kind: "docker", image: "no good" })).toThrow(/image/);
      expect(() =>
        addGraphTarget(fx.registry, "ns", {
          kind: "kubernetes",
          image: "img:1",
          namespace: "Bad_NS",
          context: "ctx-a",
        }),
      ).toThrow(/namespace/);
      expect(() => addGraphTarget(fx.registry, "local", { kind: "local" } as never)).toThrow(/kind/);
      expect(() => removeGraphTarget(fx.registry, "missing")).toThrow(/unknown graph target/);
    });

    it("refuses a named target unless OMC_GRAPH_TARGETS=1, and keeps local runs as they are", () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      expect(() =>
        prepareGraphTarget({
          env: {},
          targetName: "box",
          runsRoot: fx.runsRoot,
          runId: RUN,
          repoDir: fx.repo,
          registryPath: fx.registry,
        }),
      ).toThrow(/OMC_GRAPH_TARGETS=1/);
      expect(
        prepareGraphTarget({
          env: {},
          runsRoot: fx.runsRoot,
          runId: RUN,
          repoDir: fx.repo,
          registryPath: fx.registry,
        }),
      ).toBeUndefined();
    });
  });

  describe("source revision", () => {
    it("extracts the committed HEAD into the run workspace and leaves ignored files out", () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;

      expect(resolved.revision).toBe(git(fx.repo, ["rev-parse", "HEAD"]).trim());
      expect(readFileSync(join(resolved.workspace, "hello.txt"), "utf8")).toBe("committed\n");
      expect(existsSync(join(resolved.workspace, "secret.txt"))).toBe(false);
    });

    it("refuses a dirty working tree before any node runs", () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      writeFileSync(join(fx.repo, "hello.txt"), "edited\n");

      expect(() => prepareFor(fx, RUN, "box")).toThrow(/uncommitted changes/);
      expect(callsOf("docker")).toEqual([]);
      expect(existsSync(join(fx.runsRoot, RUN, `workspace-${git(fx.repo, ["rev-parse", "HEAD"]).trim()}`))).toBe(false);
    });

    it("keeps the default runs root and registry inside the repo (.omc) out of the dirty check", async () => {
      const fx = fixture();
      const registry = join(fx.repo, ".omc", "graph-targets.json");
      mkdirSync(join(fx.repo, ".omc"));
      addGraphTarget(registry, "box", { kind: "docker", image: "img:1" });
      const runsRoot = join(fx.repo, ".omc", "graph-runs");
      const prepareIn = (runId: string): ResolvedGraphTarget | undefined =>
        prepareGraphTarget({
          env: ENABLED,
          targetName: "box",
          runsRoot,
          runId,
          repoDir: fx.repo,
          registryPath: registry,
        });
      const runIn = (runId: string, resolved: ResolvedGraphTarget) =>
        runGraph(commandDescriptor(runId, "echo hi"), {
          runsRoot,
          executors: [new CommandNodeExecutor(process.cwd(), resolved)],
          prompter: { prompt: async () => "approved" },
        });

      const first = prepareIn(RUN)!;
      expect((await runIn(RUN, first)).terminal).toBe("succeeded");
      expect(git(fx.repo, ["status", "--porcelain", "--untracked-files=normal"])).toContain("?? .omc/");

      expect(prepareIn(RUN)!.workspace).toBe(first.workspace);
      const second = prepareIn("run-second")!;
      expect((await runIn("run-second", second)).terminal).toBe("succeeded");

      writeFileSync(join(fx.repo, "hello.txt"), "edited\n");
      expect(() => prepareIn("run-third")).toThrow(/uncommitted changes/);
    });

    it("refuses a start in a directory that the revision does not contain", () => {
      const fx = fixture();
      mkdirSync(join(fx.repo, "empty"));
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });

      expect(() =>
        prepareGraphTarget({
          env: ENABLED,
          targetName: "box",
          runsRoot: fx.runsRoot,
          runId: RUN,
          repoDir: join(fx.repo, "empty"),
          registryPath: fx.registry,
        }),
      ).toThrow(/is not part of revision/);
      expect(callsOf("docker")).toEqual([]);
    });

    it("keeps the state of a start below the repo root out of the dirty check, but not a stray untracked file", () => {
      const fx = fixture();
      mkdirSync(join(fx.repo, "sub"));
      writeFileSync(join(fx.repo, "sub", "inner.txt"), "inner\n");
      git(fx.repo, ["add", "sub/inner.txt"]);
      git(fx.repo, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "sub"]);
      // The registry of a start below the root is the one at the repo root, where `target add` writes it.
      const registry = join(fx.repo, ".omc", "graph-targets.json");
      mkdirSync(join(fx.repo, ".omc"));
      addGraphTarget(registry, "box", { kind: "docker", image: "img:1" });
      const runsRoot = join(fx.repo, "sub", ".omc", "graph-runs");
      mkdirSync(join(runsRoot, "old-run", "workspace"), { recursive: true });
      writeFileSync(join(runsRoot, "old-run", "workspace", "a.txt"), "old\n");
      const startIn = (runId: string): ResolvedGraphTarget | undefined =>
        prepareGraphTarget({
          env: ENABLED,
          targetName: "box",
          runsRoot,
          runId,
          repoDir: join(fx.repo, "sub"),
          registryPath: registry,
        });

      expect(startIn(RUN)!.subdir).toBe("sub");
      writeFileSync(join(fx.repo, "stray.txt"), "mine\n");
      expect(() => startIn("run-stray")).toThrow(/uncommitted changes/);
    });

    it("does not overflow the git status buffer on the files of earlier runs, but still refuses a stray untracked file", () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const oldWorkspace = join(fx.repo, ".omc", "graph-runs", "old-run", "workspace");
      mkdirSync(oldWorkspace, { recursive: true });
      const padding = "x".repeat(90);
      for (let index = 0; index < 12_000; index += 1) {
        writeFileSync(join(oldWorkspace, `${String(index).padStart(5, "0")}-${padding}`), "");
      }
      const startIn = (runId: string): ResolvedGraphTarget | undefined =>
        prepareGraphTarget({
          env: ENABLED,
          targetName: "box",
          runsRoot: join(fx.repo, ".omc", "graph-runs"),
          runId,
          repoDir: fx.repo,
          registryPath: fx.registry,
        });

      expect(existsSync(join(startIn(RUN)!.workspace, "hello.txt"))).toBe(true);
      writeFileSync(join(fx.repo, "stray.txt"), "mine\n");
      expect(() => startIn("run-stray")).toThrow(/uncommitted changes/);
    });

    it("keeps an existing workspace when a first start finds no target record yet", () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const first = prepareFor(fx, RUN, "box")!;
      writeFileSync(join(first.workspace, "node-output.txt"), "written by a node\n");
      rmSync(join(fx.runsRoot, RUN, "target.json"));

      const second = prepareFor(fx, RUN, "box")!;

      expect(readFileSync(join(second.workspace, "node-output.txt"), "utf8")).toBe("written by a node\n");
    });

    it("does not run the workspace of an earlier revision after a first start was interrupted before its target record", () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const first = prepareFor(fx, RUN, "box")!;
      // An interrupted first start leaves its extraction but no target record, which is written after it.
      rmSync(join(fx.runsRoot, RUN, "target.json"));
      writeFileSync(join(fx.repo, "hello.txt"), "next\n");
      git(fx.repo, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-am", "next"]);

      const second = prepareFor(fx, RUN, "box")!;

      expect(second.revision).not.toBe(first.revision);
      expect(readFileSync(join(second.workspace, "hello.txt"), "utf8")).toBe("next\n");
    });

    it("leaves no partial workspace when an extraction fails, and the next start extracts again", () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const first = prepareFor(fx, RUN, "box")!;
      rmSync(first.workspace, { recursive: true, force: true });
      // Cut the archive inside the data of hello.txt: tar fails after it has started writing that file.
      const bytes = readFileSync(first.archive);
      writeFileSync(first.archive, bytes.subarray(0, bytes.indexOf("committed") + "committed".length));

      expect(() => prepareFor(fx, RUN, "box")).toThrow(/cannot extract the revision/);
      expect(existsSync(first.workspace)).toBe(false);
      expect(readdirSync(join(fx.runsRoot, RUN)).filter((name) => name.startsWith(".workspace-"))).toEqual([]);

      rmSync(first.archive);
      const again = prepareFor(fx, RUN, "box")!;
      expect(readFileSync(join(again.workspace, "hello.txt"), "utf8")).toBe("committed\n");
    });

    it("still refuses an edited tracked file under a runs root inside the repo", () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      mkdirSync(join(fx.repo, "docs"));
      writeFileSync(join(fx.repo, "docs", "a.md"), "committed\n");
      git(fx.repo, ["add", "docs/a.md"]);
      git(fx.repo, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "docs"]);
      writeFileSync(join(fx.repo, "docs", "a.md"), "edited\n");

      expect(() =>
        prepareGraphTarget({
          env: ENABLED,
          targetName: "box",
          runsRoot: join(fx.repo, "docs"),
          runId: RUN,
          repoDir: fx.repo,
          registryPath: fx.registry,
        }),
      ).toThrow(/uncommitted changes/);
      expect(callsOf("docker")).toEqual([]);
    });
  });

  describe("command nodes", () => {
    it("runs a docker command with the workspace mounted at /work and the command as sh -c", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;

      const output = await executeCommand(resolved, commandDescriptor(RUN, "echo hi"));

      expect(output.outcome).toBe("succeeded");
      const run = callsOf("docker").find((argv) => argv[0] === "run")!;
      expect(run).toEqual(expect.arrayContaining(["--rm", "--cap-drop", "ALL", "-w", "/work"]));
      expect(valueAfter(run, "-v")).toBe(`${resolved.workspace}:/work:rw`);
      expect(run[run.indexOf("--name") + 1]).toMatch(/^omc-graph-/);
      expect(valueAfter(run, "--entrypoint")).toBe("sh");
      expect(run.slice(-3)).toEqual(["img:1", "-c", "echo hi"]);
    });

    it("runs a podman command the same way when the target kind is podman", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "pm", { kind: "podman", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "pm")!;

      const output = await executeCommand(resolved, commandDescriptor(RUN, "echo hi"));

      expect(output.outcome).toBe("succeeded");
      expect(callsOf("docker")).toEqual([]);
      const run = callsOf("podman").find((argv) => argv[0] === "run")!;
      expect(valueAfter(run, "-v")).toBe(`${resolved.workspace}:/work:rw`);
      expect(valueAfter(run, "--entrypoint")).toBe("sh");
      expect(run.slice(-3)).toEqual(["img:1", "-c", "echo hi"]);
    });

    it("starts a command node in the same subdirectory of the workspace when the run starts below the repo root", async () => {
      const fx = fixture();
      mkdirSync(join(fx.repo, "sub"));
      writeFileSync(join(fx.repo, "sub", "inner.txt"), "inner\n");
      git(fx.repo, ["add", "sub/inner.txt"]);
      git(fx.repo, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "sub"]);
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareGraphTarget({
        env: ENABLED,
        targetName: "box",
        runsRoot: fx.runsRoot,
        runId: RUN,
        repoDir: join(fx.repo, "sub"),
        registryPath: fx.registry,
      })!;

      expect(resolved.subdir).toBe("sub");
      expect(readFileSync(join(resolved.workspace, "hello.txt"), "utf8")).toBe("committed\n");
      expect(readFileSync(join(resolved.workdir, "inner.txt"), "utf8")).toBe("inner\n");

      const output = await executeCommand(resolved, commandDescriptor(RUN, "echo hi"));

      expect(output.outcome).toBe("succeeded");
      const run = callsOf("docker").find((argv) => argv[0] === "run")!;
      expect(valueAfter(run, "-w")).toBe("/work/sub");
      expect(valueAfter(run, "-v")).toBe(`${resolved.workspace}:/work:rw`);
    });

    it("adds --userns=keep-id to a podman run of a non-root caller, and to no other run", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "pm", { kind: "podman", image: "img:1" });
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const uid = vi.spyOn(process, "getuid").mockReturnValue(1000);
      try {
        await executeCommand(prepareFor(fx, RUN, "pm")!, commandDescriptor(RUN, "echo hi"));
        await executeCommand(prepareFor(fx, "run-docker", "box")!, commandDescriptor("run-docker", "echo hi"));
        uid.mockReturnValue(0);
        await executeCommand(prepareFor(fx, "run-root", "pm")!, commandDescriptor("run-root", "echo hi"));
      } finally {
        uid.mockRestore();
      }

      const [nonRoot, root] = callsOf("podman").filter((argv) => argv[0] === "run");
      expect(nonRoot).toContain("--userns=keep-id");
      expect(root).not.toContain("--userns=keep-id");
      const docker = callsOf("docker").find((argv) => argv[0] === "run")!;
      expect(docker).not.toContain("--userns=keep-id");
    });

    it("reports in the node result that a timed-out container may still run when its removal fails, but not when it is already gone", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;
      writeFileSync(HANG_FLAG, "");
      writeFileSync(FAIL_FLAG, "Error response from daemon: removal refused\n");

      const failed = await executeCommand(resolved, commandDescriptor(RUN, "sleep 5", 100));

      expect(failed.outcome).toBe("failed");
      const run = callsOf("docker").find((argv) => argv[0] === "run")!;
      const name = run[run.indexOf("--name") + 1]!;
      expect(failed.output_summary).toContain(`removing ${name} failed`);
      expect(failed.output_summary).toContain("removal refused");

      writeFileSync(FAIL_FLAG, "Error: no such container: gone\n");
      const gone = await executeCommand(resolved, commandDescriptor(RUN, "sleep 5", 100));

      expect(gone.output_summary).not.toContain("may still be running");
    });

    it("reports a pod whose removal failed in the node result too, since its delete is refused", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "pod", {
        kind: "kubernetes",
        image: "img:1",
        namespace: "team",
        context: "ctx-a",
      });
      const resolved = prepareFor(fx, RUN, "pod")!;
      writeFileSync(HANG_FLAG, "");
      writeFileSync(FAIL_FLAG, "Error from server: API server unavailable\n");

      const failed = await executeCommand(resolved, commandDescriptor(RUN, "sleep 5", 100));

      const run = callsOf("kubectl").find((argv) => argv.includes("run"))!;
      const pod = run[run.indexOf("run") + 1]!;
      expect(failed.outcome).toBe("failed");
      expect(failed.output_summary).toContain(`removing ${pod} failed`);
      expect(failed.output_summary).toContain("API server unavailable");
    });

    it("forwards GRAPH_* variables by name only, so their values never appear in argv", async () => {
      process.env.GRAPH_TEST_SECRET = "sekret123";
      process.env.CONTAINER_HOST = "ssh://client-only";
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;

      await executeCommand(resolved, commandDescriptor(RUN, "echo $GRAPH_TEST_SECRET"));

      const run = callsOf("docker").find((argv) => argv[0] === "run")!;
      expect(run[run.indexOf("GRAPH_TEST_SECRET") - 1]).toBe("-e");
      expect(run.join(" ")).not.toContain("sekret123");
      // The client reads the values from its own environment; the container gets the names only.
      expect(readFileSync(ENV_LOG, "utf8")).toContain("GRAPH_TEST_SECRET=sekret123");
      expect(readFileSync(ENV_LOG, "utf8")).toContain("CONTAINER_HOST=ssh://client-only");
      expect(run.join(" ")).not.toContain("CONTAINER_HOST");
    });

    it("gives the container client its connection settings, and the container none of them", async () => {
      process.env.CONTAINER_CONNECTION = "remote-machine";
      process.env.SSH_AUTH_SOCK = "/tmp/agent.sock";
      process.env.HTTPS_PROXY = "http://proxy.example:3128";
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "podman", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;

      await executeCommand(resolved, commandDescriptor(RUN, "echo hi"));

      const clientEnv = readFileSync(ENV_LOG, "utf8");
      expect(clientEnv).toContain("CONTAINER_CONNECTION=remote-machine");
      expect(clientEnv).toContain("SSH_AUTH_SOCK=/tmp/agent.sock");
      expect(clientEnv).toContain("HTTPS_PROXY=http://proxy.example:3128");
      const run = callsOf("podman").find((argv) => argv[0] === "run")!;
      expect(run).toContain("--http-proxy=false");
      expect(run.join(" ")).not.toContain("remote-machine");
      expect(run.join(" ")).not.toContain("/tmp/agent.sock");
      expect(run.join(" ")).not.toContain("proxy.example");
    });

    it("runs a kubernetes command through kubectl run with the revision archive on stdin", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "pod", {
        kind: "kubernetes",
        image: "img:1",
        namespace: "team",
        context: "ctx-a",
      });
      const resolved = prepareFor(fx, RUN, "pod")!;

      const output = await executeCommand(resolved, commandDescriptor(RUN, "echo hi"));

      expect(output.outcome).toBe("succeeded");
      const run = callsOf("kubectl").find((argv) => argv.includes("run"))!;
      expect(run).toEqual(
        expect.arrayContaining([
          "--context",
          "ctx-a",
          "-n",
          "team",
          "--rm",
          "-i",
          "--restart=Never",
          "--image=img:1",
        ]),
      );
      expect(run).toContain("--pod-running-timeout=60s");
      expect(run.slice(-7)).toEqual(["sh", "-c", expect.any(String), "sh", "/tmp/omc-work", "", "echo hi"]);
      const stdin = readFileSync(STDIN_FILE).toString("latin1");
      expect(stdin).toContain("hello.txt");
      expect(stdin).toContain("committed");
      expect(stdin).not.toContain("ignored-content");
    });

    it("forwards the idempotency key to a kubernetes pod and the client environment to kubectl, never another GRAPH_* value", async () => {
      process.env.GRAPH_TEST_SECRET = "sekret456";
      const kubeconfig = join(ROOT, "kubeconfig-test");
      process.env.KUBECONFIG = kubeconfig;
      const fx = fixture();
      addGraphTarget(fx.registry, "pod", {
        kind: "kubernetes",
        image: "img:1",
        namespace: "team",
        context: "ctx-a",
      });
      const resolved = prepareFor(fx, RUN, "pod")!;
      const sealed = sealGraphDescriptor({
        descriptor_version: 1,
        run_id: RUN,
        revision_id: `rev-${RUN}`,
        goal: "graph target test",
        nodes: [
          {
            id: "cmd",
            kind: "command",
            title: "Command",
            timeout_ms: 60_000,
            max_attempts: 1,
            effect_policy: { policy: "idempotent", idempotency_key_template: "{run_id}-{node_id}" },
            command: "echo $GRAPH_IDEMPOTENCY_KEY",
          },
        ],
        edges: [],
        entry_node_ids: ["cmd"],
        concurrency_limit: 1,
        terminal_verification_node_id: "cmd",
      });

      await executeCommand(resolved, sealed);

      const run = callsOf("kubectl").find((argv) => argv.includes("run"))!;
      expect(run).toContain(`--env=GRAPH_IDEMPOTENCY_KEY=${RUN}-cmd`);
      expect(run.join(" ")).not.toContain("sekret456");
      expect(readFileSync(KUBECONFIG_LOG, "utf8")).toContain(kubeconfig);
    });

    it("kills a docker node that exceeds its timeout and removes its container by name", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;
      writeFileSync(HANG_FLAG, "");

      const output = await executeCommand(resolved, commandDescriptor(RUN, "sleep 5", 100));

      expect(output.outcome).toBe("failed");
      expect(output.output_summary).toContain("timeout after 100ms");
      const run = callsOf("docker").find((argv) => argv[0] === "run")!;
      expect(callsOf("docker")).toContainEqual(["rm", "-f", run[run.indexOf("--name") + 1]!]);
    });

    it("deletes the pod of a kubernetes node that exceeds its timeout", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "pod", {
        kind: "kubernetes",
        image: "img:1",
        namespace: "team",
        context: "ctx-a",
      });
      const resolved = prepareFor(fx, RUN, "pod")!;
      writeFileSync(HANG_FLAG, "");

      const output = await executeCommand(resolved, commandDescriptor(RUN, "sleep 5", 100));

      expect(output.outcome).toBe("failed");
      expect(output.output_summary).toContain("timeout after 100ms");
      const run = callsOf("kubectl").find((argv) => argv.includes("run"))!;
      const pod = run[run.indexOf("run") + 1]!;
      expect(callsOf("kubectl").some((argv) => argv.includes("delete") && argv.includes(pod))).toBe(true);
    });

    it("leaves the not-copied-back note out for a docker node, whose workspace it writes into", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;

      const output = await executeCommand(resolved, commandDescriptor(RUN, "echo hi"));

      expect(output.output_summary).not.toContain("not copied back");
    });

    it("says in the result that files written by a kubernetes node are not copied back", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "pod", {
        kind: "kubernetes",
        image: "img:1",
        namespace: "team",
        context: "ctx-a",
      });
      const resolved = prepareFor(fx, RUN, "pod")!;

      const output = await executeCommand(resolved, commandDescriptor(RUN, "echo hi"));

      expect(output.output_summary).toContain("files written by this node are not copied back");
    });

    it("does not SIGKILL a process group that is already gone while a slow removal runs", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;
      writeFileSync(HANG_FLAG, "");
      writeFileSync(SLOW_FLAG, "");
      const realKill = process.kill.bind(process);
      // The SIGKILL is recorded and swallowed, so a stray one cannot reach a real process group.
      const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) =>
        signal === "SIGKILL" ? true : realKill(pid, signal),
      );
      try {
        const output = await executeCommand(resolved, commandDescriptor(RUN, "sleep 5", 100));

        expect(output.output_summary).toContain("timeout after 100ms");
        expect(kill.mock.calls.filter(([, signal]) => signal === "SIGKILL")).toEqual([]);
      } finally {
        kill.mockRestore();
      }
    });

    it("returns the node result within the bound when its process group never disappears", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;
      writeFileSync(HANG_FLAG, "");
      const realKill = process.kill.bind(process);
      // A group probe (signal 0 to a negative pid) always succeeds, as for a zombie nobody reaps. The SIGKILL is swallowed.
      const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid < 0 && signal === 0) return true;
        return signal === "SIGKILL" ? true : realKill(pid, signal);
      });
      try {
        const started = Date.now();
        const output = await executeCommand(resolved, commandDescriptor(RUN, "sleep 5", 100));
        expect(output.output_summary).toContain("timeout after 100ms");
        // The wait ends 2 * KILL_ESCALATION_MS (10 s) after the close, so the node settles well inside the test limit.
        expect(Date.now() - started).toBeLessThan(20_000);
      } finally {
        kill.mockRestore();
      }
    }, 30_000);

    it("removes the container that the client creates after SIGTERM, once the client has closed", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;
      writeFileSync(HANG_FLAG, "");

      const output = await executeCommand(resolved, commandDescriptor(RUN, "sleep 5", 100));

      // The early removal runs before the client has created the container, so only the removal after the close removes it.
      expect(callsOf("docker").filter((argv) => argv[0] === "rm")).toHaveLength(2);
      expect(existsSync(CONTAINER_FLAG)).toBe(false);
      expect(output.output_summary).not.toContain("may still be running");
    });

    it("reports the removal after the close as remnant_error when that removal fails", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;
      writeFileSync(HANG_FLAG, "");
      writeFileSync(FAIL_FLAG, "Error response from daemon: removal refused\n");

      const output = await executeCommand(resolved, commandDescriptor(RUN, "sleep 5", 100));

      const run = callsOf("docker").find((argv) => argv[0] === "run")!;
      const name = run[run.indexOf("--name") + 1]!;
      expect(callsOf("docker").filter((argv) => argv[0] === "rm")).toHaveLength(2);
      expect(output.output_summary).toContain(`removing ${name} failed, so it may still be running`);
      expect(output.output_summary).toContain("removal refused");
    });
  });

  describe("agent nodes", () => {
    it("runs the agent SDK in the run workspace, the revision the container reads", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;
      const sealed = sealGraphDescriptor({
        descriptor_version: 1,
        run_id: RUN,
        revision_id: `rev-${RUN}`,
        goal: "graph target test",
        nodes: [
          {
            id: "ask",
            kind: "agent",
            title: "Ask",
            timeout_ms: 60_000,
            max_attempts: 1,
            effect_policy: { policy: "side_effect_free" },
            instructions: "read hello.txt",
          },
        ],
        edges: [],
        entry_node_ids: ["ask"],
        concurrency_limit: 1,
        terminal_verification_node_id: "ask",
      });
      let seenCwd: string | undefined;
      const fakeQuery = (request: unknown): Promise<unknown> => {
        seenCwd = (request as { options: { cwd: string } }).options.cwd;
        return Promise.resolve({ type: "result", subtype: "success", is_error: false, result: "done" });
      };

      const output = await new AgentNodeExecutor(fakeQuery, resolved.workspace).execute(
        contextFor(sealed, "ask"),
      );

      expect(output.outcome).toBe("succeeded");
      expect(seenCwd).toBe(resolved.workspace);
    });
  });

  describe("resume identity", () => {
    it("refuses to resume under another target and appends no journal record", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      addGraphTarget(fx.registry, "pod", {
        kind: "kubernetes",
        image: "img:1",
        namespace: "team",
        context: "ctx-a",
      });
      const first = prepareFor(fx, RUN, "box")!;
      const sealed = commandDescriptor(RUN, "echo hi");
      const result = await runGraph(sealed, {
        runsRoot: fx.runsRoot,
        executors: [new CommandNodeExecutor(process.cwd(), first)],
        prompter: { prompt: async () => "approved" },
      });
      expect(result.terminal).toBe("succeeded");
      const journal = join(fx.runsRoot, RUN, "journal.jsonl");
      const before = readFileSync(journal, "utf8");

      expect(() => prepareFor(fx, RUN, "pod")).toThrow(/was started on graph target "box"/);
      expect(readFileSync(journal, "utf8")).toBe(before);
      expect(prepareFor(fx, RUN, "box")!.workspace).toBe(first.workspace);
    });

    it("refuses to resume a target run at a new revision", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const first = prepareFor(fx, RUN, "box")!;
      const result = await runGraph(commandDescriptor(RUN, "echo hi"), {
        runsRoot: fx.runsRoot,
        executors: [new CommandNodeExecutor(process.cwd(), first)],
        prompter: { prompt: async () => "approved" },
      });
      expect(result.terminal).toBe("succeeded");

      writeFileSync(join(fx.repo, "hello.txt"), "next\n");
      git(fx.repo, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-am", "next"]);

      expect(() => prepareFor(fx, RUN, "box")).toThrow(/revision/);
    });

    it("refuses to resume a run after its target was redefined under the same name", () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      prepareFor(fx, RUN, "box");
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:2" });

      expect(() => prepareFor(fx, RUN, "box")).toThrow(/changed since run/);
    });

    it("refuses a local run resumed on a target and a target run resumed locally", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const localRun = "run-local";
      const localResult = await runGraph(commandDescriptor(localRun, 'node -e "process.exit(0)"'), {
        runsRoot: fx.runsRoot,
        executors: [new CommandNodeExecutor()],
        prompter: { prompt: async () => "approved" },
      });
      expect(localResult.terminal).toBe("succeeded");
      expect(() => prepareFor(fx, localRun, "box")).toThrow(/was started locally/);

      const targetRun = "run-on-target";
      const first = prepareFor(fx, targetRun, "box")!;
      await runGraph(commandDescriptor(targetRun, "echo hi"), {
        runsRoot: fx.runsRoot,
        executors: [new CommandNodeExecutor(process.cwd(), first)],
        prompter: { prompt: async () => "approved" },
      });
      expect(() => prepareFor(fx, targetRun)).toThrow(/was started on graph target "box"/);
    });

    it("resumes a target run on a dirty working tree, on the extraction it already has", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const first = prepareFor(fx, RUN, "box")!;
      const result = await runGraph(commandDescriptor(RUN, "echo hi"), {
        runsRoot: fx.runsRoot,
        executors: [new CommandNodeExecutor(process.cwd(), first)],
        prompter: { prompt: async () => "approved" },
      });
      expect(result.terminal).toBe("succeeded");

      writeFileSync(join(fx.repo, "hello.txt"), "edited\n");

      const resumed = prepareFor(fx, RUN, "box")!;
      expect(resumed.workspace).toBe(first.workspace);
      expect(readFileSync(join(resumed.workspace, "hello.txt"), "utf8")).toBe("committed\n");
    });

    it("rewrites the missing source archive when a target run resumes, so a kubernetes node gets the revision", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "pod", {
        kind: "kubernetes",
        image: "img:1",
        namespace: "team",
        context: "ctx-a",
      });
      const first = prepareFor(fx, RUN, "pod")!;
      rmSync(first.archive);

      const resumed = prepareFor(fx, RUN, "pod")!;
      expect(existsSync(resumed.archive)).toBe(true);
      const output = await executeCommand(resumed, commandDescriptor(RUN, "echo hi"));

      expect(output.outcome).toBe("succeeded");
      expect(readFileSync(STDIN_FILE).toString("latin1")).toContain("committed");
    });
  });

  describe("signal cleanup", () => {
    // Keep this last in the file: an interrupt sets the module's interrupted flag for the rest of the process.
    it("removes the container of a stopped docker node before the run exits, without SIGKILL to a gone group", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;
      writeFileSync(HANG_FLAG, "");
      // Slow removals: the run must wait for both (after SIGTERM, and after the close) and the escalation must not fire.
      writeFileSync(SLOW_FLAG, "");
      const realKill = process.kill.bind(process);
      const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) =>
        signal === "SIGKILL" ? true : realKill(pid, signal),
      );
      process.env.OMC_GRAPH_SIGNAL_CLEANUP = "1";
      const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
      const listenersBefore = process.listeners("SIGINT");
      try {
        installGraphSignalCleanup();
        // Only the handler this test installed: a real signal would reach every listener of the test worker.
        const onSigint = process
          .listeners("SIGINT")
          .find((listener) => !listenersBefore.includes(listener))!;
        void executeCommand(resolved, commandDescriptor(RUN, "sleep 5", 60_000));
        await waitFor(() => callsOf("docker").some((argv) => argv[0] === "run"));
        const run = callsOf("docker").find((argv) => argv[0] === "run")!;

        onSigint("SIGINT");

        await waitFor(() => exit.mock.calls.length > 0);
        expect(callsOf("docker")).toContainEqual(["rm", "-f", run[run.indexOf("--name") + 1]!]);
        // Both removals ran before the exit: the early one and the one after the close.
        expect(callsOf("docker").filter((argv) => argv[0] === "rm")).toHaveLength(2);
        expect(kill.mock.calls.filter(([pid, signal]) => pid < 0 && signal === "SIGKILL")).toEqual([]);
        expect(exit).toHaveBeenCalledWith(130);
      } finally {
        delete process.env.OMC_GRAPH_SIGNAL_CLEANUP;
        kill.mockRestore();
        exit.mockRestore();
      }
    }, 30_000);
  });
});

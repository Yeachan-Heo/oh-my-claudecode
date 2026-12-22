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
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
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
let counter = 0;
const savedPath = process.env.PATH;

/**
 * Fake runtime. Its config comes from files, not environment: the command executor passes only the
 * allowlisted environment to the client it spawns. `run` reads stdin into STDIN_FILE, then hangs
 * while the hang flag exists; every other call records its argv and the KUBECONFIG it was given.
 */
function fakeScript(): string {
  return `#!/bin/sh
{ basename "$0"; printf '%s\\n' "$@"; echo '---'; } >> "${CALL_LOG}"
printf '%s\\n' "$KUBECONFIG" >> "${KUBECONFIG_LOG}"
case " $* " in
  *" run "*)
    cat > "${STDIN_FILE}"
    if [ -f "${HANG_FLAG}" ]; then sleep 30; fi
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
    .map((chunk) => chunk.split("\n").filter((line) => line !== ""))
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
  return new CommandNodeExecutor(resolved).execute(contextFor(sealed, "cmd"));
}

/** Value that follows `flag` in an argv, failing the test when the flag is absent. */
function valueAfter(argv: readonly string[], flag: string): string {
  const index = argv.indexOf(flag);
  expect(index).toBeGreaterThanOrEqual(0);
  return argv[index + 1]!;
}

describe.skipIf(!POSIX)("graph execution targets", () => {
  beforeAll(() => {
    ROOT = realpathSync(mkdtempSync(join(tmpdir(), "graph-targets-test-")));
    BIN = join(ROOT, "bin");
    CALL_LOG = join(ROOT, "calls.log");
    STDIN_FILE = join(ROOT, "stdin.bin");
    HANG_FLAG = join(ROOT, "hang");
    KUBECONFIG_LOG = join(ROOT, "kubeconfig.log");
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
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    rmSync(HANG_FLAG, { force: true });
    delete process.env.GRAPH_TEST_SECRET;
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
      expect(existsSync(join(fx.runsRoot, RUN, "workspace"))).toBe(false);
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
          executors: [new CommandNodeExecutor(resolved)],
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
      expect(run.slice(-4)).toEqual(["img:1", "sh", "-c", "echo hi"]);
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
      expect(run.slice(-4)).toEqual(["img:1", "sh", "-c", "echo hi"]);
    });

    it("forwards GRAPH_* variables by name only, so their values never appear in argv", async () => {
      process.env.GRAPH_TEST_SECRET = "sekret123";
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;

      await executeCommand(resolved, commandDescriptor(RUN, "echo $GRAPH_TEST_SECRET"));

      const run = callsOf("docker").find((argv) => argv[0] === "run")!;
      expect(run[run.indexOf("GRAPH_TEST_SECRET") - 1]).toBe("-e");
      expect(run.join(" ")).not.toContain("sekret123");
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
      expect(run.slice(-5)).toEqual(["sh", "-c", expect.any(String), "sh", "echo hi"]);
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

    it("says in the result that files written by the node are not copied back", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;

      const output = await executeCommand(resolved, commandDescriptor(RUN, "echo hi"));

      expect(output.output_summary).toContain("not copied back");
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
        executors: [new CommandNodeExecutor(first)],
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
        executors: [new CommandNodeExecutor(first)],
        prompter: { prompt: async () => "approved" },
      });
      expect(result.terminal).toBe("succeeded");

      writeFileSync(join(fx.repo, "hello.txt"), "next\n");
      git(fx.repo, ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-am", "next"]);

      expect(() => prepareFor(fx, RUN, "box")).toThrow(/revision/);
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
        executors: [new CommandNodeExecutor(first)],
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
        executors: [new CommandNodeExecutor(first)],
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
    it("removes the container of a stopped docker node before the run exits", async () => {
      const fx = fixture();
      addGraphTarget(fx.registry, "box", { kind: "docker", image: "img:1" });
      const resolved = prepareFor(fx, RUN, "box")!;
      writeFileSync(HANG_FLAG, "");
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
        expect(exit).toHaveBeenCalledWith(130);
      } finally {
        delete process.env.OMC_GRAPH_SIGNAL_CLEANUP;
        exit.mockRestore();
      }
    });
  });
});

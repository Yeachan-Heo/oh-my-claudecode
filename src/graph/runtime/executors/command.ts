/**
 * Command node executor for graph runtime v2.
 *
 * Spawns the node's command via a platform shell and reports an outcome
 * object — command failures (non-zero exit, timeout, spawn infra errors)
 * are reported as `failed` outcomes, never thrown. Terminal-success
 * evidence duty stays with the runner/scheduler.
 *
 * Trust model: the descriptor author holds code-execution authority over
 * this host — commands are arbitrary shell lines, so no sandboxing is
 * attempted. What IS bounded here is ambient secret exposure: the child
 * inherits only an allowlisted environment (see CHILD_ENV_ALLOWLIST), not
 * the host's full environment.
 */

import { childEnv } from "../../../utils/windows-search.js";
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createReadStream } from "node:fs";

import type {
  ExecutableKind,
  NodeExecutionContext,
  NodeExecutionOutput,
  NodeExecutor,
} from "../types.js";
import type { GraphCommandNode, GraphEvidenceReference } from "../../types.js";
import { buildCommandEnv, idempotencyKeyFor } from "./authority.js";
import {
  graphTargetCommandLaunch,
  type ResolvedGraphTarget,
  type TargetCommandLaunch,
} from "../targets.js";

/** Per-stream captured output cap; the TAIL is kept. */
export const STREAM_TAIL_CHARS = 2000;

/** Grace period after the first kill before escalating to a hard kill. */
const KILL_ESCALATION_MS = 5000;

/** How often the signal cleanup checks whether a closed command's process group is gone. */
const GROUP_POLL_MS = 50;

/** Limit for one runtime call that removes a timed-out container or pod. */
const REMOVE_TIMEOUT_MS = 30_000;

/** Pause before a removal that answered "already in progress" is tried once more. */
const REMOVE_RETRY_MS = 1000;

/** Longest time one removal takes: two calls of REMOVE_TIMEOUT_MS with the pause between them. */
const REMOVE_CALL_MS = REMOVE_TIMEOUT_MS * 2 + REMOVE_RETRY_MS;

/** Runtime answer for a container that is already gone (docker and podman). */
const NO_SUCH_CONTAINER = /no such container/i;

/** Runtime answer while another removal of the same container still runs (docker and podman). */
const ALREADY_IN_PROGRESS = /already in progress/i;

// Graph run signal cleanup. Active only when OMC_GRAPH_SIGNAL_CLEANUP is exactly "1";
// any other value keeps the upstream behavior (no handlers, no AbortSignal, no child tracking).
const graphSignalState = { interrupted: false };
// Each target child carries the call that removes its container or pod, so an interrupt removes it too, and
// the promise of its close, created at start: a close that came before the interrupt still counts.
interface GraphActiveChild {
  readonly removeRemnants?: () => Promise<string | undefined>;
  readonly closed: Promise<void>;
}
const graphActiveChildren = new Map<ChildProcess, GraphActiveChild>();

function graphSignalCleanupEnabled(): boolean {
  return process.env.OMC_GRAPH_SIGNAL_CLEANUP === "1";
}

/**
 * Installs SIGINT and SIGTERM handlers for one graph run. Returns the
 * AbortSignal the runner observes, or undefined while the switch is off.
 * On the first signal the active command children get SIGTERM, then SIGKILL
 * after KILL_ESCALATION_MS, and the process exits once they have closed
 * (130 for SIGINT, 143 for SIGTERM).
 */
export function installGraphSignalCleanup(): AbortSignal | undefined {
  if (!graphSignalCleanupEnabled()) {
    return undefined;
  }
  const controller = new AbortController();
  const interrupt = (signalName: NodeJS.Signals): void => {
    if (graphSignalState.interrupted) {
      return;
    }
    graphSignalState.interrupted = true;
    const exitCode = signalName === "SIGINT" ? 130 : 143;
    controller.abort(new Error(`graph run interrupted by ${signalName}`));
    const children = [...graphActiveChildren];
    if (children.length === 0) {
      process.exit(exitCode);
    }
    let open = children.length;
    // A target child is removed twice, one call after the other (after SIGTERM, and after close): each removal takes
    // at most REMOVE_CALL_MS.
    const removalWindow = children.some(([, active]) => active.removeRemnants !== undefined)
      ? REMOVE_CALL_MS * 2
      : 0;
    const hardDeadline = setTimeout(() => process.exit(exitCode), KILL_ESCALATION_MS * 2 + removalWindow);
    for (const [child, { removeRemnants, closed }] of children) {
      terminateProcessTree(child, "SIGTERM");
      const escalation = setTimeout(() => killSurvivors(child), KILL_ESCALATION_MS);
      // Early removal: the client may not have created its container or pod yet, so the removal after close decides.
      const early: Promise<unknown> = removeRemnants?.() ?? Promise.resolve();
      void closed.then(() => {
        // The shell closing does not prove that its descendants stopped: one that ignores SIGTERM and has
        // closed or ignored stdio outlives it. The escalation timer sends SIGKILL to what is left.
        const groupGone = new Promise<void>((done) => onProcessGroupGone(child, escalation, () => done()));
        // The removal after close starts only once the early one has ended, so the two never run at once.
        const removed = early.then(() => removeRemnants?.());
        // A child counts as done only when its process group is gone and its removal has ended.
        void Promise.all([groupGone, removed]).then(() => {
          open -= 1;
          if (open === 0) {
            clearTimeout(hardDeadline);
            process.exit(exitCode);
          }
        });
      });
    }
  };
  process.once("SIGINT", () => interrupt("SIGINT"));
  process.once("SIGTERM", () => interrupt("SIGTERM"));
  return controller.signal;
}

/**
 * Output shape for command attempts. Extends the frozen
 * NodeExecutionOutput with the idempotency key computed for idempotent
 * effect policies (structurally compatible; see team-lead note).
 */
export interface CommandExecutionOutput extends NodeExecutionOutput {
  readonly external_idempotency_key?: string;
}

interface CommandRunResult {
  readonly timed_out: boolean;
  /** null when killed by a signal or the process never spawned. */
  readonly exit_code: number | null;
  readonly infra_error?: string;
  /** Set when the removal of a timed-out container or pod failed: a sentence for the node result. */
  readonly remnant_error?: string;
}

/** Keeps only the trailing STREAM_TAIL_CHARS of one output stream. */
class StreamTail {
  private content = "";

  append(chunk: string): void {
    const combined = this.content + chunk;
    this.content =
      combined.length > STREAM_TAIL_CHARS
        ? combined.slice(combined.length - STREAM_TAIL_CHARS)
        : combined;
  }

  excerpt(): string {
    return this.content.trim();
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Best-effort termination of the whole process tree.
 *
 * On Windows, `taskkill /F /T` is the tree kill and serves as both soft
 * and hard kill. On POSIX the command runs under `sh -c`, which does NOT
 * exec-replace itself for compound commands: a plain child.kill() reaches
 * only the shell PID while grandchildren survive holding the stdio pipes
 * ("close" never fires). The shell is therefore spawned DETACHED (own
 * process group) and kills address the NEGATIVE pid - the whole group.
 */
function terminateProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    if (child.pid === undefined) {
      return;
    }
    try {
      // ponytail: taskkill tree-kill covers shell+grandchildren; Job Objects
      // are the upgrade path if detached/detached-process cases appear.
      spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" });
    } catch {
      // Nothing further to do; the run result already reports failure.
    }
    return;
  }
  if (child.pid === undefined) {
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Group kill refused (no such group); fall back to the shell PID.
    try {
      child.kill(signal);
    } catch {
      // Process already gone.
    }
  }
}

/**
 * True while a process of the child's process group exists (POSIX: signal 0 to the negative pid).
 * Windows has no process group here: `taskkill /T` is the tree kill, so the group counts as gone.
 */
function processGroupExists(child: ChildProcess): boolean {
  if (process.platform === "win32" || child.pid === undefined) {
    return false;
  }
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Sends SIGKILL to the child's group only while the group still exists: a group that is gone is never signalled,
 * since its id may be reused. Windows always gets it, because taskkill is idempotent.
 */
function killSurvivors(child: ChildProcess): void {
  if (process.platform === "win32" || processGroupExists(child)) {
    terminateProcessTree(child, "SIGKILL");
  }
}

/**
 * Calls `onGone` once the child's process group no longer exists, polling every GROUP_POLL_MS. The escalation
 * timer is cleared at that moment, so it never signals a group that is gone. A group that still exists
 * 2 * KILL_ESCALATION_MS later (a zombie nobody reaps, or a process of another user: EPERM) counts as gone, so a
 * node never waits on it forever.
 */
function onProcessGroupGone(
  child: ChildProcess,
  escalation: ReturnType<typeof setTimeout> | undefined,
  onGone: () => void,
): void {
  let poll: ReturnType<typeof setInterval> | undefined;
  let bound: ReturnType<typeof setTimeout> | undefined;
  const finish = (): void => {
    clearInterval(poll);
    clearTimeout(bound);
    if (escalation !== undefined) {
      clearTimeout(escalation);
    }
    onGone();
  };
  if (!processGroupExists(child)) {
    finish();
    return;
  }
  poll = setInterval(() => {
    if (!processGroupExists(child)) {
      finish();
    }
  }, GROUP_POLL_MS);
  bound = setTimeout(finish, KILL_ESCALATION_MS * 2);
}

/** How one command attempt starts: the client process, and what a timeout removes beyond that process. */
interface CommandLaunch {
  /** Starts the client; throws when it cannot be spawned. */
  readonly start: () => ChildProcess;
  /** Removes the container or pod a stopped client may have left behind. Resolves with the failure sentence, never rejects. */
  readonly removeRemnants?: () => Promise<string | undefined>;
}

/**
 * Runtime call that removes a container or pod. Resolves with a sentence when the removal failed, so the node
 * result tells that the container or pod may still run. A container that is already gone is not an error.
 * "Already in progress" means another removal of the same container runs: the call is tried once more after
 * REMOVE_RETRY_MS, and only that second failure is reported.
 */
function removeTargetRemnants(
  launch: TargetCommandLaunch,
  env: NodeJS.ProcessEnv,
  retry = true,
): Promise<string | undefined> {
  return new Promise<string | undefined>((done) => {
    execFile(
      launch.binary,
      [...launch.removeArgv],
      { env, windowsHide: true, timeout: REMOVE_TIMEOUT_MS },
      (error, _stdout, stderr) => {
        if (error === null) {
          done(undefined);
          return;
        }
        const detail = String(stderr).trim() || error.message;
        if (NO_SUCH_CONTAINER.test(detail)) {
          done(undefined);
          return;
        }
        if (retry && ALREADY_IN_PROGRESS.test(detail)) {
          setTimeout(() => done(removeTargetRemnants(launch, env, false)), REMOVE_RETRY_MS);
          return;
        }
        done(`removing ${launch.name} failed, so it may still be running: ${detail}`);
      },
    );
  });
}

/** Starts the target client with the forwarded environment; a revision archive goes to its stdin. */
function startTargetClient(launch: TargetCommandLaunch, env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(launch.binary, [...launch.argv], {
    windowsHide: true,
    cwd: process.cwd(),
    env,
    stdio: [launch.stdinArchive === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    // Same process-group rule as the local shell: the timeout kill addresses the whole group.
    ...(process.platform === "win32" ? {} : { detached: true }),
  });
  if (launch.stdinArchive !== undefined && child.stdin) {
    const source = createReadStream(launch.stdinArchive);
    // The pod may stop reading before the archive ends: a closed pipe is not an error of this attempt.
    child.stdin.on("error", () => source.destroy());
    source.on("error", () => child.stdin?.destroy());
    source.pipe(child.stdin);
  }
  return child;
}

/**
 * Runs one client process and collects its outcome. A timed-out attempt settles only after its process
 * group is gone and the target's container or pod is removed once the client has closed.
 */
function runCommandProcess(
  launch: CommandLaunch,
  timeoutMs: number,
  stdoutTail: StreamTail,
  stderrTail: StreamTail,
): Promise<CommandRunResult> {
  return new Promise<CommandRunResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = launch.start();
    } catch (error) {
      resolve({ timed_out: false, exit_code: null, infra_error: describeError(error) });
      return;
    }

    // Tracked for the signal cleanup; a no-op while OMC_GRAPH_SIGNAL_CLEANUP is off.
    if (graphSignalCleanupEnabled()) {
      const closed = new Promise<void>((done) => {
        child.once("close", () => done());
        child.once("error", () => done());
      });
      graphActiveChildren.set(child, { removeRemnants: launch.removeRemnants, closed });
    }
    let settled = false;
    let timedOut = false;
    let exitCode: number | null = null;
    let infraError: string | undefined;
    let escalationTimer: ReturnType<typeof setTimeout> | undefined;
    let remnantError: string | undefined;
    // The early removal of a timed-out attempt; the removal after close waits for it.
    let earlyRemoval: Promise<unknown> = Promise.resolve();

    const settle = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      graphActiveChildren.delete(child);
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (escalationTimer !== undefined) clearTimeout(escalationTimer);
      resolve({ timed_out: timedOut, exit_code: exitCode, infra_error: infraError, remnant_error: remnantError });
    };

    if (child.stdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => stdoutTail.append(chunk));
    }
    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => stderrTail.append(chunk));
    }

    child.on("error", (error: Error) => {
      infraError = describeError(error);
      settle();
    });

    child.on("close", (code) => {
      exitCode = code;
      if (!timedOut) {
        settle();
        return;
      }
      // Settling waits until the process group is gone (the escalation timer is cleared then, so it cannot signal
      // a group that is gone, or the bound ends the wait) and until the removal after close has ended: its result
      // decides remnant_error. That removal starts only after the early one, so the two never run at once.
      const groupGone = new Promise<void>((done) => onProcessGroupGone(child, escalationTimer, () => done()));
      const removed = earlyRemoval
        .then(() => launch.removeRemnants?.())
        .then((detail) => {
          remnantError = detail;
        });
      void Promise.all([groupGone, removed]).then(settle);
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      // Soft kill first: SIGTERM to the whole process group (POSIX) or the
      // taskkill tree kill (Windows). Escalation below applies SIGKILL.
      try {
        terminateProcessTree(child, "SIGTERM");
      } catch {
        // Soft kill refused; escalation below applies the hard kill.
      }
      if (launch.removeRemnants !== undefined) {
        // Early removal: the client may not have created its container or pod yet, so the removal after close decides.
        earlyRemoval = launch.removeRemnants();
      }
      escalationTimer = setTimeout(() => {
        if (!settled) {
          killSurvivors(child);
        }
      }, KILL_ESCALATION_MS);
    }, timeoutMs);
  });
}

/**
 * Not named `runCommand`: that name is a reserved convention in
 * tests/lint/windows-hide-hooks.test.ts for `(command, args)` git-forwarding
 * helpers; this executor runs arbitrary shell lines instead (see trust model).
 */
function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  stdoutTail: StreamTail,
  stderrTail: StreamTail,
  idempotencyKey?: string,
): Promise<CommandRunResult> {
  return runCommandProcess(
    {
      start: () =>
        spawn(command, {
          shell: true,
          windowsHide: true,
          cwd,
          env: childEnv(buildCommandEnv(idempotencyKey)),
          stdio: ["ignore", "pipe", "pipe"],
          // Detached => own process group => the NEGATIVE-pid group kill in
          // terminateProcessTree can reach grandchildren, not just the shell.
          ...(process.platform === "win32" ? {} : { detached: true }),
        }),
    },
    timeoutMs,
    stdoutTail,
    stderrTail,
  );
}

/**
 * Settings the container client needs to reach its daemon or cluster (kubeconfig, docker host and
 * credentials, the podman runtime directory and connection, the ssh agent, proxies). Only the client gets them: a container never does.
 */
const TARGET_CLIENT_ENV_ALLOWLIST = [
  "KUBECONFIG",
  "DOCKER_HOST",
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "XDG_RUNTIME_DIR",
  "CONTAINER_HOST",
  "CONTAINER_CONNECTION",
  "SSH_AUTH_SOCK",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
] as const;

function targetClientEnv(): NodeJS.ProcessEnv {
  const client: NodeJS.ProcessEnv = {};
  for (const key of TARGET_CLIENT_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) client[key] = value;
  }
  return client;
}

/**
 * Runs a command node on a container or Kubernetes target. The client gets the GRAPH_* variables and the
 * target client settings; a container gets only the names of the GRAPH_* variables, a pod only the
 * idempotency key. A launch that cannot be built is an infra error.
 */
function runTargetCommand(
  target: ResolvedGraphTarget,
  runId: string,
  node: GraphCommandNode,
  stdoutTail: StreamTail,
  stderrTail: StreamTail,
  idempotencyKey?: string,
): Promise<CommandRunResult> {
  const commandEnv = buildCommandEnv(idempotencyKey);
  const env = childEnv({ ...commandEnv, ...targetClientEnv() });
  const envNames = Object.keys(commandEnv).filter((key) => key.startsWith("GRAPH_"));
  let launch: TargetCommandLaunch;
  try {
    launch = graphTargetCommandLaunch(target, {
      runId,
      nodeId: node.id,
      command: node.command,
      timeoutMs: node.timeout_ms,
      envNames,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
  } catch (error) {
    return Promise.resolve({ timed_out: false, exit_code: null, infra_error: describeError(error) });
  }
  return runCommandProcess(
    {
      start: () => startTargetClient(launch, env),
      removeRemnants: () => removeTargetRemnants(launch, env),
    },
    node.timeout_ms,
    stdoutTail,
    stderrTail,
  );
}

export class CommandNodeExecutor implements NodeExecutor {
  readonly kinds: readonly ExecutableKind[] = ["command"];

  private readonly target?: ResolvedGraphTarget;
  private readonly cwd: string;

  /**
   * Without a target, command nodes run on this host through the local shell in `cwd`.
   * With a target, command nodes run through that target's client.
   */
  constructor(targetOrCwd?: ResolvedGraphTarget | string, cwd: string = process.cwd()) {
    if (typeof targetOrCwd === "string") {
      this.cwd = targetOrCwd;
    } else {
      this.target = targetOrCwd;
      this.cwd = cwd;
    }
  }

  async execute(context: NodeExecutionContext): Promise<NodeExecutionOutput> {
    const dispatched = context.node;
    if (dispatched.kind !== "command") {
      throw new Error(
        `CommandNodeExecutor cannot execute node kind "${dispatched.kind}" (${dispatched.id})`,
      );
    }
    const node: GraphCommandNode = dispatched;
    // After an interrupt no node starts and no result is committed: the promise never settles,
    // so the journal keeps the last committed transition.
    if (graphSignalState.interrupted) {
      return new Promise(() => {});
    }

    const startedAtMs = Date.now();
    const stdoutTail = new StreamTail();
    const stderrTail = new StreamTail();
    if (node.effect_policy.policy === "reconcile") {
      return {
        outcome: "failed",
        output_summary: "reconcile policy requires a custom executor",
        evidence_refs: [{ kind: "command", ref: node.command }],
      };
    }
    const externalIdempotencyKey = idempotencyKeyFor(context);
    const result =
      this.target === undefined
        ? await runShellCommand(
            node.command,
            this.cwd,
            node.timeout_ms,
            stdoutTail,
            stderrTail,
            externalIdempotencyKey,
          )
        : await runTargetCommand(
            this.target,
            context.descriptor.run_id,
            node,
            stdoutTail,
            stderrTail,
            externalIdempotencyKey,
          );
    // A node whose child was stopped by the interrupt must not commit its result (that would
    // journal "failed exit=143" for an interrupted node). Its promise never settles.
    if (graphSignalState.interrupted) {
      return new Promise(() => {});
    }
    const durationMs = Date.now() - startedAtMs;

    const succeeded =
      !result.infra_error && !result.timed_out && result.exit_code === 0;
    const outcome: NodeExecutionOutput["outcome"] = succeeded ? "succeeded" : "failed";

    const baseStats = `exit=${result.exit_code ?? "none"} duration_ms=${durationMs}`;

    const summaryParts: string[] = [];
    if (result.timed_out) {
      summaryParts.push(`timeout after ${node.timeout_ms}ms`);
    }
    if (result.remnant_error !== undefined) {
      summaryParts.push(result.remnant_error);
    }
    if (result.infra_error) {
      summaryParts.push(`spawn infra error: ${result.infra_error}`);
    }
    summaryParts.push(baseStats);
    if (this.target !== undefined && this.target.target.kind === "kubernetes") {
      summaryParts.push(
        `${this.target.target.kind} target ${this.target.name}: files written by this node are not copied back`,
      );
    }

    const evidenceRefs: GraphEvidenceReference[] = [
      { kind: "command", ref: node.command, summary: baseStats },
    ];

    const stdoutExcerpt = stdoutTail.excerpt();
    if (stdoutExcerpt) {
      summaryParts.push(`stdout tail: ${stdoutExcerpt}`);
      evidenceRefs.push({
        kind: "command",
        ref: `stdout:${node.command}`,
        summary: stdoutExcerpt,
      });
    }
    const stderrExcerpt = stderrTail.excerpt();
    if (stderrExcerpt) {
      summaryParts.push(`stderr tail: ${stderrExcerpt}`);
      evidenceRefs.push({
        kind: "command",
        ref: `stderr:${node.command}`,
        summary: stderrExcerpt,
      });
    }

    const output: CommandExecutionOutput = {
      outcome,
      output_summary: summaryParts.join("; "),
      evidence_refs: evidenceRefs,
      ...(externalIdempotencyKey === undefined
        ? {}
        : { external_idempotency_key: externalIdempotencyKey }),
    };
    return output;
  }
}

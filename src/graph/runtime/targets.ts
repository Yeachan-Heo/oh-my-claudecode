/**
 * Graph execution targets (OMC_GRAPH_TARGETS=1).
 *
 * A named target runs `command` nodes in a Docker or Podman container, or in a Kubernetes pod.
 * Targets are registered in `.omc/graph-targets.json` and selected per run with `--target NAME`.
 * Without a target a run stays local, as before. Everything here sits behind the switch.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { atomicWriteFileSync } from "../../lib/atomic-write.js";
import { getOmcRoot } from "../../lib/worktree-paths.js";
import {
  buildContainerRemoveArgv,
  buildContainerRunArgv,
  isContainerImageReference,
} from "../../team/container-launch.js";
import { resolveRunDirHandle } from "./run-dir.js";
import type { RunDirHandle } from "./run-dir.js";
import { readContainedFileNoFollow, withContainedOperations } from "./safe-fs.js";

export const GRAPH_TARGETS_SWITCH = "OMC_GRAPH_TARGETS";

/** A registered target. The local run is the absence of a target, so it is not a kind here. */
export type GraphTarget =
  | { readonly kind: "docker"; readonly image: string }
  | { readonly kind: "podman"; readonly image: string }
  | {
      readonly kind: "kubernetes";
      readonly image: string;
      readonly namespace: string;
      readonly context: string;
    };

/** Refusal of a target operation: switch off, unknown or invalid target, dirty tree, resume mismatch. */
export class GraphTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphTargetError";
  }
}

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const TAR_TIMEOUT_MS = 120_000;
const TARGET_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const KUBE_NAMESPACE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const KUBE_CONTEXT = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/;

export function graphTargetsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env[GRAPH_TARGETS_SWITCH] === "1";
}

export function assertGraphTargetsEnabled(env: NodeJS.ProcessEnv): void {
  if (!graphTargetsEnabled(env)) {
    throw new GraphTargetError(`graph targets are disabled: set ${GRAPH_TARGETS_SWITCH}=1`);
  }
}

/** Repo root of `cwd`, or `cwd` itself outside a git repository. */
function repoTopLevel(cwd: string): string {
  try {
    return gitOutput(cwd, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    return cwd;
  }
}

/** Registry location for the project in `cwd`: the OMC state root of its repo, so a start below the root uses the same file. */
export function graphTargetRegistryPath(cwd: string): string {
  return join(getOmcRoot(repoTopLevel(cwd)), "graph-targets.json");
}

/** Validates one registry entry and returns it in its canonical shape. */
export function parseGraphTarget(value: unknown): GraphTarget {
  if (typeof value !== "object" || value === null) {
    throw new GraphTargetError("graph target must be an object");
  }
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (kind !== "docker" && kind !== "podman" && kind !== "kubernetes") {
    throw new GraphTargetError(`unknown target kind ${JSON.stringify(kind)}`);
  }
  const image = record.image;
  if (typeof image !== "string" || !isContainerImageReference(image)) {
    throw new GraphTargetError(`invalid image reference ${JSON.stringify(image)}`);
  }
  if (kind !== "kubernetes") {
    return { kind, image };
  }
  const { namespace, context } = record;
  if (typeof namespace !== "string" || !KUBE_NAMESPACE.test(namespace)) {
    throw new GraphTargetError(`invalid kubernetes namespace ${JSON.stringify(namespace)}`);
  }
  if (typeof context !== "string" || !KUBE_CONTEXT.test(context)) {
    throw new GraphTargetError(`invalid kubectl context ${JSON.stringify(context)}`);
  }
  return { kind, image, namespace, context };
}

/** Named targets in the registry file; a missing file is an empty registry. */
export function listGraphTargets(registryPath: string): Record<string, GraphTarget> {
  if (!existsSync(registryPath)) return {};
  const parsed: unknown = JSON.parse(readFileSync(registryPath, "utf8"));
  const targets = (parsed as { targets?: unknown } | null)?.targets;
  if (typeof targets !== "object" || targets === null || Array.isArray(targets)) {
    throw new GraphTargetError(`graph target registry is malformed: ${registryPath}`);
  }
  const entries: Record<string, GraphTarget> = {};
  for (const [name, value] of Object.entries(targets)) {
    entries[name] = parseGraphTarget(value);
  }
  return entries;
}

function writeRegistry(registryPath: string, targets: Record<string, GraphTarget>): void {
  const content = `${JSON.stringify({ targets }, null, 2)}\n`;
  atomicWriteFileSync(registryPath, content);
}

function assertTargetName(name: string): void {
  if (!TARGET_NAME.test(name)) {
    throw new GraphTargetError(`invalid graph target name ${JSON.stringify(name)}`);
  }
}

/** Adds or replaces a named target. `value` is validated before anything is written. */
export function addGraphTarget(registryPath: string, name: string, value: unknown): void {
  assertTargetName(name);
  const target = parseGraphTarget(value);
  const targets = listGraphTargets(registryPath);
  targets[name] = target;
  writeRegistry(registryPath, targets);
}

/** Removes a named target; runs already started on it keep the target they recorded. */
export function removeGraphTarget(registryPath: string, name: string): void {
  const targets = listGraphTargets(registryPath);
  if (!Object.prototype.hasOwnProperty.call(targets, name)) {
    throw new GraphTargetError(`unknown graph target ${JSON.stringify(name)}`);
  }
  delete targets[name];
  writeRegistry(registryPath, targets);
}

/** The target a run uses, with the revision it executes and the run-local copy of that revision. */
export interface ResolvedGraphTarget {
  readonly name: string;
  readonly target: GraphTarget;
  /** Full commit id of the committed HEAD that the run executes. */
  readonly revision: string;
  /**
   * Run-local extraction of the revision: container nodes mount it read-write and the agent SDK reads it.
   * Files that a node writes stay there, so later nodes and resumed attempts see them.
   */
  readonly workspace: string;
  /**
   * `git archive` of the revision: extracted into the workspace, streamed to kubectl. It is not a checkout:
   * files marked export-ignore are absent, export-subst is expanded, submodule directories are empty and there is no .git.
   */
  readonly archive: string;
  /** Host path of the directory nodes start in: the workspace, or its subdirectory when the run started below the repo root. */
  readonly workdir: string;
  /** Start directory relative to the repo root with `/` separators; empty at the root. */
  readonly subdir: string;
}

export interface PrepareGraphTargetOptions {
  readonly env: NodeJS.ProcessEnv;
  /** Named target from the registry; undefined keeps the run local. */
  readonly targetName?: string;
  readonly runsRoot: string;
  readonly runId: string;
  /** Directory the run starts in. The committed HEAD of its repository is executed; the directory is the node start directory. */
  readonly repoDir: string;
  readonly registryPath: string;
  /** OMC state root of the run. Its state/graph-runs directory is runtime state, so it does not count as a change. */
  readonly stateRoot?: string;
}

function gitOutput(cwd: string, args: readonly string[]): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new GraphTargetError(`git ${args[0]} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Run-directory file that records the target and the revision a run started on. */
const TARGET_RECORD_FILE = "target.json";

interface TargetRecord {
  readonly name: string;
  readonly target: GraphTarget;
  readonly revision: string;
}

function readTargetRecord(runDir: RunDirHandle): TargetRecord | undefined {
  let raw: string;
  try {
    raw = readContainedFileNoFollow(runDir, TARGET_RECORD_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || value === null) {
    throw new GraphTargetError("target record of this run is malformed");
  }
  const { name, revision, target } = value as Record<string, unknown>;
  if (typeof name !== "string" || typeof revision !== "string") {
    throw new GraphTargetError("target record of this run is malformed");
  }
  return { name, revision, target: parseGraphTarget(target) };
}

function writeTargetRecord(runDir: RunDirHandle, record: TargetRecord): void {
  const content = `${JSON.stringify({ schema_version: 1, ...record }, null, 2)}\n`;
  withContainedOperations(runDir, (operations) => {
    atomicWriteFileSync(TARGET_RECORD_FILE, content, undefined, operations);
  });
}

/** Writes the `git archive` of `revision` to `archive`; kubernetes targets stream this file. */
function writeRevisionArchive(repoDir: string, revision: string, archive: string): void {
  // Written under a staging name and renamed into place, so a reader of the archive never sees a partial file.
  const staging = join(dirname(archive), `.source-${randomBytes(6).toString("hex")}.tar`);
  try {
    gitOutput(repoDir, ["archive", "--format=tar", `--output=${staging}`, revision]);
    renameSync(staging, archive);
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
}

/**
 * Unpacks the run archive into the run workspace. The files go to a staging directory that is renamed into
 * place, so a workspace is either complete or absent. An existing workspace is kept as it is: it may already
 * hold files a node wrote, and a second start racing this one must not delete them.
 */
function extractRevisionArchive(archive: string, workspace: string): void {
  if (existsSync(workspace)) return;
  const staging = join(dirname(workspace), `.workspace-${randomBytes(6).toString("hex")}`);
  mkdirSync(staging, { recursive: true });
  try {
    execFileSync("tar", ["-x", "--no-same-owner", "-f", archive, "-C", staging], {
      windowsHide: true,
      timeout: TAR_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    renameSync(staging, workspace);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    // A concurrent start that renamed its extraction first left a complete workspace in place.
    if (!existsSync(workspace)) {
      throw new GraphTargetError(`cannot extract the revision: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Repo-relative path with `/` separators; undefined for the repo root itself and for paths outside the repo. */
function repoRelativePath(repoDir: string, path: string): string | undefined {
  const rel = relative(repoDir, resolve(path));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

/**
 * Refuses a first start on a working tree with changes. Runtime state is not a change: the run
 * directories of this repo's own runs (default .omc/graph-runs), the target registry and the graph run
 * state files (state/graph-runs of the OMC state root) are left out when they are untracked. Only untracked
 * entries are left out, so an edited tracked file stays dirty even inside a state root.
 */
function assertCleanTree(repoDir: string, stateRoots: readonly string[]): void {
  // The state roots are excluded in the git command itself, so their files never reach the output.
  const stateExclusions = stateRoots
    .map((root) => repoRelativePath(repoDir, root))
    .filter((root): root is string => root !== undefined)
    .map((root) => `:(top,exclude)${root}`);
  const trackedChanges = gitOutput(repoDir, ["status", "--porcelain", "-z", "--untracked-files=no"]);
  const untracked = gitOutput(repoDir, ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ...stateExclusions]);
  if (trackedChanges !== "" || untracked !== "") {
    throw new GraphTargetError("working tree has uncommitted changes: commit them or use the local target");
  }
}

/**
 * Resolves the target of one run. Returns undefined for a local run, and refuses a run that was
 * started on another target, at another revision, or locally. A target run needs a clean tree: the
 * node executes the committed HEAD, not the working copy. A resumed run keeps its workspace.
 */
export function prepareGraphTarget(options: PrepareGraphTargetOptions): ResolvedGraphTarget | undefined {
  const runsRoot = resolve(options.runsRoot);
  const runDir = resolveRunDirHandle(runsRoot, options.runId);
  const stored = readTargetRecord(runDir);
  const { targetName } = options;
  if (targetName === undefined) {
    if (stored !== undefined) {
      throw new GraphTargetError(
        `run ${options.runId} was started on graph target "${stored.name}"; resume it with --target ${stored.name}`,
      );
    }
    return undefined;
  }
  assertGraphTargetsEnabled(options.env);

  const registry = listGraphTargets(options.registryPath);
  if (!Object.prototype.hasOwnProperty.call(registry, targetName)) {
    throw new GraphTargetError(`unknown graph target ${JSON.stringify(targetName)}`);
  }
  const target = registry[targetName]!;

  // The run executes the committed HEAD of the whole repository; the start directory is a directory inside it.
  const startDir = realpathSync(resolve(options.repoDir));
  const repoDir = gitOutput(startDir, ["rev-parse", "--show-toplevel"]).trim();
  const subdir = relative(repoDir, startDir).split(sep).join("/");
  const revision = gitOutput(repoDir, ["rev-parse", "--verify", "HEAD"]).trim();
  if (subdir !== "") {
    try {
      gitOutput(repoDir, ["cat-file", "-e", `${revision}:${subdir}`]);
    } catch {
      throw new GraphTargetError(
        `start directory "${subdir}" is not part of revision ${revision}: start in a directory that the commit contains`,
      );
    }
  }
  // Keyed by revision: a revision never reads the extraction or the archive of another one, even when a start was interrupted.
  const workspace = join(runDir.path, `workspace-${revision}`);
  const archive = join(runDir.path, `source-${revision}.tar`);
  const workdir = subdir === "" ? workspace : join(workspace, subdir);
  const resolved: ResolvedGraphTarget = { name: targetName, target, revision, workspace, archive, workdir, subdir };

  if (stored !== undefined) {
    if (stored.name !== targetName) {
      throw new GraphTargetError(
        `run ${options.runId} was started on graph target "${stored.name}"; cannot resume it on "${targetName}"`,
      );
    }
    if (JSON.stringify(stored.target) !== JSON.stringify(target)) {
      throw new GraphTargetError(`graph target "${targetName}" changed since run ${options.runId} started`);
    }
    if (stored.revision !== revision) {
      throw new GraphTargetError(
        `run ${options.runId} was started at revision ${stored.revision}; cannot resume it at revision ${revision}`,
      );
    }
  } else if (existsSync(join(runDir.path, "descriptor.json"))) {
    throw new GraphTargetError(
      `run ${options.runId} was started locally; cannot resume it on graph target "${targetName}"`,
    );
  }

  if (stored !== undefined) {
    // A resumed run executes its own extraction and never reads the working copy, so it has no clean-tree check.
    if (!existsSync(archive)) writeRevisionArchive(repoDir, revision, archive);
    if (!existsSync(workspace)) extractRevisionArchive(archive, workspace);
    return resolved;
  }
  const graphRunStateDir = options.stateRoot === undefined ? undefined : join(options.stateRoot, "state", "graph-runs");
  assertCleanTree(repoDir, [
    runsRoot,
    options.registryPath,
    ...(graphRunStateDir === undefined ? [] : [graphRunStateDir]),
  ]);
  writeRevisionArchive(repoDir, revision, archive);
  extractRevisionArchive(archive, workspace);
  writeTargetRecord(runDir, { name: targetName, target, revision });
  return resolved;
}

/** Where the run workspace is mounted in a container target. */
export const CONTAINER_WORKDIR = "/work";

/**
 * Directory a pod unpacks the revision archive into. It lies under /tmp, which an image without root can write.
 */
export const POD_WORKDIR = "/tmp/omc-work";

/** Pod script; $1 unpack directory, $2 start directory inside it, $3 command. Unpacks the archive from stdin, then runs the command with `sh -c`. */
const KUBERNETES_SCRIPT = `mkdir -p "$1" && tar -x -C "$1" && cd "$1/$2" && sh -c "$3"`;

/** Unique name of one node attempt: a docker container or a Kubernetes pod (DNS label, lowercase). */
export function graphNodeName(runId: string, nodeId: string): string {
  const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const head = `omc-graph-${slug(runId)}-${slug(nodeId)}`.slice(0, 54).replace(/-+$/, "");
  return `${head}-${randomBytes(4).toString("hex")}`;
}

/** The client process of one command node on a target, and the runtime call that removes what it started. */
export interface TargetCommandLaunch {
  /** docker, podman or kubectl; resolved through PATH. */
  readonly binary: string;
  /** Name of the container or pod the launch creates. */
  readonly name: string;
  readonly argv: readonly string[];
  /** Runtime call that removes the container or pod when the client is stopped by a timeout. */
  readonly removeArgv: readonly string[];
  /** Revision archive streamed to the client's stdin (kubernetes), or undefined. */
  readonly stdinArchive: string | undefined;
}

export interface TargetCommandOptions {
  readonly runId: string;
  readonly nodeId: string;
  readonly command: string;
  /** Limit of the node. A pod may wait for its start up to this long. */
  readonly timeoutMs: number;
  /** Environment variable names forwarded into a container with `-e NAME`; values never enter argv. Containers only. */
  readonly envNames: readonly string[];
  /**
   * Idempotency key of an idempotent node. A pod gets it as GRAPH_IDEMPOTENCY_KEY through `--env`, the one
   * GRAPH_* value that goes into argv: it is a derived identifier, not a secret. Other GRAPH_* values are not forwarded to pods.
   */
  readonly idempotencyKey?: string;
}

/** Builds the launch of one `command` node on a container or Kubernetes target. */
export function graphTargetCommandLaunch(
  target: ResolvedGraphTarget,
  options: TargetCommandOptions,
): TargetCommandLaunch {
  const name = graphNodeName(options.runId, options.nodeId);
  const spec = target.target;
  if (spec.kind === "kubernetes") {
    const scope = ["--context", spec.context, "-n", spec.namespace];
    const keyArgs = options.idempotencyKey === undefined ? [] : [`--env=GRAPH_IDEMPOTENCY_KEY=${options.idempotencyKey}`];
    return {
      binary: "kubectl",
      name,
      argv: [
        ...scope,
        "run",
        name,
        "--rm",
        "-i",
        "--restart=Never",
        `--pod-running-timeout=${Math.max(1, Math.ceil(options.timeoutMs / 1000))}s`,
        `--image=${spec.image}`,
        ...keyArgs,
        "--command",
        "--",
        "sh",
        "-c",
        KUBERNETES_SCRIPT,
        "sh",
        POD_WORKDIR,
        target.subdir,
        options.command,
      ],
      removeArgv: [...scope, "delete", "pod", name, "--ignore-not-found", "--wait=false"],
      stdinArchive: target.archive,
    };
  }
  if (/[:,]/.test(target.workspace)) {
    throw new GraphTargetError("the run directory path must not contain ':' or ',' for a container target");
  }
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) {
    throw new GraphTargetError("container targets need POSIX user and group ids");
  }
  return {
    binary: spec.kind,
    name,
    argv: buildContainerRunArgv({
      name,
      runtime: spec.kind,
      image: spec.image,
      workspace: target.workspace,
      mountPoint: CONTAINER_WORKDIR,
      workdir: target.subdir === "" ? CONTAINER_WORKDIR : `${CONTAINER_WORKDIR}/${target.subdir}`,
      envNames: options.envNames,
      mounts: [],
      maskGit: false,
      uid,
      gid,
      tty: false,
      // Rootless podman maps the container's uid 0 to the host user, so only a non-root caller needs keep-id.
      ...(uid === 0 ? { keepId: false as const } : {}),
      // Podman copies its own proxy variables into a container unless told not to; the client keeps them, the container does not get them.
      ...(spec.kind === "podman" ? { httpProxy: false as const } : {}),
      entrypoint: "sh",
      providerArgv: ["-c", options.command],
    }),
    removeArgv: buildContainerRemoveArgv(name),
    stdinArchive: undefined,
  };
}

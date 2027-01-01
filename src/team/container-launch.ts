/**
 * Container backend for team workers (opt-in via OMC_TEAM_EXECUTION_BACKEND).
 *
 * Pure helpers only: backend and environment parsing, the `<runtime> run` argv,
 * and the deterministic container name. Host-side probes (runtime binary,
 * image) live in model-contract.ts, which builds the launch descriptor.
 *
 * Values of forwarded variables never enter argv: the container receives them
 * as `-e NAME`, so the runtime client reads each value from its own environment.
 */
import { createHash } from 'crypto';
import { delimiter, isAbsolute, resolve } from 'path';
import { NO_PROMPT_PAIRS } from '../../scripts/lib/non-interactive-env.mjs';

export type ExecutionBackend = 'host' | 'docker' | 'podman';
export type ContainerRuntime = Exclude<ExecutionBackend, 'host'>;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const NETWORK_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const NAME_PART = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** A Windows drive prefix, which docker and podman read as part of a `-v` source path, not as a field separator. */
const DRIVE_PREFIX = /^[A-Za-z]:(?=[\\/])/;

/** Whether a string is a container image reference this backend accepts. */
export function isContainerImageReference(image: string): boolean {
  return IMAGE_NAME.test(image);
}

/**
 * Team identity and path variables the host pane gives a worker. The container does not inherit the client
 * environment, so they are forwarded by name, like the variables of OMC_TEAM_CONTAINER_ENV. The path variables
 * name directories that the container mounts at the same path (the team state root, the leader and worktree
 * directories), so the startup trigger, the inbox and `omc team api` resolve the same paths inside it.
 */
// The launch attempt id is the startup proof: claim and status must carry it from inside the container too.
export const WORKER_ENV_NAMES = [
  'OMC_WORKER_LAUNCH_ATTEMPT_ID',
  'OMC_TEAM_WORKER',
  'OMC_TEAM_NAME',
  'OMC_WORKER_AGENT_TYPE',
  'OMC_TEAM_ROLE',
  'OMC_TEAM_READ_GUARD',
  'OMC_TEAM_STATE_ROOT',
  'OMC_TEAM_LEADER_CWD',
  'OMC_TEAM_WORKTREE_PATH',
  'OMC_TEAM_WORKER_CWD',
] as const;

/** A path is written into a `-v` or `--tmpfs` spec, where ':' and ',' separate fields. */
function assertMountPath(path: string): void {
  if (path.includes(':') || path.includes(',')) {
    throw new Error(`team_container_unavailable: container path must not contain ':' or ',': ${path}`);
  }
}

/** The backend an operator selects in the environment of the launch. Unset means host. */
export function resolveExecutionBackend(env: NodeJS.ProcessEnv = process.env): ExecutionBackend {
  const raw = env.OMC_TEAM_EXECUTION_BACKEND?.trim();
  if (!raw) return 'host';
  if (raw === 'host' || raw === 'docker' || raw === 'podman') return raw;
  throw new Error('Invalid OMC_TEAM_EXECUTION_BACKEND: expected host, docker or podman');
}

export interface ContainerTeamConfig {
  image: string;
  /** Names of variables forwarded into the container with `-e NAME`. */
  envNames: string[];
  /** Host paths mounted read-only at the same path inside the container. */
  mounts: string[];
  /**
   * Default false: the shared git directory stays writable, so a worker can write hooks or config that
   * the leader runs on the host. This isolation does not cover it; OMC_TEAM_CONTAINER_MASK_GIT=1 masks it.
   */
  maskGit: boolean;
  network?: string;
}

function splitList(raw: string | undefined, separator: string | RegExp): string[] {
  return (raw ?? '')
    .split(separator)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Reads the container settings from the environment; fails closed on a missing or malformed image. */
export function readContainerTeamConfig(env: NodeJS.ProcessEnv = process.env): ContainerTeamConfig {
  const image = env.OMC_TEAM_CONTAINER_IMAGE?.trim() ?? '';
  if (!image) {
    throw new Error('team_container_unavailable: OMC_TEAM_CONTAINER_IMAGE is not set');
  }
  if (!isContainerImageReference(image)) {
    throw new Error('team_container_unavailable: OMC_TEAM_CONTAINER_IMAGE is not a valid image reference');
  }
  // OMC_TEAM_WORKER turns saved work on inside the container, so an opt-out goes with it (getWorkerEnv). The notify switch quiets the
  // worker's lifecycle notices at 0 (getWorkerEnv). Only one that is set: `-e NAME` without a value unsets the variable of the image.
  const optOuts = ['OMC_PRESERVE_DIRTY', 'OMC_AUTO_CHECKPOINT', 'OMC_TEAM_WORKER_NOTIFY'].filter((name) => env[name] === '0');
  // The reports switch is opt-in: the worker gets it only at 1 (getWorkerEnv), so it is forwarded only then.
  const reports = env.OMC_TEAM_WORKER_REPORTS === '1' ? ['OMC_TEAM_WORKER_REPORTS'] : [];
  const envNames = [...new Set([...splitList(env.OMC_TEAM_CONTAINER_ENV, ','), ...optOuts, ...reports])];
  for (const name of envNames) {
    if (!ENV_NAME.test(name)) {
      throw new Error(`team_container_unavailable: invalid variable name in OMC_TEAM_CONTAINER_ENV: ${name}`);
    }
  }
  const mounts = splitList(env.OMC_TEAM_CONTAINER_MOUNTS, delimiter);
  for (const mount of mounts) {
    if (!isAbsolute(mount) || mount.includes(',') || mount.includes(':')) {
      throw new Error(`team_container_unavailable: OMC_TEAM_CONTAINER_MOUNTS entry must be an absolute path: ${mount}`);
    }
  }
  const network = env.OMC_TEAM_CONTAINER_NETWORK?.trim() || undefined;
  if (network !== undefined && !NETWORK_NAME.test(network)) {
    throw new Error('team_container_unavailable: OMC_TEAM_CONTAINER_NETWORK is not a valid network name');
  }
  return {
    image,
    envNames,
    mounts,
    maskGit: env.OMC_TEAM_CONTAINER_MASK_GIT === '1',
    ...(network !== undefined ? { network } : {}),
  };
}

/** Values of the forwarded variables that are set in this process. Empty unless a container backend is selected. */
export function containerForwardedEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (resolveExecutionBackend(env) === 'host') return {};
  const forwarded: Record<string, string> = {};
  for (const name of splitList(env.OMC_TEAM_CONTAINER_ENV, ',')) {
    const value = env[name];
    if (typeof value === 'string' && value.length > 0) forwarded[name] = value;
  }
  return forwarded;
}

/**
 * The git and ssh prompt pairs a container worker gets with OMC_GIT_NO_PROMPTS=1, as literal `NAME=value` variables. The values are the
 * fixed ones of NO_PROMPT_PAIRS, never the host's: no host askpass path enters the container and no host git configuration is read.
 * A name the user lists in OMC_TEAM_CONTAINER_ENV keeps its forwarded value, so it is left out here and passed only once.
 * GIT_ASKPASS is left out too when SSH_ASKPASS is forwarded: git reads GIT_ASKPASS first, so an empty value would hide that program (as in noPromptDefaults).
 */
export function containerNoPromptEnv(env: NodeJS.ProcessEnv, forwardedNames: readonly string[]): Record<string, string> {
  if (env.OMC_GIT_NO_PROMPTS !== '1') return {};
  const forwarded = new Set(forwardedNames);
  const sshAskpassForwarded = forwarded.has('SSH_ASKPASS') && env.SSH_ASKPASS !== undefined;
  return Object.fromEntries(NO_PROMPT_PAIRS.filter(([name]) => !forwarded.has(name) && !(name === 'GIT_ASKPASS' && sshAskpassForwarded)));
}

/**
 * Deterministic container name: one per worker and leader directory, so a stopped launch can be removed by name
 * and two projects with a team of the same name never share a container.
 */
export function containerNameFor(teamName: string, workerName: string, leaderCwd: string): string {
  if (!NAME_PART.test(teamName) || !NAME_PART.test(workerName)) {
    throw new Error(`Invalid container name part: ${teamName}/${workerName}`);
  }
  const leaderKey = createHash('sha256').update(resolve(leaderCwd)).digest('hex').slice(0, 8);
  return `omc-team-${teamName}-${workerName}-${leaderKey}`;
}

export interface ContainerRunOptions {
  name: string;
  runtime: ContainerRuntime;
  image: string;
  /**
   * Directory mounted read-write, at the same path unless `mountPoint` names another one. For a team worker this is
   * the git top level of the worker's directory, or the directory itself outside a repository.
   */
  workspace: string;
  /** Mount point of the workspace inside the container. Defaults to the workspace path. */
  mountPoint?: string;
  /** Working directory inside the container, within the mount. Defaults to the mount point. */
  workdir?: string;
  /**
   * Set for a team worker only: the team state root, mounted read-write at the same path, so the trigger, the inbox
   * and `omc team api` reach it. The run then also keeps stdin open and hands the worker identity variables to the
   * container. Left out for other runs, such as graph nodes and verify-pr rounds.
   */
  stateRoot?: string;
  /**
   * Workspace marker files (`.omc-workspace`) outside `workspace`, mounted read-only at the same path. The state
   * directory is resolved by walking up to the nearest marker, so the container needs the same marker to resolve it.
   */
  markers?: readonly string[];
  /** Shared git directory: read-write at the same path, so workers can commit. */
  gitCommonDir?: string;
  /**
   * The worktree's `.git` file. The workspace is writable, so under `maskGit` this file is mounted read-only over itself:
   * a worker that rewrote it would point the host's git, which runs in the worktree, at a git directory it controls.
   */
  gitPointer?: string;
  envNames: readonly string[];
  mounts: readonly string[];
  /** Replaces the read-write git directory with an empty read-only tmpfs. */
  maskGit: boolean;
  network?: string;
  uid: number;
  gid: number;
  /** Allocates a pseudo-terminal (`-t`). Interactive providers need one; prompt-mode providers do not. */
  tty: boolean;
  /** Runs the container in the background (`-d`): the runtime client returns once it has started. */
  detach?: true;
  /** Literal `NAME=value` variables set inside the container (not forwarded from the host). */
  env?: Readonly<Record<string, string>>;
  /** Replaces the image entrypoint with `--entrypoint`; providerArgv then holds its arguments. */
  entrypoint?: string;
  /**
   * `false` leaves out `--userns=keep-id`, which a podman run gets otherwise: a root caller has no uid to keep
   * in a user namespace.
   */
  keepId?: false;
  /** `false` adds `--http-proxy=false` (podman): the runtime does not copy its proxy variables into the container. */
  httpProxy?: false;
  /**
   * Argv after the image. Without an entrypoint its first word is the provider name from its contract,
   * not a host path.
   */
  providerArgv: readonly string[];
}

/** Argv after the runtime binary: `run ... <image> <provider argv>`. */
export function buildContainerRunArgv(options: ContainerRunOptions): string[] {
  const [provider] = options.providerArgv;
  if (options.entrypoint === undefined && !provider) throw new Error('Container provider argv is empty');
  const teamWorker = options.stateRoot !== undefined;
  // Without a mountPoint the workspace is also the path inside the container, which cannot carry a drive letter.
  assertMountPath(options.mountPoint === undefined ? options.workspace : options.workspace.replace(DRIVE_PREFIX, ''));
  if (options.mountPoint !== undefined) assertMountPath(options.mountPoint);
  if (options.stateRoot !== undefined) assertMountPath(options.stateRoot);
  if (options.gitCommonDir) assertMountPath(options.gitCommonDir);
  const mountAt = options.mountPoint ?? options.workspace;
  const argv = [
    'run', '--rm', '--init',
    ...(options.detach ? ['-d'] : []),
    ...(teamWorker ? ['-i'] : []),
    ...(options.tty ? ['-t'] : []),
    '--name', options.name,
    '--user', `${options.uid}:${options.gid}`,
    // Rootless Podman maps the host uid to root inside the container, so `--user` alone would not own the mounts.
    ...(options.runtime === 'podman' && options.keepId !== false ? ['--userns=keep-id'] : []),
    ...(options.httpProxy === false ? ['--http-proxy=false'] : []),
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--tmpfs', '/tmp',
    '-e', 'HOME=/tmp/home',
    // Set by the launch, not forwarded: the OMC root inside the container is read from OMC_TEAM_STATE_ROOT.
    ...(teamWorker ? ['-e', 'OMC_TEAM_IN_CONTAINER=1'] : []),
    '-v', `${options.workspace}:${mountAt}:rw`,
    ...(options.stateRoot === undefined ? [] : ['-v', `${options.stateRoot}:${options.stateRoot}:rw`]),
    '-w', options.workdir ?? mountAt,
  ];
  if (options.gitCommonDir) {
    if (options.maskGit) argv.push('--tmpfs', `${options.gitCommonDir}:ro,noexec,nosuid,size=1m`);
    else argv.push('-v', `${options.gitCommonDir}:${options.gitCommonDir}:rw`);
  }
  if (options.maskGit && options.gitPointer) {
    assertMountPath(options.gitPointer);
    argv.push('-v', `${options.gitPointer}:${options.gitPointer}:ro`);
  }
  for (const marker of options.markers ?? []) {
    assertMountPath(marker);
    argv.push('-v', `${marker}:${marker}:ro`);
  }
  for (const mount of options.mounts) argv.push('-v', `${mount}:${mount}:ro`);
  for (const name of new Set([...(teamWorker ? WORKER_ENV_NAMES : []), ...options.envNames])) argv.push('-e', name);
  for (const [name, value] of Object.entries(options.env ?? {})) argv.push('-e', `${name}=${value}`);
  if (options.network) argv.push('--network', options.network);
  if (options.entrypoint !== undefined) argv.push('--entrypoint', options.entrypoint);
  argv.push(options.image, ...options.providerArgv);
  return argv;
}

/** Argv after the runtime binary that removes a worker's container by its deterministic name. */
export function buildContainerRemoveArgv(name: string): string[] {
  return ['rm', '-f', name];
}

/** The variable names a container run passes with `-e`, as `-e NAME` or `-e NAME=value`. */
export function containerRunEnvNames(runArgs: readonly string[]): Set<string> {
  const names = new Set<string>();
  runArgs.forEach((arg, index) => {
    if (runArgs[index - 1] === '-e') names.add(arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg);
  });
  return names;
}

/** Whether a persisted worker launch runs in that worker's container. */
export function isContainerLaunch(
  descriptor: { binary: string; args: readonly string[] },
  teamName: string,
  workerName: string,
  leaderCwd: string,
): boolean {
  return containerRuntimeOfDescriptor(descriptor, containerNameFor(teamName, workerName, leaderCwd)) !== undefined;
}

/**
 * The runtime of a persisted launch that runs inside the container `name`, or undefined for a host launch.
 * The descriptor's binary is the runtime itself and its argv starts with `run --name <name>`.
 */
export function containerRuntimeOfDescriptor(
  descriptor: { binary: string; args: readonly string[] },
  name: string,
): ContainerRuntime | undefined {
  const runtime = containerRuntimeOfBinary(descriptor.binary);
  if (!runtime) return undefined;
  const nameIndex = descriptor.args.indexOf('--name');
  if (descriptor.args[0] !== 'run' || nameIndex < 0 || descriptor.args[nameIndex + 1] !== name) return undefined;
  return runtime;
}

/** The runtime a binary path names by its basename (`docker` or `podman`), or undefined for any other binary. */
export function containerRuntimeOfBinary(binary: string): ContainerRuntime | undefined {
  const base = binary.split(/[\\/]/).pop();
  return base === 'docker' || base === 'podman' ? base : undefined;
}

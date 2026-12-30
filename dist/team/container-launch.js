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
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const NETWORK_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const NAME_PART = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** A Windows drive prefix, which docker and podman read as part of a `-v` source path, not as a field separator. */
const DRIVE_PREFIX = /^[A-Za-z]:(?=[\\/])/;
/** Whether a string is a container image reference this backend accepts. */
export function isContainerImageReference(image) {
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
    'OMC_TEAM_ROLE',
    'OMC_TEAM_READ_GUARD',
    'OMC_TEAM_STATE_ROOT',
    'OMC_TEAM_LEADER_CWD',
    'OMC_TEAM_WORKTREE_PATH',
    'OMC_TEAM_WORKER_CWD',
];
/** A path is written into a `-v` or `--tmpfs` spec, where ':' and ',' separate fields. */
function assertMountPath(path) {
    if (path.includes(':') || path.includes(',')) {
        throw new Error(`team_container_unavailable: container path must not contain ':' or ',': ${path}`);
    }
}
/** The backend an operator selects in the environment of the launch. Unset means host. */
export function resolveExecutionBackend(env = process.env) {
    const raw = env.OMC_TEAM_EXECUTION_BACKEND?.trim();
    if (!raw)
        return 'host';
    if (raw === 'host' || raw === 'docker' || raw === 'podman')
        return raw;
    throw new Error('Invalid OMC_TEAM_EXECUTION_BACKEND: expected host, docker or podman');
}
function splitList(raw, separator) {
    return (raw ?? '')
        .split(separator)
        .map((part) => part.trim())
        .filter(Boolean);
}
/** Reads the container settings from the environment; fails closed on a missing or malformed image. */
export function readContainerTeamConfig(env = process.env) {
    const image = env.OMC_TEAM_CONTAINER_IMAGE?.trim() ?? '';
    if (!image) {
        throw new Error('team_container_unavailable: OMC_TEAM_CONTAINER_IMAGE is not set');
    }
    if (!isContainerImageReference(image)) {
        throw new Error('team_container_unavailable: OMC_TEAM_CONTAINER_IMAGE is not a valid image reference');
    }
    // OMC_TEAM_WORKER turns saved work on inside the container, so an opt-out goes with it (getWorkerEnv). Only one that is set: `-e NAME`
    // without a value unsets the variable of the image.
    const optOuts = ['OMC_PRESERVE_DIRTY', 'OMC_AUTO_CHECKPOINT'].filter((name) => env[name] === '0');
    const envNames = [...new Set([...splitList(env.OMC_TEAM_CONTAINER_ENV, ','), ...optOuts])];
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
export function containerForwardedEnv(env = process.env) {
    if (resolveExecutionBackend(env) === 'host')
        return {};
    const forwarded = {};
    for (const name of splitList(env.OMC_TEAM_CONTAINER_ENV, ',')) {
        const value = env[name];
        if (typeof value === 'string' && value.length > 0)
            forwarded[name] = value;
    }
    return forwarded;
}
/**
 * Deterministic container name: one per worker and leader directory, so a stopped launch can be removed by name
 * and two projects with a team of the same name never share a container.
 */
export function containerNameFor(teamName, workerName, leaderCwd) {
    if (!NAME_PART.test(teamName) || !NAME_PART.test(workerName)) {
        throw new Error(`Invalid container name part: ${teamName}/${workerName}`);
    }
    const leaderKey = createHash('sha256').update(resolve(leaderCwd)).digest('hex').slice(0, 8);
    return `omc-team-${teamName}-${workerName}-${leaderKey}`;
}
/** Argv after the runtime binary: `run ... <image> <provider argv>`. */
export function buildContainerRunArgv(options) {
    const [provider] = options.providerArgv;
    if (options.entrypoint === undefined && !provider)
        throw new Error('Container provider argv is empty');
    const teamWorker = options.stateRoot !== undefined;
    // Without a mountPoint the workspace is also the path inside the container, which cannot carry a drive letter.
    assertMountPath(options.mountPoint === undefined ? options.workspace : options.workspace.replace(DRIVE_PREFIX, ''));
    if (options.mountPoint !== undefined)
        assertMountPath(options.mountPoint);
    if (options.stateRoot !== undefined)
        assertMountPath(options.stateRoot);
    if (options.gitCommonDir)
        assertMountPath(options.gitCommonDir);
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
        if (options.maskGit)
            argv.push('--tmpfs', `${options.gitCommonDir}:ro,noexec,nosuid,size=1m`);
        else
            argv.push('-v', `${options.gitCommonDir}:${options.gitCommonDir}:rw`);
    }
    if (options.maskGit && options.gitPointer) {
        assertMountPath(options.gitPointer);
        argv.push('-v', `${options.gitPointer}:${options.gitPointer}:ro`);
    }
    for (const marker of options.markers ?? []) {
        assertMountPath(marker);
        argv.push('-v', `${marker}:${marker}:ro`);
    }
    for (const mount of options.mounts)
        argv.push('-v', `${mount}:${mount}:ro`);
    for (const name of new Set([...(teamWorker ? WORKER_ENV_NAMES : []), ...options.envNames]))
        argv.push('-e', name);
    for (const [name, value] of Object.entries(options.env ?? {}))
        argv.push('-e', `${name}=${value}`);
    if (options.network)
        argv.push('--network', options.network);
    if (options.entrypoint !== undefined)
        argv.push('--entrypoint', options.entrypoint);
    argv.push(options.image, ...options.providerArgv);
    return argv;
}
/** Argv after the runtime binary that removes a worker's container by its deterministic name. */
export function buildContainerRemoveArgv(name) {
    return ['rm', '-f', name];
}
/** Whether a persisted worker launch runs in that worker's container. */
export function isContainerLaunch(descriptor, teamName, workerName, leaderCwd) {
    return containerRuntimeOfDescriptor(descriptor, containerNameFor(teamName, workerName, leaderCwd)) !== undefined;
}
/**
 * The runtime of a persisted launch that runs inside the container `name`, or undefined for a host launch.
 * The descriptor's binary is the runtime itself and its argv starts with `run --name <name>`.
 */
export function containerRuntimeOfDescriptor(descriptor, name) {
    const runtime = containerRuntimeOfBinary(descriptor.binary);
    if (!runtime)
        return undefined;
    const nameIndex = descriptor.args.indexOf('--name');
    if (descriptor.args[0] !== 'run' || nameIndex < 0 || descriptor.args[nameIndex + 1] !== name)
        return undefined;
    return runtime;
}
/** The runtime a binary path names by its basename (`docker` or `podman`), or undefined for any other binary. */
export function containerRuntimeOfBinary(binary) {
    const base = binary.split(/[\\/]/).pop();
    return base === 'docker' || base === 'podman' ? base : undefined;
}

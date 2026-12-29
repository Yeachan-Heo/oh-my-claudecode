export type ExecutionBackend = 'host' | 'docker' | 'podman';
export type ContainerRuntime = Exclude<ExecutionBackend, 'host'>;
/** Whether a string is a container image reference this backend accepts. */
export declare function isContainerImageReference(image: string): boolean;
/**
 * Team identity and path variables the host pane gives a worker. The container does not inherit the client
 * environment, so they are forwarded by name, like the variables of OMC_TEAM_CONTAINER_ENV. The path variables
 * name directories that the container mounts at the same path (the team state root, the leader and worktree
 * directories), so the startup trigger, the inbox and `omc team api` resolve the same paths inside it.
 */
export declare const WORKER_ENV_NAMES: readonly ["OMC_WORKER_LAUNCH_ATTEMPT_ID", "OMC_TEAM_WORKER", "OMC_TEAM_NAME", "OMC_TEAM_ROLE", "OMC_TEAM_READ_GUARD", "OMC_TEAM_STATE_ROOT", "OMC_TEAM_LEADER_CWD", "OMC_TEAM_WORKTREE_PATH", "OMC_TEAM_WORKER_CWD"];
/** The backend an operator selects in the environment of the launch. Unset means host. */
export declare function resolveExecutionBackend(env?: NodeJS.ProcessEnv): ExecutionBackend;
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
/** Reads the container settings from the environment; fails closed on a missing or malformed image. */
export declare function readContainerTeamConfig(env?: NodeJS.ProcessEnv): ContainerTeamConfig;
/** Values of the forwarded variables that are set in this process. Empty unless a container backend is selected. */
export declare function containerForwardedEnv(env?: NodeJS.ProcessEnv): Record<string, string>;
/**
 * Deterministic container name: one per worker and leader directory, so a stopped launch can be removed by name
 * and two projects with a team of the same name never share a container.
 */
export declare function containerNameFor(teamName: string, workerName: string, leaderCwd: string): string;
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
export declare function buildContainerRunArgv(options: ContainerRunOptions): string[];
/** Argv after the runtime binary that removes a worker's container by its deterministic name. */
export declare function buildContainerRemoveArgv(name: string): string[];
/** Whether a persisted worker launch runs in that worker's container. */
export declare function isContainerLaunch(descriptor: {
    binary: string;
    args: readonly string[];
}, teamName: string, workerName: string, leaderCwd: string): boolean;
/**
 * The runtime of a persisted launch that runs inside the container `name`, or undefined for a host launch.
 * The descriptor's binary is the runtime itself and its argv starts with `run --name <name>`.
 */
export declare function containerRuntimeOfDescriptor(descriptor: {
    binary: string;
    args: readonly string[];
}, name: string): ContainerRuntime | undefined;
/** The runtime a binary path names by its basename (`docker` or `podman`), or undefined for any other binary. */
export declare function containerRuntimeOfBinary(binary: string): ContainerRuntime | undefined;

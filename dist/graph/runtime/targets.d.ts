export declare const GRAPH_TARGETS_SWITCH = "OMC_GRAPH_TARGETS";
/** A registered target. The local run is the absence of a target, so it is not a kind here. */
export type GraphTarget = {
    readonly kind: "docker";
    readonly image: string;
} | {
    readonly kind: "podman";
    readonly image: string;
} | {
    readonly kind: "kubernetes";
    readonly image: string;
    readonly namespace: string;
    readonly context: string;
};
/** Refusal of a target operation: switch off, unknown or invalid target, dirty tree, resume mismatch. */
export declare class GraphTargetError extends Error {
    constructor(message: string);
}
export declare function graphTargetsEnabled(env: NodeJS.ProcessEnv): boolean;
export declare function assertGraphTargetsEnabled(env: NodeJS.ProcessEnv): void;
/** Registry location for the project in `cwd`: the OMC state root of its repo, so a start below the root uses the same file. */
export declare function graphTargetRegistryPath(cwd: string): string;
/** Validates one registry entry and returns it in its canonical shape. */
export declare function parseGraphTarget(value: unknown): GraphTarget;
/** Named targets in the registry file; a missing file is an empty registry. */
export declare function listGraphTargets(registryPath: string): Record<string, GraphTarget>;
/** Adds or replaces a named target. `value` is validated before anything is written. */
export declare function addGraphTarget(registryPath: string, name: string, value: unknown): void;
/** Removes a named target; runs already started on it keep the target they recorded. */
export declare function removeGraphTarget(registryPath: string, name: string): void;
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
}
/**
 * Resolves the target of one run. Returns undefined for a local run, and refuses a run that was
 * started on another target, at another revision, or locally. A target run needs a clean tree: the
 * node executes the committed HEAD, not the working copy. A resumed run keeps its workspace.
 */
export declare function prepareGraphTarget(options: PrepareGraphTargetOptions): ResolvedGraphTarget | undefined;
/** Where the run workspace is mounted in a container target. */
export declare const CONTAINER_WORKDIR = "/work";
/**
 * Directory a pod unpacks the revision archive into. It lies under /tmp, which an image without root can write.
 */
export declare const POD_WORKDIR = "/tmp/omc-work";
/** Unique name of one node attempt: a docker container or a Kubernetes pod (DNS label, lowercase). */
export declare function graphNodeName(runId: string, nodeId: string): string;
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
export declare function graphTargetCommandLaunch(target: ResolvedGraphTarget, options: TargetCommandOptions): TargetCommandLaunch;

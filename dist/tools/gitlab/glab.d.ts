/**
 * The glab CLI behind gitlab_view and gitlab_write: calls without a shell, the project and host of a request, and the
 * host-trust guard. The operations follow the GitLab tool documented in oh-my-pi (docs/tools/gitlab.md, MIT); the code is
 * written here. Tokens never reach an argument list: they stay in glab's own configuration and in the environment.
 */
export declare const GLAB_TIMEOUT_MS = 30000;
/** Where a request goes: `project` is group/.../name, and `host` is the one host of the request, given to glab each time. */
export interface GitlabTarget {
    project: string;
    host: string;
}
/** The environment and the time limit of one process run. */
export interface ProcessOptions {
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
}
/**
 * The environment of git calls: git never waits for a password on the terminal of the MCP host. A missing credential
 * fails the call instead. The ssh command is set by the worktree code, which keeps the user's own one.
 */
export declare const GIT_ENV: NodeJS.ProcessEnv;
/** Runs a process without a shell. The text of `input` goes to its stdin; the error text is redacted. */
export declare function runProcess(file: string, args: string[], input?: string, options?: ProcessOptions): Promise<string>;
/** One glab api call. A body goes to stdin as JSON; a GET has no body. */
export declare function glabApi(endpoint: string, options?: {
    host?: string;
    method?: 'POST' | 'PUT';
    body?: unknown;
}): Promise<string>;
/** The JSON reply of a glab api call. */
export declare function glabJson<T = unknown>(target: GitlabTarget, endpoint: string, options?: {
    method?: 'POST' | 'PUT';
    body?: unknown;
}): Promise<T>;
export declare const LIST_LIMIT: number;
/** The entries of a GitLab list, page by page up to LIST_LIMIT; `complete` is false when the limit cut the list short. */
export declare function glabPages<T>(target: GitlabTarget, endpoint: string): Promise<{
    items: T[];
    complete: boolean;
}>;
/** The line that says a list is incomplete, so that no reader takes a cut list for the whole of it. */
export declare function listIncomplete(what: string): string;
/** A project path: group segments and a name, none of them `.` or `..` (a worktree path is built from it). */
export declare function isProjectPath(value: string): boolean;
/** The endpoint path of a project: the path with every slash encoded, as the GitLab API wants it. */
export declare function projectEndpoint(project: string): string;
/** The project and host of a git remote URL (https, ssh or scp form), or undefined when it has no project path. */
export declare function parseRemote(url: string): {
    host: string;
    project: string;
} | undefined;
/** The hosts the environment names (GITLAB_HOST and its siblings), in the order of HOST_VARIABLES. */
export declare function environmentHosts(): string[];
/** The first host the environment names (GITLAB_HOST and its siblings), if any. */
export declare function environmentHost(): string | undefined;
/** The hosts that glab's config.yml lists under `hosts:`; the file is read for its host names only. */
export declare function configHosts(text: string): string[];
/** The default host of glab's config.yml: its top-level `host:` key; undefined when there is none. */
export declare function configDefaultHost(text: string): string | undefined;
/**
 * With a GitLab token in the environment, a request goes only to a trusted host: one that the environment, glab's config or a
 * GitLab origin remote names, or gitlab.com when no other host is named. An origin on another forge is not named. Without a
 * token nothing is checked: glab sends the token only to the host it is configured for.
 */
export declare function assertHostTrusted(host: string, trusted: string[], named: string[]): void;
/** The credential parts of glab in use: the host, the token variables and glab's config file; undefined when there is none. */
export declare function credentialParts(): string[] | undefined;
/**
 * Checks the project and host of a request and resolves what is missing from the origin remote. `needProject` false lets
 * a request without any project through (a search over all projects); its project is then empty.
 */
export declare function resolveTarget(input: {
    project?: string;
    host?: string;
}, options?: {
    needProject?: boolean;
}): Promise<GitlabTarget>;

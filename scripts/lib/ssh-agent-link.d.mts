export interface TmuxTarget {
  socketPath: string;
  session: string;
}

/** The directory of the stable agent links, `<home>/.omc/run`. */
export declare function linkDir(): string;

/**
 * The stable socket path of this tmux session, or null when OMC_SSH_AGENT_LINK is not exactly 1, on Windows, or when
 * there is no usable socket. Creates the link to the current socket when it is missing.
 */
export declare function stableAgentPath(env: NodeJS.ProcessEnv): string | null;

/** True when a process accepts a connection on the socket within 200 ms. */
export declare function agentAlive(socketPath: string): Promise<boolean>;

/**
 * Repoints the session's link to a live socket that tmux names. Returns true when the link changed. Never rejects.
 */
export declare function refreshAgentLink(env: NodeJS.ProcessEnv, tmuxTarget?: TmuxTarget): Promise<boolean>;

/**
 * Session start: resolves the stable path, refreshes its link, and appends the export line to the env file once.
 * Never rejects.
 */
export declare function ensureSshAgentEnv(envFile: string | undefined, env: NodeJS.ProcessEnv): Promise<void>;

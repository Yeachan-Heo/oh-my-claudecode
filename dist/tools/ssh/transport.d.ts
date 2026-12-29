/**
 * The ssh transport of the ssh tools: one ssh process per operation, started with the arguments of the host entry and
 * no local shell. The binary is OMC_SSH_BIN when it is set, otherwise the one resolveSshExecutable finds.
 *
 * A file operation sends one JSON request on stdin and reads one JSON line back from stdout. A failed connection (ssh
 * exit 255 with no JSON line) is reported as connection_failed and is never retried, so a write is sent at most once.
 */
import { type SshHostEntry } from '../../lib/ssh-hosts.js';
export declare const MAX_BUFFER_BYTES: number;
/** Exit status of ssh itself for a connection or authentication failure; a remote command can also exit 255. */
export declare const SSH_CONNECT_FAILED = 255;
export interface SshRun {
    exitCode?: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    /** The output passed MAX_BUFFER_BYTES and ssh was stopped; stdout and stderr hold the part read so far. */
    outputCut: boolean;
    failure?: string;
}
/** The answer of a remote file operation: `ok` decides, `code` names a refusal, `detail` is the raw stderr tail. */
export interface RemoteReply {
    ok: boolean;
    code?: string;
    message?: string;
    detail?: string;
    [field: string]: unknown;
}
/** Single-quoted POSIX word: an embedded single quote becomes '\''. */
export declare function quotePosix(value: string): string;
/**
 * The ssh executable to run. Off Windows ssh comes from PATH. On Windows a bare name is looked up in the current
 * directory before PATH (Node 20's libuv also ignores NoDefaultCurrentDirectoryInExePath), and the current directory can
 * be an untrusted project, so ssh is resolved to an absolute path in a trusted directory.
 */
export declare function resolveSshExecutable(options?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    exists?: (path: string) => boolean;
}): string;
export declare function sshBinary(): string;
/** Stops every running ssh child. The standalone server calls this during shutdown. */
export declare function terminateActiveSshProcesses(): void;
/** Runs ssh with the given arguments. `input` is written to stdin, then stdin is closed, so ssh never waits for it. */
export declare function runSsh(args: string[], timeoutMs: number, input?: string): Promise<SshRun>;
/**
 * Sends one request to a remote program. `command` is the remote shell command that reads the request from stdin and
 * prints one JSON line. The request is sent once; nothing is retried.
 */
export declare function callRemote(entry: SshHostEntry, command: string, request: Record<string, unknown>, timeoutMs: number): Promise<RemoteReply>;

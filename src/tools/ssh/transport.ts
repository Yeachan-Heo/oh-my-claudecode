/**
 * The ssh transport of the ssh tools: one ssh process per operation, started with the arguments of the host entry and
 * no local shell. The binary is OMC_SSH_BIN when it is set, otherwise the one resolveSshExecutable finds.
 *
 * A file operation sends one JSON request on stdin and reads one JSON line back from stdout. A failed connection (ssh
 * exit 255 with no JSON line) is reported as connection_failed and is never retried, so a write is sent at most once.
 */

import { execFile, type ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import { win32 as windowsPath } from 'path';
import { sshTargetArgs, type SshHostEntry } from '../../lib/ssh-hosts.js';
import { childEnv } from '../../utils/windows-search.js';

export const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const STDERR_TAIL_BYTES = 2048;
/** Exit status of ssh itself for a connection or authentication failure; a remote command can also exit 255. */
export const SSH_CONNECT_FAILED = 255;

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
export function quotePosix(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * The ssh executable to run. Off Windows ssh comes from PATH. On Windows a bare name is looked up in the current
 * directory before PATH (Node 20's libuv also ignores NoDefaultCurrentDirectoryInExePath), and the current directory can
 * be an untrusted project, so ssh is resolved to an absolute path in a trusted directory.
 */
export function resolveSshExecutable(options: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
} = {}): string {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return 'ssh';
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || env.WINDIR || 'C:\\Windows';
  const systemSsh = windowsPath.join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe');
  for (const candidate of [systemSsh, windowsPath.join(systemRoot, 'Sysnative', 'OpenSSH', 'ssh.exe')]) {
    if (exists(candidate)) return candidate;
  }
  const pathValue = env.PATH ?? env.Path ?? '';
  for (const rawEntry of pathValue.split(';')) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, '$1');
    if (entry === '' || !windowsPath.isAbsolute(entry)) continue;
    const candidate = windowsPath.join(entry, 'ssh.exe');
    if (exists(candidate)) return candidate;
  }
  return systemSsh;
}

export function sshBinary(): string {
  return process.env.OMC_SSH_BIN?.trim() || resolveSshExecutable();
}

const activeSshChildren = new Set<ChildProcess>();

/** Stops every running ssh child. The standalone server calls this during shutdown. */
export function terminateActiveSshProcesses(): void {
  for (const child of activeSshChildren) {
    if (child.exitCode === null && !child.killed) child.kill();
  }
}

/** Runs ssh with the given arguments. `input` is written to stdin, then stdin is closed, so ssh never waits for it. */
export function runSsh(args: string[], timeoutMs: number, input = ''): Promise<SshRun> {
  return new Promise((resolve) => {
    let timedOut = false;
    const child = execFile(
      sshBinary(),
      args,
      { maxBuffer: MAX_BUFFER_BYTES, encoding: 'utf8', windowsHide: true, env: childEnv(process.env) },
      (error, stdout, stderr) => {
        if (timedOut) {
          resolve({ stdout, stderr, timedOut: true, outputCut: false });
          return;
        }
        if (error === null) {
          resolve({ exitCode: 0, stdout, stderr, timedOut: false, outputCut: false });
          return;
        }
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          resolve({ stdout, stderr, timedOut: false, outputCut: true });
        } else if (typeof code === 'number') {
          resolve({ exitCode: code, stdout, stderr, timedOut: false, outputCut: false });
        } else if (typeof code !== 'string' && error.killed) {
          resolve({ stdout, stderr, timedOut: true, outputCut: false });
        } else {
          resolve({ stdout, stderr, timedOut: false, outputCut: false, failure: error.message });
        }
      },
    );
    activeSshChildren.add(child);
    // The deadline has its own timer: an ssh stopped at it can still exit with a number, such as 255.
    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      activeSshChildren.delete(child);
    };
    child.once('close', cleanup);
    child.once('error', cleanup);
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

/** The last JSON object line of the output that has a boolean `ok`. Lines before it (a login banner) are ignored. */
function lastReplyLine(stdout: string): RemoteReply | undefined {
  const lines = stdout.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index].trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { ok?: unknown }).ok === 'boolean') {
        return parsed as RemoteReply;
      }
    } catch {
      // Not a reply line: keep looking upwards.
    }
  }
  return undefined;
}

/**
 * Sends one request to a remote program. `command` is the remote shell command that reads the request from stdin and
 * prints one JSON line. The request is sent once; nothing is retried.
 */
export async function callRemote(
  entry: SshHostEntry,
  command: string,
  request: Record<string, unknown>,
  timeoutMs: number,
): Promise<RemoteReply> {
  const run = await runSsh([...sshTargetArgs(entry), command], timeoutMs, `${JSON.stringify(request)}\n`);
  if (run.timedOut) return { ok: false, code: 'timeout', message: `no answer within ${timeoutMs / 1000} s` };
  if (run.failure !== undefined) return { ok: false, code: 'ssh_failed', message: run.failure };
  const reply = lastReplyLine(run.stdout);
  if (reply !== undefined) return reply;
  const detail = run.stderr.trim().slice(-STDERR_TAIL_BYTES);
  if (run.exitCode === SSH_CONNECT_FAILED) {
    return { ok: false, code: 'connection_failed', message: `ssh could not connect (exit code ${SSH_CONNECT_FAILED})`, detail };
  }
  return { ok: false, code: 'remote_error', message: `the remote command ended with exit code ${run.exitCode}`, detail };
}

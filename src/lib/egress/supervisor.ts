/**
 * Keeps an SSH reverse forward alive from a remote host to the loopback proxy of proxy.ts. The ssh child gets fixed
 * options. When it exits, the supervisor waits and starts it again, while the proxy keeps running. With the cleanup
 * switch, a stale sshd listener that the remote side still holds on the forwarded port is ended after the tunnel
 * exits, but only when it belongs to the same user and is named sshd or sshd-session.
 *
 * Ported from examples/ssh_reverse_proxy_supervisor.py of LoopX (Apache-2.0); see the NOTICE file. The sudo branch
 * of the cleanup is left out, so the remote account needs no privilege.
 */

import { spawn, type ChildProcess } from 'child_process';
import { startEgressProxy, type EgressProxy } from './proxy.js';

export type EgressLog = (line: string) => void;

export interface EgressTunnelConfig {
  /** An ssh config alias. assertSshAlias checks it before ssh runs. */
  sshHost: string;
  localPort: number;
  remotePort: number;
  retryDelayMs: number;
  /** Seconds between keep-alive probes of the ssh connection. */
  serverAliveInterval: number;
  serverAliveCountMax: number;
  cleanupStaleListener: boolean;
}

export interface EgressTunnelRun {
  signal: AbortSignal;
  log?: EgressLog;
  /** Called once the proxy listens, before the first ssh starts. */
  onReady?: () => void;
}

const SSH_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BIND_FAILED_EXIT_CODE = 98;
const TERMINATE_GRACE_MS = 5_000;
const CLEANUP_TIMEOUT_MS = 25_000;
const CAPTURE_LIMIT = 4_096;

/** Throws unless the alias is a plain config alias. A leading dash would be read by ssh as an option. */
export function assertSshAlias(alias: string): void {
  if (!SSH_ALIAS_PATTERN.test(alias)) {
    throw new Error('SSH host must be a config alias: letters, digits, ".", "_" or "-", starting with a letter or digit');
  }
}

/** The ssh arguments of the reverse forward. The alias comes after "--", so it can never be read as an option. */
export function buildSshTunnelArgs(config: EgressTunnelConfig): string[] {
  return [
    '-x',
    '-N',
    '-T',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    '-o',
    'ControlPersist=no',
    '-o',
    'BatchMode=yes',
    '-o',
    `ServerAliveInterval=${config.serverAliveInterval}`,
    '-o',
    `ServerAliveCountMax=${config.serverAliveCountMax}`,
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ExitOnForwardFailure=yes',
    '-R',
    `127.0.0.1:${config.remotePort}:127.0.0.1:${config.localPort}`,
    '--',
    config.sshHost,
  ];
}

/**
 * Starts the proxy and the tunnel loop, and returns when the signal aborts. The proxy stays up while ssh reconnects.
 * Returns 98 when the local port cannot be bound.
 */
export async function runEgressTunnel(config: EgressTunnelConfig, run: EgressTunnelRun): Promise<number> {
  assertSshAlias(config.sshHost);
  const log = run.log ?? logLine;
  let proxy: EgressProxy;
  try {
    proxy = await startEgressProxy({ port: config.localPort, log });
  } catch (error) {
    log(`proxy_bind_failed:${errorCode(error)}`);
    return BIND_FAILED_EXIT_CODE;
  }
  log(`proxy_ready:127.0.0.1:${proxy.port}`);
  run.onReady?.();
  try {
    while (!run.signal.aborted) {
      await runSshTunnel(config, run.signal, log);
      if (run.signal.aborted) break;
      if (config.cleanupStaleListener) await cleanupStaleRemoteListener(config, log);
      await delay(config.retryDelayMs, run.signal);
    }
    return 0;
  } finally {
    await proxy.close();
  }
}

/** Runs one ssh child until it exits. An abort terminates it first, with SIGKILL after a grace period. */
function runSshTunnel(config: EgressTunnelConfig, signal: AbortSignal, log: EgressLog): Promise<void> {
  return new Promise((resolve) => {
    const child: ChildProcess = spawn('ssh', buildSshTunnelArgs(config), {
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    });
    let failed = false;
    let killTimer: NodeJS.Timeout | undefined;
    const terminate = (): void => {
      if (killTimer !== undefined || child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), TERMINATE_GRACE_MS);
    };
    const finish = (): void => {
      clearTimeout(killTimer);
      signal.removeEventListener('abort', terminate);
      resolve();
    };
    signal.addEventListener('abort', terminate);
    child.once('error', (error) => {
      failed = true;
      log(`ssh_tunnel_start_failed:${errorCode(error)}`);
      finish();
    });
    child.once('close', (code, exitSignal) => {
      if (!failed) log(`ssh_tunnel_exit:${code ?? exitSignal}`);
      finish();
    });
    if (signal.aborted) terminate();
  });
}

/**
 * Ends the sshd process that still listens on the remote port after the tunnel exited. The remote script refuses any
 * other owner and any process that is not sshd or sshd-session. Returns the script's exit code, or null when ssh
 * produced none.
 */
export async function cleanupStaleRemoteListener(config: EgressTunnelConfig, log: EgressLog): Promise<number | null> {
  const result = await runCapture(
    buildRemoteCommandArgs(config, staleListenerScript(config.remotePort)),
    CLEANUP_TIMEOUT_MS,
  );
  if (result.code === null) {
    log(result.timedOut ? 'stale_listener_cleanup_timeout' : `stale_listener_cleanup_failed:${result.stderr}`);
    return null;
  }
  const detail = (result.stdout || result.stderr).trim().replace(/\r?\n/g, ';').slice(0, 200);
  if (result.code === 0) {
    log(`stale_listener_cleanup:${detail || 'ok'}`);
    return 0;
  }
  log(`stale_listener_cleanup_failed:exit=${result.code}:${detail}`);
  return result.code;
}

function buildRemoteCommandArgs(config: EgressTunnelConfig, command: string): string[] {
  return [
    '-x',
    '-T',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    '-o',
    'ControlPersist=no',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '--',
    config.sshHost,
    command,
  ];
}

/**
 * The remote shell script. Exit codes: 0 when nothing listens or the listener was ended, 64 when another user owns it,
 * 65 when it is not sshd, 66 when it did not stop within five seconds.
 */
function staleListenerScript(remotePort: number): string {
  return `
port=${remotePort}
pid=$(lsof -t -nP -iTCP@127.0.0.1:$port -sTCP:LISTEN 2>/dev/null | head -n 1)
if [ -z "$pid" ]; then
    printf 'none\\n'
    exit 0
fi
owner_uid=$(ps -p "$pid" -o uid= 2>/dev/null | tr -d ' ')
expected_uid=$(id -u)
comm=$(ps -p "$pid" -o comm= 2>/dev/null | tr -d ' ')
if [ "$owner_uid" != "$expected_uid" ]; then
    printf 'refused:%s:owner-mismatch\\n' "$pid" >&2
    exit 64
fi
case "$comm" in
    sshd|sshd-session) ;;
    *)
        printf 'refused:%s:unexpected-process\\n' "$pid" >&2
        exit 65
        ;;
esac
kill -TERM "$pid"
for delay in 1 1 1 1 1; do
    if ! lsof -a -p "$pid" -iTCP@127.0.0.1:$port -sTCP:LISTEN >/dev/null 2>&1; then
        printf 'terminated:%s\\n' "$pid"
        exit 0
    fi
    sleep "$delay"
done
printf 'timeout:%s\\n' "$pid" >&2
exit 66
`.trim();
}

interface CapturedRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs ssh with no stdin and collects its output, up to a limit. The child is killed after the timeout. */
function runCapture(args: string[], timeoutMs: number): Promise<CapturedRun> {
  return new Promise((resolve) => {
    const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < CAPTURE_LIMIT) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < CAPTURE_LIMIT) stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: errorCode(error), timedOut });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/** Resolves after the delay, or at once when the signal aborts. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish);
  });
}

function errorCode(error: unknown): string {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return code ?? (error instanceof Error ? error.message : String(error));
}

function logLine(line: string): void {
  console.error(`${new Date().toISOString()} ${line}`);
}

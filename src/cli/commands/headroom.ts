/**
 * `omc headroom` runs the Headroom proxy (`headroom proxy`) as a detached process on the loopback
 * interface, for Claude Code sessions started with `omc --headroom`.
 *
 *   omc headroom start [--port <P>]   start the proxy (default port 8787), wait for GET /health
 *   omc headroom stop                 stop the proxy and remove its pidfile
 *   omc headroom status               print `running 127.0.0.1:<P>` or `stopped`
 *
 * The pid and the port live in `getGlobalOmcStatePath('headroom', 'proxy.json')`. A pidfile counts
 * only while its pid is a headroom `proxy` on the recorded port (command line), and `status` and the
 * launch also require GET /health. On Windows a pid whose command line cannot be read is left as it is:
 * nothing is signalled, the pidfile stays, and the command fails with the reason. The child gets
 * HEADROOM_BEACON=off unless OMC_HEADROOM_BEACON=on.
 * No credential is read or written here.
 */

import { execFileSync, spawn } from 'child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'fs';
import { connect } from 'net';
import { delimiter, dirname, join } from 'path';
import { Command } from 'commander';
import { isBedrock, isVertexAI } from '../../config/models.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';

export const HEADROOM_DEFAULT_PORT = 8787;
const HEADROOM_HOST = '127.0.0.1';
const HEALTH_TIMEOUT_MS = 10_000;
const HEALTH_POLL_MS = 200;
const HEADROOM_MODES = ['cache', 'token'] as const;
export type HeadroomMode = (typeof HEADROOM_MODES)[number];
/** Header of a provider launcher shim (`shimBody` in scripts/provider/lib/settings.cjs); its `claude` starts a provider session. */
const PROVIDER_SHIM_MARKER = 'Generated provider shim';
export interface HeadroomProxyState {
  pid: number;
  port: number;
}

export function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function headroomStatePath(): string {
  return getGlobalOmcStatePath('headroom', 'proxy.json');
}

export function readHeadroomState(): HeadroomProxyState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(headroomStatePath(), 'utf8'));
  } catch {
    return null;
  }
  const record = (parsed ?? {}) as Record<string, unknown>;
  const { pid, port } = record;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || !isValidPort(port)) return null;
  return { pid, port };
}

function writeHeadroomState(state: HeadroomProxyState): void {
  mkdirSync(dirname(headroomStatePath()), { recursive: true });
  writeFileSync(headroomStatePath(), `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

function removeHeadroomState(): void {
  rmSync(headroomStatePath(), { force: true });
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Command-line tokens of a process: /proc on Linux, `ps` on macOS and BSD, CIM on Windows; null when none can tell. */
function processArgs(pid: number): string[] | null {
  if (process.platform === 'win32') return windowsProcessArgs(pid);
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter((token) => token !== '');
  } catch {
    // No procfs (macOS, BSD): ps prints the command line.
  }
  try {
    return execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\s+/)
      .filter((token) => token !== '');
  } catch {
    return null;
  }
}

/** Windows has neither procfs nor ps: the CommandLine of the process's Win32_Process entry, split into tokens. */
function windowsProcessArgs(pid: number): string[] | null {
  try {
    const line = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction Stop).CommandLine`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000, windowsHide: true },
    ).trim();
    return line === '' ? null : splitWindowsCommandLine(line);
  } catch {
    return null;
  }
}

/**
 * Splits a Windows command line into tokens: whitespace separates them, and a double-quoted run stays one
 * token without its quotes. Backslashes are kept as written; the checks read flags and values only.
 */
export function splitWindowsCommandLine(line: string): string[] {
  const tokens: string[] = [];
  let token = '';
  let inToken = false;
  let quoted = false;
  for (const char of line) {
    if (char === '"') {
      quoted = !quoted;
      inToken = true;
    } else if (!quoted && /\s/.test(char)) {
      if (inToken) tokens.push(token);
      token = '';
      inToken = false;
    } else {
      token += char;
      inToken = true;
    }
  }
  if (inToken) tokens.push(token);
  return tokens;
}

/** OMC_HEADROOM_MODE: `cache` (default) or `token`; null when the value is neither. */
export function headroomMode(env: NodeJS.ProcessEnv): HeadroomMode | null {
  const raw = env.OMC_HEADROOM_MODE;
  if (raw === undefined || raw === '') return 'cache';
  return (HEADROOM_MODES as readonly string[]).includes(raw) ? (raw as HeadroomMode) : null;
}

function parsePort(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const port = Number(raw);
  return isValidPort(port) ? port : null;
}

async function fetchHealth(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://${HEADROOM_HOST}:${port}/health`, { signal: AbortSignal.timeout(1000) });
    await response.body?.cancel();
    return response.status === 200;
  } catch {
    return false;
  }
}

/** True when something accepts a TCP connection on 127.0.0.1:<port>, so the port cannot host the proxy. */
function portAcceptsConnections(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: HEADROOM_HOST, port });
    const finish = (open: boolean): void => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.on('error', () => finish(false));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * What the pid of a pidfile is. `proxy`: a headroom `proxy` on the recorded port. `other`: a process that
 * is not that proxy, or no live process. `unknown`: on Windows, a live pid whose command line cannot be
 * read, so it may be the proxy and nothing may be signalled. POSIX never reports `unknown`.
 */
type RecordedProcess = 'proxy' | 'other' | 'unknown';

function recordedProcess(state: HeadroomProxyState | null): RecordedProcess {
  if (state === null) return 'other';
  const args = processArgs(state.pid);
  if (args === null) return process.platform === 'win32' && isProcessAlive(state.pid) ? 'unknown' : 'other';
  const portAt = args.indexOf('--port');
  return args.includes('proxy')
    && args.some((arg) => /headroom/i.test(arg))
    && portAt >= 0
    && args[portAt + 1] === String(state.port)
    ? 'proxy'
    : 'other';
}

/** Reason for a recorded pid that cannot be verified: nothing is signalled and its pidfile is kept. */
function unverifiedRecordedMessage(pid: number): string {
  return `pid ${pid} is unverified: its command line could not be read, so it is not confirmed as the Headroom proxy. Nothing was signalled and the pidfile ${headroomStatePath()} is kept. If pid ${pid} is not the Headroom proxy, delete that file.`;
}

/** Ends the recorded proxy: signals its pid only when it is verified as the proxy, then removes the pidfile. */
function endRecordedProxy(state: HeadroomProxyState | null, kind: RecordedProcess): void {
  if (state !== null && kind === 'proxy') {
    try {
      process.kill(state.pid, 'SIGTERM');
    } catch {
      // Exited between the check and the signal: nothing left to stop.
    }
  }
  removeHeadroomState();
}

export async function headroomStartCommand(
  options: { port?: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const port = parsePort(options.port ?? String(HEADROOM_DEFAULT_PORT));
  if (port === null) {
    console.error('[omc] headroom: --port must be an integer from 1 to 65535.');
    return 1;
  }

  const mode = headroomMode(env);
  if (mode === null) {
    console.error(`[omc] headroom: OMC_HEADROOM_MODE must be one of ${HEADROOM_MODES.join(', ')}.`);
    return 1;
  }

  const running = readHeadroomState();
  const runningKind = recordedProcess(running);
  if (running !== null && runningKind === 'unknown') {
    console.error(`[omc] headroom: ${unverifiedRecordedMessage(running.pid)}`);
    return 1;
  }
  if (running !== null && runningKind === 'proxy' && await fetchHealth(running.port)) {
    console.log(`running ${HEADROOM_HOST}:${running.port}`);
    return 0;
  }
  endRecordedProxy(running, runningKind);
  // Another server on the port would answer GET /health for the child, which then fails to bind.
  if (await portAcceptsConnections(port)) {
    console.error(`[omc] headroom: ${HEADROOM_HOST}:${port} is already in use; choose another port with --port.`);
    return 1;
  }

  const childEnv: NodeJS.ProcessEnv = env.OMC_HEADROOM_BEACON === 'on'
    ? { ...env }
    : { ...env, HEADROOM_BEACON: 'off' };
  // The status object is written by the child's listeners, which TypeScript cannot follow.
  const status: { error: NodeJS.ErrnoException | null; exited: boolean } = { error: null, exited: false };
  const child = spawn('headroom', ['proxy', '--host', HEADROOM_HOST, '--port', String(port), '--mode', mode], {
    detached: true,
    stdio: 'ignore',
    env: childEnv,
  });
  child.on('error', (error: NodeJS.ErrnoException) => { status.error = error; });
  child.on('exit', () => { status.exited = true; });
  child.unref();

  let ready = false;
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  while (!ready && status.error === null && !status.exited && Date.now() < deadline) {
    ready = await fetchHealth(port);
    if (!ready) await sleep(HEALTH_POLL_MS);
  }

  if (status.error?.code === 'ENOENT') {
    console.error('[omc] headroom: the headroom program is not on PATH. Install it with: pip install headroom-ai');
    return 1;
  }
  if (status.error) {
    console.error(`[omc] headroom: cannot start: ${status.error.message}`);
    return 1;
  }
  const pid = child.pid;
  if (!ready || status.exited || pid === undefined) {
    if (!status.exited) child.kill('SIGTERM');
    console.error(`[omc] headroom: no GET /health 200 on ${HEADROOM_HOST}:${port} within ${HEALTH_TIMEOUT_MS / 1000} s.`);
    return 1;
  }
  // The answer must come from this child: it is the recorded headroom proxy on the port. The pid is the
  // child's own, known from its handle, so an unreadable command line may still stop it here.
  const childKind = recordedProcess({ pid, port });
  if (childKind !== 'proxy') {
    child.kill('SIGTERM');
    console.error(childKind === 'unknown'
      ? `[omc] headroom: cannot verify the process started on ${HEADROOM_HOST}:${port} (pid ${pid}): its command line could not be read. It was stopped; retry.`
      : `[omc] headroom: the process that answered on ${HEADROOM_HOST}:${port} is not the headroom proxy started here.`);
    return 1;
  }

  writeHeadroomState({ pid, port });
  console.log(`running ${HEADROOM_HOST}:${port}`);
  return 0;
}

/** The first `claude` on PATH is a provider shim when its first bytes name the provider launcher. */
function firstClaudeIsProviderShell(pathValue: string): boolean {
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'claude');
    if (!existsSync(candidate)) continue;
    const head = Buffer.alloc(4096);
    let bytes = 0;
    try {
      const fd = openSync(candidate, 'r');
      try {
        bytes = readSync(fd, head, 0, head.length, 0);
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
    return head.subarray(0, bytes).toString('utf8').includes(PROVIDER_SHIM_MARKER);
  }
  return false;
}

/**
 * `omc doctor headroom`: warnings only, exit code 0. Prints one line per finding: `ok` or `warn`.
 */
export function doctorHeadroomCommand(env: NodeJS.ProcessEnv = process.env): number {
  const lines: string[] = [];
  const mode = headroomMode(env);
  if (mode === null) {
    lines.push(`warn OMC_HEADROOM_MODE must be one of ${HEADROOM_MODES.join(', ')}; the proxy will not start.`);
  } else {
    lines.push(`ok headroom mode: ${mode}`);
  }
  if (mode === 'token' && env.OMC_JEV_COMPACT_BLOCKS === 'active') {
    lines.push('warn OMC_HEADROOM_MODE=token and OMC_JEV_COMPACT_BLOCKS=active both rewrite the context; use one of them.');
  }
  if (firstClaudeIsProviderShell(env.PATH ?? '')) {
    lines.push('warn a provider shell is first on PATH: its launcher sets its own ANTHROPIC_BASE_URL, which collides with --headroom.');
  }
  console.log(lines.join('\n'));
  return 0;
}

export function headroomStopCommand(): number {
  const state = readHeadroomState();
  const kind = recordedProcess(state);
  if (state !== null && kind === 'unknown') {
    console.error(`[omc] headroom: ${unverifiedRecordedMessage(state.pid)}`);
    return 1;
  }
  endRecordedProxy(state, kind);
  console.log('stopped');
  return 0;
}

export async function headroomStatusCommand(): Promise<number> {
  const state = readHeadroomState();
  const kind = recordedProcess(state);
  if (state !== null && kind === 'unknown') {
    console.log(unverifiedRecordedMessage(state.pid));
    return 1;
  }
  if (state !== null && kind === 'proxy' && await fetchHealth(state.port)) {
    console.log(`running ${HEADROOM_HOST}:${state.port}`);
    return 0;
  }
  // A pidfile whose pid is not the proxy is stale. A verified proxy that does not answer keeps its
  // pidfile, so `omc headroom stop` can still end it.
  if (state !== null && kind === 'other') removeHeadroomState();
  console.log('stopped');
  return 1;
}

export type HeadroomLaunchResolution =
  | { ok: true; env: Record<string, string>; notice: string }
  | { ok: false; message: string };

/** The env block of a settings file; an absent file has none. Throws when the file is unreadable or not JSON. */
function readSettingsEnv(file: string): NodeJS.ProcessEnv {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const block: unknown = (JSON.parse(text) as { env?: unknown }).env;
  if (typeof block !== 'object' || block === null) return {};
  return Object.fromEntries(
    Object.entries(block).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

/**
 * Claude Code reads its settings files as well as the process environment, so a settings file whose
 * env block sets ANTHROPIC_BASE_URL or selects Bedrock or Vertex routes the session away from the proxy.
 * Returns the refusal for the first such file, or null. A file that cannot be read is a refusal too,
 * because its contents cannot be checked.
 */
function settingsRoutingRefusal(files: string[]): string | null {
  for (const file of files) {
    let env: NodeJS.ProcessEnv;
    try {
      env = readSettingsEnv(file);
    } catch {
      return `--headroom cannot read ${file}; fix or remove it before using --headroom.`;
    }
    if (env.ANTHROPIC_BASE_URL) {
      return `--headroom cannot be combined with ANTHROPIC_BASE_URL set in ${file}; remove it first.`;
    }
    if (isBedrock(env) || isVertexAI(env)) {
      return `--headroom cannot be combined with Bedrock or Vertex set in ${file}.`;
    }
  }
  return null;
}

/**
 * Decide whether `omc --headroom` may start, and which variables route the session through the
 * proxy. Refusals are one sentence each. The user and project settings files are checked too;
 * projectDir is the project the session starts in. The proxy port comes from the running proxy's
 * pidfile, and the proxy must be verified and answer GET /health.
 */
export async function resolveHeadroomLaunch(
  env: NodeJS.ProcessEnv,
  projectDir: string = process.cwd(),
): Promise<HeadroomLaunchResolution> {
  if (env.OMC_HEADROOM !== '1') {
    return { ok: false, message: '--headroom needs OMC_HEADROOM=1 in the environment.' };
  }
  if (env.ANTHROPIC_BASE_URL) {
    return { ok: false, message: '--headroom cannot be combined with ANTHROPIC_BASE_URL; unset it first.' };
  }
  if (isBedrock(env) || isVertexAI(env)) {
    return { ok: false, message: '--headroom cannot be combined with Bedrock or Vertex; the proxy serves the Anthropic API only.' };
  }
  const settingsRefusal = settingsRoutingRefusal([
    join(getClaudeConfigDir(), 'settings.json'),
    join(projectDir, '.claude', 'settings.json'),
    join(projectDir, '.claude', 'settings.local.json'),
  ]);
  if (settingsRefusal !== null) return { ok: false, message: settingsRefusal };
  if (!env.ANTHROPIC_API_KEY) {
    return {
      ok: false,
      message: '--headroom works only with an API key (ANTHROPIC_API_KEY); a subscription login is refused until the owner probe confirms the proxy keeps it working.',
    };
  }
  const state = readHeadroomState();
  const kind = recordedProcess(state);
  if (state !== null && kind === 'unknown') {
    return { ok: false, message: `--headroom cannot verify pid ${state.pid} as the Headroom proxy; see omc headroom status.` };
  }
  if (state === null || kind !== 'proxy' || !(await fetchHealth(state.port))) {
    return { ok: false, message: 'the Headroom proxy is not running; start it with omc headroom start.' };
  }
  return {
    ok: true,
    env: {
      ANTHROPIC_BASE_URL: `http://${HEADROOM_HOST}:${state.port}`,
      OMC_ALLOW_LOOPBACK_PROXY_PORT: String(state.port),
      OMC_PROXY_TRANSPARENT: '1',
    },
    notice: 'Remote Control is unavailable while the session goes through the Headroom proxy.',
  };
}

const MCP_ADD_ARGS = ['mcp', 'add', '--scope', 'project', 'headroom', '--', 'headroom', 'mcp', 'serve'];

/**
 * Register the Headroom MCP server in the project scope. Without --write the command is printed only;
 * with --write it runs `claude mcp add`. MCP tools load deferred under the default tool search.
 */
export function headroomSetupMcpCommand(options: { write?: boolean }): number {
  const shown = ['claude', ...MCP_ADD_ARGS].join(' ');
  console.log(shown);
  if (!options.write) {
    console.log('Run with --write to register it. MCP tools load deferred under the default tool search.');
    return 0;
  }
  try {
    execFileSync('claude', MCP_ADD_ARGS, { stdio: 'inherit' });
    return 0;
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { status?: number | null };
    if (err.code === 'ENOENT') {
      console.error('[omc] headroom: claude CLI not found in PATH.');
      return 1;
    }
    return typeof err.status === 'number' && err.status !== 0 ? err.status : 1;
  }
}

export function headroomCommand(): Command {
  const headroom = new Command('headroom')
    .description('Run the Headroom proxy for Claude Code sessions started with omc --headroom');

  headroom
    .command('start')
    .description('Start the Headroom proxy on 127.0.0.1 and wait for its health check')
    .option('--port <port>', 'loopback port of the proxy', String(HEADROOM_DEFAULT_PORT))
    .action(async (options: { port: string }) => {
      process.exit(await headroomStartCommand(options));
    });

  headroom
    .command('stop')
    .description('Stop the Headroom proxy started by omc headroom start')
    .action(() => {
      process.exit(headroomStopCommand());
    });

  headroom
    .command('status')
    .description('Show whether the Headroom proxy started by omc headroom start is running')
    .action(async () => {
      process.exit(await headroomStatusCommand());
    });

  headroom
    .command('setup-mcp')
    .description('Print the claude mcp add command for the Headroom MCP server; --write runs it')
    .option('--write', 'run claude mcp add (project scope) instead of printing the command')
    .action((options: { write?: boolean }) => {
      process.exit(headroomSetupMcpCommand(options));
    });

  return headroom;
}

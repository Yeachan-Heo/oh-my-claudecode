/**
 * The standalone MCP server with the debug group, run from its sources: a debug session that is still open when the
 * server is told to stop must end its adapter process. The test talks to the server over MCP stdio, launches a session,
 * sends SIGTERM and checks that the server exits through its graceful path and the adapter pid is gone afterwards.
 * The adapter is the fake with --keep-alive, which ignores the end of its stdin, so only a shutdown can end it.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FAKE_ADAPTER } from './fake-dap-tool-adapter.js';

const PROJECT_ROOT = join(import.meta.dirname, '../../../..');
const work = mkdtempSync(join(tmpdir(), 'omc-debug-standalone-'));
const project = join(work, 'project');
const omcHome = join(work, 'omc-home');
const emptyHome = join(work, 'home');
const fakePath = join(work, 'fake-adapter.mjs');
const pidFile = join(work, 'adapter.pid');
const requestLog = join(work, 'requests.log');

interface JsonRpcReply {
  id?: number;
  result?: { isError?: boolean; content?: Array<{ type: string; text: string }> };
}

interface LoggedRequest {
  command: string;
  arguments: Record<string, unknown> | null;
}

interface McpServer {
  child: ChildProcessWithoutNullStreams;
  stderr(): string;
  request(method: string, params: Record<string, unknown>): Promise<JsonRpcReply>;
  notify(method: string): void;
}

const servers: McpServer[] = [];
/** The adapter pid of the test, so afterAll can end it when the test failed before the adapter was checked. */
let adapterPid = -1;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Starts the standalone server from its sources with the debug group enabled, and speaks newline-delimited JSON-RPC. */
function startServer(): McpServer {
  const child = spawn(process.execPath, ['--import', 'tsx', join(PROJECT_ROOT, 'src/mcp/standalone-server.ts')], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      OMC_ENABLE_TOOLS: 'debug',
      OMC_DISABLE_TOOLS: '',
      OMC_TASK_LIST: '',
      OMC_HOME: omcHome,
      HOME: emptyHome,
      XDG_DATA_HOME: join(emptyHome, 'data'),
      FAKE_DAP_PID_FILE: pidFile,
      FAKE_DAP_LOG: requestLog,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const waiting = new Map<number, (reply: JsonRpcReply) => void>();
  let nextId = 1;
  let buffer = '';
  let stderr = '';
  child.stdin.on('error', () => undefined);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line.trim() === '') continue;
      const reply = JSON.parse(line) as JsonRpcReply;
      const done = reply.id === undefined ? undefined : waiting.get(reply.id);
      if (reply.id !== undefined) waiting.delete(reply.id);
      done?.(reply);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const server: McpServer = {
    child,
    stderr: () => stderr,
    request(method, params) {
      const id = nextId++;
      return new Promise((done) => {
        waiting.set(id, done);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
    },
  };
  servers.push(server);
  return server;
}

function loggedRequests(): LoggedRequest[] {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as LoggedRequest);
}

async function readAdapterPid(): Promise<number> {
  await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000, interval: 50 });
  return Number(readFileSync(pidFile, 'utf8'));
}

beforeAll(() => {
  mkdirSync(project, { recursive: true });
  mkdirSync(omcHome, { recursive: true });
  mkdirSync(emptyHome, { recursive: true });
  writeFileSync(fakePath, FAKE_ADAPTER);
  writeFileSync(join(project, 'prog.py'), 'print(1 + 1)\n');
  writeFileSync(
    join(omcHome, 'dap.json'),
    JSON.stringify({
      adapters: {
        'fake-keep-alive': { command: process.execPath, args: [fakePath, '--keep-alive'] },
      },
    }),
  );
});

afterAll(() => {
  for (const server of servers) {
    if (server.child.exitCode === null) server.child.kill('SIGKILL');
  }
  if (adapterPid > 0 && processAlive(adapterPid)) {
    try {
      process.kill(adapterPid, 'SIGKILL');
    } catch {
      // The adapter exited between the check and the kill.
    }
  }
  rmSync(work, { recursive: true, force: true });
});

describe('standalone server shutdown with an open debug session', () => {
  it('ends the adapter process when the server gets SIGTERM, and exits through its graceful path', async () => {
    const server = startServer();
    await vi.waitFor(() => expect(server.stderr()).toContain('running on stdio'), { timeout: 50_000, interval: 100 });
    await server.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'omc-test', version: '0.0.0' },
    });
    server.notify('notifications/initialized');

    const launched = await server.request('tools/call', {
      name: 'debug',
      arguments: { action: 'launch', program: 'prog.py', cwd: project, adapter: 'fake-keep-alive' },
    });
    expect(launched.result?.isError).toBeFalsy();
    expect(launched.result?.content?.[0]?.text).toContain('launched with adapter fake-keep-alive');

    adapterPid = await readAdapterPid();
    expect(processAlive(adapterPid)).toBe(true);

    const exited = new Promise<number | null>((done) => server.child.once('exit', (code) => done(code)));
    server.child.kill('SIGTERM');
    // gracefulShutdown exits 0. A forced exit at its 5 s deadline exits 1, and a signal that was not handled gives null.
    expect(await exited).toBe(0);
    await vi.waitFor(() => expect(processAlive(adapterPid)).toBe(false), { timeout: 10_000, interval: 100 });
    // The graceful path sends one disconnect that terminates the debuggee. The exit hook that backs it up only sends a
    // signal, so the disconnect shows the shutdown path itself ran.
    const disconnects = loggedRequests().filter((entry) => entry.command === 'disconnect');
    expect(disconnects).toEqual([{ command: 'disconnect', arguments: { terminateDebuggee: true } }]);
  }, 90_000);
});

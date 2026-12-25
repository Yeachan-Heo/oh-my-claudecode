import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CDP_BREAK = join(REPO_ROOT, 'skills', 'attach-debugger', 'scripts', 'cdp-break.mjs');
const PERF_PROFILE = join(REPO_ROOT, 'scripts', 'perf-profile.mjs');
const CI_WORKFLOW = join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
// cdp-break.mjs uses the global WebSocket, which exists from Node 22.
const NODE_BELOW_22 = NODE_MAJOR < 22;

const FIXTURE = [
  'function f(a) {',
  '  const y = a + 1;',
  '  return y;',
  '}',
  'console.log(f(41));',
  '',
].join('\n');

const BLOCK_FIXTURE = [
  'for (const item of [7]) {',
  '  const z = item * 2;',
  '  console.log(z);',
  '}',
  '',
].join('\n');

const SECRET_FIXTURE = [
  'function handle() {',
  '  const token = "abc123", credentials = "c1", pwd = "p1", jwt = "j1", dsn = "d1", connectionString = "s1", databaseUrl = "u1", DATABASE_URL = "u2", database_url = "u3", CONNECTION_STRING = "s2", connection_string = "s3";',
  `  const body = "${'x'.repeat(3000)}";`,
  '  const count = 2;',
  '  return count + body.length + token.length;',
  '}',
  'handle();',
  '',
].join('\n');

const USER_FIXTURE = ['const user = { isAdmin: false };', 'console.log(user.isAdmin);', ''].join('\n');

// Keeps the target alive after the probe resumes it, so the snapshot is taken from a live process.
const LIVE_FIXTURE = 'setInterval(() => {}, 1000);\n';

// A named function that runs for two seconds: a CPU profile of the target must sample it.
const CPU_FIXTURE = [
  'function hotLoopTarget() {',
  '  const end = Date.now() + 2000;',
  '  let n = 0;',
  '  while (Date.now() < end) n++;',
  '  return n;',
  '}',
  'hotLoopTarget();',
  '',
].join('\n');

// Breakpoint and eval cases: a cycle makes the value of `a` impossible to return by value.
const CYCLE_FIXTURE = ['const a = {};', 'a.self = a;', 'console.log(a.self === a);', ''].join('\n');

const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureDir(name = 'fix.mjs', content = FIXTURE): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-cdp-break-'));
  dirs.push(dir);
  writeFileSync(join(dir, name), content);
  return dir;
}

/** Start `node <flag> <file>` (default `--inspect-brk=0`) and resolve with the ephemeral port from stderr. */
function startInspectedTarget(
  dir: string,
  file = 'fix.mjs',
  flag = '--inspect-brk=0',
): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, [flag, file], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`no inspector port on stderr: ${stderr}`)), 10_000);
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      const match = stderr.match(/Debugger listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (match) {
        clearTimeout(timer);
        resolve({ child, port: Number(match[1]) });
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`target exited early with ${code}: ${stderr}`));
    });
  });
}

function waitForExit(child: ChildProcess, ms: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('target did not exit')), ms);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

/** Start a target with `flag`, write its heap snapshot with cdp-break.mjs and read the snapshot with perf-profile. */
async function expectHeapSnapshotReadable(flag: string): Promise<void> {
  const dir = fixtureDir('live.mjs', LIVE_FIXTURE);
  const { port } = await startInspectedTarget(dir, 'live.mjs', flag);

  const run = spawnSync(process.execPath, [CDP_BREAK, '--port', String(port), '--heap-snapshot', 'h.heapsnapshot'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(run.status, run.stderr).toBe(0);

  const snapshot = JSON.parse(readFileSync(join(dir, 'h.heapsnapshot'), 'utf8')) as {
    snapshot: { meta: { node_fields: unknown } };
  };
  expect(snapshot.snapshot.meta.node_fields).toBeDefined();

  const heap = spawnSync(process.execPath, [PERF_PROFILE, 'heap', 'h.heapsnapshot', '--top', '1'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 60_000,
  });
  expect(heap.status, heap.stderr).toBe(0);
}

/** Run cdp-break.mjs without blocking the event loop, so an in-process fake inspector can answer it. */
function runProbe(dir: string, args: string[], killAfterMs = 20_000): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CDP_BREAK, ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const killer = setTimeout(() => child.kill('SIGKILL'), killAfterMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('exit', (status) => {
      clearTimeout(killer);
      resolve({ status, stdout, stderr });
    });
  });
}

describe('attach-debugger cdp-break.mjs refuses an inspector that leaves loopback', () => {
  const servers: ReturnType<typeof createServer>[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(() => resolve(undefined)))));
  });

  function fakeInspector(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> {
    return new Promise((resolve) => {
      const server = createServer(handler);
      servers.push(server);
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });
  }

  it.skipIf(NODE_BELOW_22)('does not follow a redirect of /json/list', async () => {
    let reached = false;
    const elsewhere = await fakeInspector((_req, res) => {
      reached = true;
      res.end('[]');
    });
    const port = await fakeInspector((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${elsewhere}/json/list` });
      res.end();
    });
    const result = await runProbe(fixtureDir(), ['--port', String(port), '--break', 'fix\\.mjs$:2', '--timeout', '3']);
    expect(result.status).toBe(1);
    expect(reached).toBe(false);
  });

  it.skipIf(NODE_BELOW_22)('refuses a target WebSocket URL that is not loopback on the probed port', async () => {
    const port = await fakeInspector((_req, res) => {
      res.end(JSON.stringify([{ webSocketDebuggerUrl: 'ws://10.0.0.1:9/devtools/page/1' }]));
    });
    const result = await runProbe(fixtureDir(), ['--port', String(port), '--break', 'fix\\.mjs$:2', '--timeout', '3']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not a loopback WebSocket URL');
  });
});

describe('attach-debugger cdp-break.mjs (real Node inspector, no fake)', () => {
  it.skipIf(NODE_BELOW_22)('breaks at fix.mjs:2, reports locals and evaluates an expression', async () => {
    const dir = fixtureDir();
    const { child, port } = await startInspectedTarget(dir);

    const run = spawnSync(
      process.execPath,
      [CDP_BREAK, '--port', String(port), '--break', 'fix.mjs:2', '--eval', 'a + 1', '--timeout', '20'],
      { cwd: dir, encoding: 'utf8', timeout: 40_000 },
    );

    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout) as { locals: Record<string, unknown>; eval: unknown[] };
    expect(out.locals.a).toBe(41);
    expect(out.eval[0]).toBe(42);
    // The target resumes after the probe and finishes on its own.
    expect(await waitForExit(child, 15_000)).toBe(0);
  });

  it.skipIf(NODE_BELOW_22)('writes a heap snapshot that perf-profile heap can read', async () => {
    await expectHeapSnapshotReadable('--inspect-brk=0');
  });

  it.skipIf(NODE_BELOW_22)('writes a heap snapshot from a running target that perf-profile heap can read', async () => {
    await expectHeapSnapshotReadable('--inspect=0');
  });

  it.skipIf(NODE_BELOW_22)('profiles the code of a target started with --inspect-brk', async () => {
    const dir = fixtureDir('cpu.mjs', CPU_FIXTURE);
    const { port } = await startInspectedTarget(dir, 'cpu.mjs');

    const run = spawnSync(process.execPath, [CDP_BREAK, '--port', String(port), '--cpu-profile', '500', 'p.cpuprofile'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(run.status, run.stderr).toBe(0);

    const profile = JSON.parse(readFileSync(join(dir, 'p.cpuprofile'), 'utf8')) as {
      nodes: Array<{ id: number; callFrame: { functionName: string } }>;
      samples: number[];
    };
    // The target is paused by --inspect-brk until the probe resumes it, so hotLoopTarget only appears in the
    // profile when the probe resumes the target.
    const hot = new Set(profile.nodes.filter((node) => node.callFrame.functionName === 'hotLoopTarget').map((node) => node.id));
    expect(hot.size).toBeGreaterThan(0);
    expect(profile.samples.some((id) => hot.has(id))).toBe(true);

    const inspect = spawnSync(
      process.execPath,
      [PERF_PROFILE, 'inspect', '--profile-json', 'p.cpuprofile', '--top', '5'],
      { cwd: dir, encoding: 'utf8', timeout: 60_000 },
    );
    expect(inspect.status, inspect.stderr).toBe(0);
  });

  it.skipIf(NODE_BELOW_22)('reads locals from block scopes, not only from the function scope', async () => {
    const dir = fixtureDir('block.mjs', BLOCK_FIXTURE);
    const { port } = await startInspectedTarget(dir, 'block.mjs');

    const run = await runProbe(dir, ['--port', String(port), '--break', 'block.mjs:3', '--timeout', '20']);

    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).locals).toMatchObject({ z: 14 });
  });

  it.skipIf(NODE_BELOW_22)('redacts secret-looking locals and truncates long strings', async () => {
    const dir = fixtureDir('secret.mjs', SECRET_FIXTURE);
    const { port } = await startInspectedTarget(dir, 'secret.mjs');

    const run = await runProbe(dir, ['--port', String(port), '--break', 'secret.mjs:5', '--timeout', '20']);

    expect(run.status, run.stderr).toBe(0);
    const locals = JSON.parse(run.stdout).locals as Record<string, unknown>;
    expect(locals.token).toBe('<redacted>');
    for (const name of ['credentials', 'pwd', 'jwt', 'dsn', 'connectionString', 'databaseUrl', 'DATABASE_URL', 'database_url', 'CONNECTION_STRING', 'connection_string']) {
      expect(locals[name], name).toBe('<redacted>');
    }
    expect(locals.count).toBe(2);
    expect(String(locals.body)).toContain('[truncated');
    expect(String(locals.body).length).toBeLessThan(2100);
  });

  it.skipIf(NODE_BELOW_22)('keeps the frames and the other results when one --eval value cannot be returned', async () => {
    const dir = fixtureDir('cycle.mjs', CYCLE_FIXTURE);
    const { port } = await startInspectedTarget(dir, 'cycle.mjs');

    const run = await runProbe(dir, ['--port', String(port), '--break', 'cycle.mjs:3', '--eval', 'a', '--eval', '1 + 1', '--timeout', '20']);

    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout) as { frames: unknown[]; eval: unknown[] };
    expect(out.frames.length).toBeGreaterThan(0);
    expect(out.eval).toHaveLength(2);
    expect(out.eval[1]).toBe(2);
  });

  it.skipIf(NODE_BELOW_22)('refuses an --eval with side effects by default', async () => {
    const dir = fixtureDir('user.mjs', USER_FIXTURE);
    const { port } = await startInspectedTarget(dir, 'user.mjs');

    const run = await runProbe(dir, [
      '--port', String(port), '--break', 'user.mjs:2',
      '--eval', 'user.isAdmin = true', '--eval', 'user.isAdmin', '--timeout', '20',
    ]);

    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout) as { eval: unknown[] };
    expect(out.eval[0]).toMatchObject({ error: expect.stringMatching(/side.effect/i) });
    expect(out.eval[1]).toBe(false);
  });

  it.skipIf(NODE_BELOW_22)('runs an --eval with side effects only with --allow-side-effects', async () => {
    const dir = fixtureDir('user.mjs', USER_FIXTURE);
    const { port } = await startInspectedTarget(dir, 'user.mjs');

    const run = await runProbe(dir, [
      '--port', String(port), '--break', 'user.mjs:2',
      '--eval', 'user.isAdmin = true', '--allow-side-effects', '--timeout', '20',
    ]);

    expect(run.status, run.stderr).toBe(0);
    expect((JSON.parse(run.stdout) as { eval: unknown[] }).eval[0]).toBe(true);
  });

  it.skipIf(NODE_BELOW_22)('applies --timeout to each inspector request, not only to the breakpoint wait', async () => {
    // A fake inspector: it serves /json/list, accepts the WebSocket handshake and never answers a frame.
    const server = createServer((_request, response) => {
      const { port } = server.address() as AddressInfo;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify([{ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/silent` }]));
    });
    server.on('upgrade', (request, socket) => {
      const accept = createHash('sha1')
        .update(`${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { port } = server.address() as AddressInfo;
      const dir = fixtureDir();

      const run = await runProbe(dir, ['--port', String(port), '--cpu-profile', '10000', 'p.cpuprofile', '--timeout', '2'], 15_000);

      expect(run.status, run.stderr).toBe(1);
      // The run deadline is 12 s here, so the per-request timeout of Profiler.enable is the one that fires.
      expect(run.stderr).toContain('Profiler.enable timed out after 2s');
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }, 30_000);

  it.skipIf(NODE_BELOW_22)('refuses a non-loopback host with exit code 2', () => {
    const run = spawnSync(process.execPath, [CDP_BREAK, '--port', '9229', '--host', '10.0.0.5', '--break', 'fix.mjs:2'], {
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('loopback only');
  });

  it.skipIf(!NODE_BELOW_22)('exits with code 2 and asks for Node 22 on older Node', () => {
    const run = spawnSync(process.execPath, [CDP_BREAK, '--port', '9229', '--break', 'fix.mjs:2'], {
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('requires Node 22');
  });

  it('runs the probe tests in a ci.yml job on Node 22 or newer', () => {
    // The `test` job runs Node 20, where the probe tests above are skipped; another job must run them.
    const jobs = readFileSync(CI_WORKFLOW, 'utf8').split(/^(?=  [A-Za-z][\w-]*:\s*$)/m);
    const job = jobs.find((block) => block.includes('src/__tests__/attach-debugger-cdp.test.ts'));
    expect(job, 'no ci.yml job runs the probe tests').toBeDefined();
    expect(job).toMatch(/node-version:\s*'(2[2-9]|[3-9]\d)'/);
  });
});

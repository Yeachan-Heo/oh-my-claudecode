import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CDP_BREAK = join(REPO_ROOT, 'skills', 'attach-debugger', 'scripts', 'cdp-break.mjs');
const PERF_PROFILE = join(REPO_ROOT, 'scripts', 'perf-profile.mjs');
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

const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-cdp-break-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'fix.mjs'), FIXTURE);
  return dir;
}

/** Start `node --inspect-brk=0 fix.mjs` and resolve with the ephemeral port from stderr. */
function startInspectedTarget(dir: string): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ['--inspect-brk=0', 'fix.mjs'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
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
    const dir = fixtureDir();
    const { port } = await startInspectedTarget(dir);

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
  });

  it.skipIf(NODE_BELOW_22)('writes a V8 CPU profile that perf-profile inspect reads', async () => {
    const dir = fixtureDir();
    const { port } = await startInspectedTarget(dir);

    const run = spawnSync(process.execPath, [CDP_BREAK, '--port', String(port), '--cpu-profile', '200', 'p.cpuprofile'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(run.status, run.stderr).toBe(0);

    const profile = JSON.parse(readFileSync(join(dir, 'p.cpuprofile'), 'utf8')) as {
      nodes: unknown[];
      samples: unknown[];
    };
    expect(Array.isArray(profile.nodes)).toBe(true);
    expect(Array.isArray(profile.samples)).toBe(true);

    const inspect = spawnSync(
      process.execPath,
      [PERF_PROFILE, 'inspect', '--profile-json', 'p.cpuprofile', '--top', '5'],
      { cwd: dir, encoding: 'utf8', timeout: 60_000 },
    );
    expect(inspect.status, inspect.stderr).toBe(0);
  });

  it('refuses a non-loopback host with exit code 2', () => {
    if (NODE_BELOW_22) return;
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
});

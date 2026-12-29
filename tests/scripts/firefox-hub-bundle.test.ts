// The Firefox hub bundle, built by the build script. The bundle runs from a folder with no node_modules, with a HOME of its own and an
// environment that carries nothing else, so a dependency it failed to inline would stop it. Every hub it starts is ended in afterEach.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const BUILD = join(REPO, 'scripts', 'build-firefox-hub.mjs');
const PROFILE = 'bundle-check';

let work: string;
let bundle: string;
let home: string;
let children: ChildProcess[] = [];

function exitOf(child: ChildProcess, ms: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode);
      return;
    }
    const timer = setTimeout(() => reject(new Error(`still running after ${ms} ms`)), ms);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

async function waitFor(check: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`condition not met within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'firefox-hub-bundle-'));
  bundle = join(work, 'out', 'firefox-hub.cjs');
  const built = spawnSync(process.execPath, [BUILD, bundle], { cwd: REPO, encoding: 'utf8' });
  if (built.status !== 0) throw new Error(`build failed: ${built.stderr}`);
});

afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

beforeEach(() => {
  home = mkdtempSync(join(work, 'home-'));
  mkdirSync(join(work, 'run'), { recursive: true });
  children = [];
});

afterEach(() => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  rmSync(home, { recursive: true, force: true });
});

describe('firefox hub bundle', () => {
  it('is built as one file with no import.meta left in it', () => {
    expect(existsSync(bundle)).toBe(true);
    expect(readFileSync(bundle, 'utf8').includes('import.meta')).toBe(false);
  });

  it('writes its state file with mode 0600 and leaves by itself with code 0 when no agent comes', async () => {
    const child = spawn(process.execPath, [bundle, '--profile', PROFILE], {
      cwd: join(work, 'run'),
      env: { PATH: process.env.PATH ?? '', HOME: home, OMC_FIREFOX_HUB_IDLE_MS: '1500' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    const statePath = join(home, '.omc', 'browser', '.state', `${PROFILE}.firefox.json`);
    await waitFor(() => existsSync(statePath), 10000);

    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(state.protocol).toBe(1);
    expect(state.pid).toBe(child.pid);
    expect(Number.isInteger(state.port)).toBe(true);
    expect(state.token.length).toBe(64);
    expect(statSync(statePath).mode & 0o777).toBe(0o600);

    expect(await exitOf(child, 15000)).toBe(0);
    expect(existsSync(statePath)).toBe(false);
    expect(stderr).toBe('');
  }, 30000);
});

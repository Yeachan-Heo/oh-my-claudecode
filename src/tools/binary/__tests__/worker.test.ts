import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GhidraWorker, ghidraWorkerScriptPath } from '../worker.js';

const FAKE = join(import.meta.dirname, 'fixtures', 'fake-ghidra-worker.py');

let installDir = '';

beforeAll(() => {
  installDir = mkdtempSync(join(tmpdir(), 'omc-ghidra-install-'));
});

afterAll(() => {
  rmSync(installDir, { recursive: true, force: true });
});

function worker(script = FAKE): GhidraWorker {
  return new GhidraWorker({ script, env: { PATH: process.env.PATH ?? '', GHIDRA_INSTALL_DIR: installDir } });
}

describe('GhidraWorker requests', () => {
  it('resolves each request with the value of the reply that has its id', async () => {
    const w = worker();
    await expect(w.request('ping', {}, 20_000)).resolves.toBe('pong');
    await expect(w.request('echo', { text: 'abc' }, 20_000)).resolves.toBe('abc');
    w.stop();
  });

  it('runs requests one at a time, in the order they were sent', async () => {
    const w = worker();
    const results = await Promise.all(
      ['one', 'two', 'three'].map((text) => w.request('echo', { text }, 20_000)),
    );
    expect(results).toEqual(['one', 'two', 'three']);
    w.stop();
  });

  it('starts the worker with the Ghidra install directory in its environment', async () => {
    const w = worker();
    await expect(w.request('env', {}, 20_000)).resolves.toBe(installDir);
    w.stop();
  });

  it('rejects with the message of an error reply and keeps the worker', async () => {
    const w = worker();
    await expect(w.request('fail', {}, 20_000)).rejects.toThrow('no such function');
    await expect(w.request('ping', {}, 20_000)).resolves.toBe('pong');
    w.stop();
  });

  it('rejects with "Ghidra not found" when GHIDRA_INSTALL_DIR is not set', async () => {
    const w = new GhidraWorker({ script: FAKE, env: { PATH: process.env.PATH ?? '' } });
    await expect(w.request('ping', {}, 20_000)).rejects.toThrow('Ghidra not found');
  });

  it('rejects when the worker exits, and the next request starts a new worker', async () => {
    const w = worker();
    await expect(w.request('crash', {}, 20_000)).rejects.toThrow('exited with code 3');
    await expect(w.request('ping', {}, 20_000)).resolves.toBe('pong');
    w.stop();
  });

  it('stops a worker that runs past its timeout, and the next request starts a new one', async () => {
    const w = worker();
    await expect(w.request('hang', {}, 500)).rejects.toThrow('timed out after 500 ms');
    await expect(w.request('ping', {}, 20_000)).resolves.toBe('pong');
    w.stop();
  });

  it('rejects when the worker cannot start', async () => {
    const w = worker(join(installDir, 'missing-worker.py'));
    await expect(w.request('ping', {}, 20_000)).rejects.toThrow('exited');
  });
});

describe('ghidra worker script', () => {
  it('is shipped at scripts/binary/ghidra_worker.py', () => {
    expect(existsSync(ghidraWorkerScriptPath())).toBe(true);
  });

  it('is valid Python', () => {
    const source = readFileSync(ghidraWorkerScriptPath(), 'utf8');
    const check = spawnSync('python3', ['-c', 'import ast,sys; ast.parse(sys.stdin.read(), "ghidra_worker.py")'], {
      input: source,
      encoding: 'utf8',
    });
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);
  });
});

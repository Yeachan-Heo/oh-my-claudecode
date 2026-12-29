import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recallHandlePath, startRecallWorker } from '../async.js';

// spawn is replaced by a fake child. Its stdin runs fake.onStdinEnd synchronously when the prompt is written, which is the
// moment a worker that has just started reads its prompt. The test reads the handle at that moment, so the result does not
// depend on timing or on the speed of the machine.
const fake = vi.hoisted(() => ({
  pid: 424242,
  onStdinEnd: (_data: string): void => undefined,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const child = {
    pid: fake.pid,
    stdin: { on: () => undefined, end: (data: string) => fake.onStdinEnd(data) },
    on: () => undefined,
    unref: () => undefined,
  };
  return { ...actual, spawn: () => child };
});

let root = '';

afterEach(() => {
  if (root !== '') rmSync(root, { recursive: true, force: true });
  root = '';
  fake.onStdinEnd = (_data: string): void => undefined;
});

describe('startRecallWorker records the worker pid before the prompt is written', () => {
  it('the worker finds its own pid in the handle when it reads the prompt', () => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'recall-order-')));
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    const handle = recallHandlePath(root, 'order-1');
    // What the worker sees when its prompt arrives: the pid in the handle, and the run id in the prompt it reads.
    const seen: { pid: unknown; runId: unknown } = { pid: 'not read', runId: 'not read' };
    fake.onStdinEnd = (data: string) => {
      seen.pid = JSON.parse(readFileSync(handle, 'utf-8')).pid;
      seen.runId = JSON.parse(data).runId;
    };
    const runId = startRecallWorker({
      root,
      sessionId: 'order-1',
      prompt: 'jak cofnąć deploy?',
      workerScript: path.join(root, 'unused-worker.mjs'),
      env: {},
    });
    expect(seen.runId).toBe(runId);
    expect(seen.pid).toBe(fake.pid);
  });
});

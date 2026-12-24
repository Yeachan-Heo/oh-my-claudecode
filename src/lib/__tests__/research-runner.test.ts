import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ResearchRunnerOutputError,
  ResearchRunnerTimeoutError,
  executeInResearchRunner,
  getResearchRunnerScriptPath,
  resolveResearchPython,
  stopAllResearchRunners,
} from '../research-runner.js';

const roots: string[] = [];

/** A project whose .venv interpreter is a shell script. It records its pid in .venv/bin/pid, then runs `body`. */
function projectWithInterpreter(body: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'research-runner-'));
  roots.push(root);
  const bin = join(root, '.venv', 'bin');
  mkdirSync(bin, { recursive: true });
  const python = join(bin, 'python');
  writeFileSync(python, ['#!/bin/sh', 'echo $$ > "$(dirname "$0")/pid"', ...body, ''].join('\n'));
  chmodSync(python, 0o755);
  return root;
}

function pidOf(root: string): number {
  return Number(readFileSync(join(root, '.venv', 'bin', 'pid'), 'utf8'));
}

/** True while the process exists, including a killed process that has not been reaped yet. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resolves true once the process is gone. A killed process may wait a moment to be reaped by its parent. */
async function waitUntilGone(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!isRunning(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return false;
}

afterEach(async () => {
  await stopAllResearchRunners();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('resolveResearchPython', () => {
  it('uses python on Windows when the project has no .venv', () => {
    const root = mkdtempSync(join(tmpdir(), 'research-runner-python-'));
    roots.push(root);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(resolveResearchPython(root)).toBe('python');
    } finally {
      if (platform !== undefined) Object.defineProperty(process, 'platform', platform);
    }
  });
});

describe('getResearchRunnerScriptPath', () => {
  it('resolves to the shipped scripts/research_runner.py from the sources', () => {
    const scriptPath = getResearchRunnerScriptPath();
    expect(scriptPath.endsWith(join('scripts', 'research_runner.py'))).toBe(true);
    expect(existsSync(scriptPath)).toBe(true);
  });
});

describe('executeInResearchRunner: a reply over the limit', () => {
  it('rejects only after the interpreter has exited', async () => {
    // 17 MiB with no newline: over the 16 MiB reply limit, so the line is refused while it is still being received.
    const root = projectWithInterpreter(["head -c 17000000 /dev/zero | tr '\\0' a", 'exec sleep 30']);
    const error = await executeInResearchRunner('run-output', root, 'print(1)', 30_000).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ResearchRunnerOutputError);
    expect(isRunning(pidOf(root))).toBe(false);
  });
});

describe('executeInResearchRunner: a line that is not JSON', () => {
  it('rejects with the reason only after the interpreter has exited', async () => {
    // The interpreter reads the request, answers with a line that is not JSON, and keeps running.
    const root = projectWithInterpreter(['read -r request', "echo 'not a reply'", 'exec sleep 30']);
    const error = await executeInResearchRunner('run-bad-line', root, 'print(1)', 30_000).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('research runner sent a line that is not JSON');
    expect(isRunning(pidOf(root))).toBe(false);
  });
});

describe('executeInResearchRunner: the processes the code starts', () => {
  it('ends a child process of the interpreter together with the interpreter at the time limit', async () => {
    // The interpreter starts a child that sleeps, writes the child's pid to .venv/bin/child, then waits for it.
    const root = projectWithInterpreter(['sleep 30 &', 'echo $! > "$(dirname "$0")/child"', 'wait']);
    await expect(executeInResearchRunner('run-child', root, 'print(1)', 2000)).rejects.toBeInstanceOf(
      ResearchRunnerTimeoutError,
    );
    const child = Number(readFileSync(join(root, '.venv', 'bin', 'child'), 'utf8'));
    expect(child).toBeGreaterThan(0);
    expect(await waitUntilGone(child)).toBe(true);
    expect(isRunning(pidOf(root))).toBe(false);
  });
});

describe('executeInResearchRunner: the request pipe is broken', () => {
  it('stops the interpreter when its stdin is closed, and the process is gone when the call rejects', async () => {
    // The interpreter closes its stdin and keeps running. The request is larger than the pipe buffer, so writing it fails
    // with EPIPE, the child.stdin error path. The call must be rejected with that error only after the pid has gone.
    const root = projectWithInterpreter(['exec 0<&-', 'exec sleep 30']);
    const error = await executeInResearchRunner('run-broken-pipe', root, '#'.repeat(8 * 1024 * 1024), 30_000).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as NodeJS.ErrnoException).code).toBe('EPIPE');
    expect(isRunning(pidOf(root))).toBe(false);
  });
});

describe('executeInResearchRunner: the time limit', () => {
  it('rejects with the timeout only after the interpreter has exited', async () => {
    const root = projectWithInterpreter(['exec sleep 30']);
    await expect(executeInResearchRunner('run-timeout', root, 'print(1)', 1000)).rejects.toBeInstanceOf(
      ResearchRunnerTimeoutError,
    );
    expect(isRunning(pidOf(root))).toBe(false);
  });
});

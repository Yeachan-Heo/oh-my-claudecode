import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CommandResult, ensurePythonEnv, type RunCommand } from '../python-env.js';

const VERSION = '9.9.9-test';
const PASSWORD = 'pip-test-pass-0001';

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });

/** A Python 3.12 whose venv step or pip step fails with the given error output. */
function fakeRun(failing: 'venv' | 'pip', stderr: string): RunCommand {
  return async (command, args) => {
    if (args[0] === '-c') return command === 'python3' ? ok('3.12\n') : { code: 127, stdout: '', stderr: '' };
    if (args[0] === '-m' && args[1] === 'venv') {
      if (failing === 'venv') return { code: 1, stdout: '', stderr };
      mkdirSync(join(args[2], 'bin'), { recursive: true });
      writeFileSync(join(args[2], 'bin', 'python'), '');
      return ok('');
    }
    if (failing === 'pip' && args[0] === '-m' && args[1] === 'pip') return { code: 1, stdout: '', stderr };
    return ok('');
  };
}

/** The message of the error ensurePythonEnv throws for this run. */
async function failureOf(run: RunCommand): Promise<string> {
  try {
    await ensurePythonEnv(VERSION, run);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('ensurePythonEnv did not fail');
}

describe('phone python environment errors', () => {
  let root: string;
  let saved: string | undefined;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'phone-env-')));
    saved = process.env.OMC_HOME;
    process.env.OMC_HOME = root;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = saved;
    rmSync(root, { recursive: true, force: true });
  });

  it('shows the end of the venv error output, without a password from a URL and without control characters', async () => {
    const message = await failureOf(
      fakeRun(
        'venv',
        [
          'Traceback (most recent call last):',
          '\x1b[31mError: ensurepip failed\x1b[0m\x07',
          `Retrying from https://user:${PASSWORD}@pypi.example.test/simple`,
        ].join('\n'),
      ),
    );
    expect(message).toContain('creating the venv failed (exit 1): ');
    expect(message).toContain('ensurepip failed');
    expect(message).toContain('pypi.example.test');
    expect(message).not.toContain(PASSWORD);
    expect(message).not.toContain('\x1b');
    expect(message).not.toContain('\x07');
  });

  it('shows the end of the pip error output, with the password of the index URL masked', async () => {
    const message = await failureOf(
      fakeRun(
        'pip',
        [
          'ERROR: Could not find a version that satisfies the requirement livekit-agents==1.8.2',
          `ERROR: Index at https://__token__:${PASSWORD}@pkgs.example.test/simple is unreachable`,
          'ERROR: No matching distribution found for livekit-agents==1.8.2',
        ].join('\n'),
      ),
    );
    expect(message).toContain('installing the pinned packages failed (exit 1): ');
    expect(message).toContain('No matching distribution found for livekit-agents==1.8.2');
    expect(message).toContain('pkgs.example.test');
    expect(message).not.toContain(PASSWORD);
  });

  it('names only the exit code when the program printed nothing', async () => {
    expect(await failureOf(fakeRun('venv', ''))).toBe('creating the venv failed (exit 1)');
  });
});

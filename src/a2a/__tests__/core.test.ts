import { chmodSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeCore, sessionIdFor } from '../core.js';

/** A fake `claude` on PATH: it reads the message on stdin, prints `reply` and exits with `exitCode`. */
function fakeClaude(reply: string, exitCode = 0): NodeJS.ProcessEnv {
  const bin = mkdtempSync(join(tmpdir(), 'a2a-core-reply-'));
  writeFileSync(join(bin, 'reply.json'), reply);
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat > /dev/null\ncat "${bin}/reply.json"\nexit ${exitCode}\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  return { PATH: `${bin}:${process.env.PATH ?? ''}` };
}

const turn = { text: 'ile to 6*7?', contextId: 'ctx-1', peer: 'alpha', resume: false, cwd: tmpdir() };

describe('claudeCore outcomes', () => {
  it('refuses a run that exits with an error code', async () => {
    await expect(claudeCore(fakeClaude('{"result":"ok","is_error":false}', 3))(turn)).rejects.toThrow('claude exited with 3');
  });

  it('refuses an answer that claude marks as an error', async () => {
    const env = fakeClaude('{"result":"boom","is_error":true,"permission_denials":[]}');
    await expect(claudeCore(env)(turn)).rejects.toThrow('claude returned an error');
  });

  it('refuses an answer that is not JSON', async () => {
    await expect(claudeCore(fakeClaude('plain text'))(turn)).rejects.toThrow('claude did not print JSON');
  });

  it('refuses an answer without a text result', async () => {
    await expect(claudeCore(fakeClaude('{"is_error":false}'))(turn)).rejects.toThrow('claude returned an error');
  });

  it('marks the turn input-required when claude was denied a tool', async () => {
    const env = fakeClaude('{"result":"may I read it?","is_error":false,"permission_denials":[{"tool_name":"Bash"}]}');
    expect(await claudeCore(env)(turn)).toEqual({ text: 'may I read it?', inputRequired: true });
  });
});

describe('claudeCore working directory', () => {
  it('runs the turn in the directory the task was accepted in, not in the caller directory', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'a2a-core-cwd-bin-'));
    const work = mkdtempSync(join(tmpdir(), 'a2a-core-cwd-work-'));
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat > /dev/null\npwd -P > "${bin}/cwd.txt"\nprintf '%s' '{"result":"ok","is_error":false}'\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    await claudeCore({ PATH: `${bin}:${process.env.PATH ?? ''}` })({ ...turn, cwd: work });
    expect(readFileSync(join(bin, 'cwd.txt'), 'utf8').trim()).toBe(realpathSync(work));
  });

  it('starts the session under the same id when a resume names a session that claude never created', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'a2a-core-retry-'));
    const log = join(bin, 'argv.txt');
    writeFileSync(
      join(bin, 'claude'),
      `#!/bin/sh\ncat > /dev/null\necho "$@" >> "${log}"\ncase "$*" in\n  *--resume*) printf '%s' 'No conversation found with session ID: x' >&2; exit 1;;\nesac\nprintf '%s' '{"result":"42","is_error":false}'\n`,
    );
    chmodSync(join(bin, 'claude'), 0o755);
    const reply = await claudeCore({ PATH: `${bin}:${process.env.PATH ?? ''}` })({ ...turn, resume: true, cwd: tmpdir() });
    expect(reply).toEqual({ text: '42', inputRequired: false });
    const [first, second] = readFileSync(log, 'utf8').trim().split('\n');
    const id = sessionIdFor('alpha', 'ctx-1');
    expect(first).toContain(`--resume ${id}`);
    expect(second).toContain(`--session-id ${id}`);
  });

  it('does not start a resume again for a failure that does not name a missing session', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'a2a-core-noretry-'));
    const log = join(bin, 'argv.txt');
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat > /dev/null\necho "$@" >> "${log}"\nprintf '%s' 'boom' >&2\nexit 1\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    await expect(claudeCore({ PATH: `${bin}:${process.env.PATH ?? ''}` })({ ...turn, resume: true, cwd: tmpdir() })).rejects.toThrow(
      'claude exited with 1',
    );
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
  });
});

describe('claudeCore time limit', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops a run that is still going after five minutes, and rejects the turn', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'a2a-core-slow-'));
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\ncat > /dev/null\nexec sleep 600\n');
    chmodSync(join(bin, 'claude'), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}` };
    vi.useFakeTimers();
    let settled = false;
    const outcome = claudeCore(env)(turn)
      .then(
        () => 'answered',
        (error: Error) => error.message,
      )
      .finally(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(299_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBe('the claude run timed out');
  });
});

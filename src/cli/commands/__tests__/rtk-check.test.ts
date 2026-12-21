import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { checkRtkRewrite, rtkCheckCommand } from '../rtk-check.js';

/**
 * `omc rtk-check` runs `rtk rewrite <command>` and reports RTK's exit code.
 * Tests use a shell stub named `rtk` at the front of PATH, so the real spawn
 * path is exercised without a real RTK binary. The stub records its argv in
 * RTK_STUB_DIR and exits with RTK_STUB_CODE.
 */
const STUB = `#!/bin/sh
printf '%s\\n' "$#" > "$RTK_STUB_DIR/argv.txt"
for arg in "$@"; do printf '%s\\n' "$arg" >> "$RTK_STUB_DIR/argv.txt"; done
case "$RTK_STUB_CODE" in
  0|3) printf 'rtk %s\\n' "$2" ;;
esac
exit "$RTK_STUB_CODE"
`;

const originalPath = process.env.PATH;

describe.skipIf(process.platform === 'win32')('omc rtk-check', () => {
  let dir: string;
  let stubDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rtk-check-'));
    stubDir = join(dir, 'bin');
    mkdirSync(stubDir);
    writeFileSync(join(stubDir, 'rtk'), STUB);
    chmodSync(join(stubDir, 'rtk'), 0o755);
    process.env.PATH = `${stubDir}${delimiter}${originalPath ?? ''}`;
    process.env.RTK_STUB_DIR = dir;
    process.env.RTK_STUB_CODE = '0';
    process.env.OMC_RTK_CHECK = '1';
  });

  afterEach(() => {
    delete process.env.OMC_RTK_CHECK;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    delete process.env.RTK_STUB_DIR;
    delete process.env.RTK_STUB_CODE;
    rmSync(dir, { recursive: true, force: true });
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  function recordedArgv(): string[] {
    return readFileSync(join(dir, 'argv.txt'), 'utf8').trimEnd().split('\n');
  }

  it('calls rtk rewrite with the whole command as one argument', () => {
    checkRtkRewrite(['git', 'status']);
    expect(recordedArgv()).toEqual(['2', 'rewrite', 'git status']);
  });

  it('passes a single operand as the whole command string', () => {
    checkRtkRewrite(['echo a && rm -rf x']);
    expect(recordedArgv()).toEqual(['2', 'rewrite', 'echo a && rm -rf x']);
  });

  it('quotes operands with spaces or shell operators, so the dry run sees the command the shell would run', () => {
    checkRtkRewrite(['echo', 'a && rm -rf x']);
    expect(recordedArgv()).toEqual(['2', 'rewrite', "echo 'a && rm -rf x'"]);
    checkRtkRewrite(['git', 'commit', '-m', "it's"]);
    expect(recordedArgv()).toEqual(['2', 'rewrite', "git commit -m 'it'\\''s'"]);
  });

  it('refuses to run without OMC_RTK_CHECK=1, and calls no rtk', async () => {
    delete process.env.OMC_RTK_CHECK;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await rtkCheckCommand().parseAsync(['git', 'status'], { from: 'user' });
    expect(process.exitCode).toBe(2);
    expect(String(errors.mock.calls[0]?.[0])).toContain('OMC_RTK_CHECK=1');
    expect(existsSync(join(dir, 'argv.txt'))).toBe(false);
  });

  it('reports a rewrite for exit 0 with the rewritten command', () => {
    process.env.RTK_STUB_CODE = '0';
    expect(checkRtkRewrite(['git', 'status'])).toEqual({
      verdict: 'rewrite',
      rewritten: 'rtk git status',
      message: expect.stringContaining('rtk git status'),
      exitCode: 0,
    });
  });

  it('reports that RTK would ask for exit 3', () => {
    process.env.RTK_STUB_CODE = '3';
    const result = checkRtkRewrite(['git', 'status']);
    expect(result).toMatchObject({ verdict: 'ask', rewritten: 'rtk git status', exitCode: 0 });
    expect(result.message).toContain('ask for confirmation');
  });

  it('reports no RTK filter for exit 1', () => {
    process.env.RTK_STUB_CODE = '1';
    expect(checkRtkRewrite(['git', 'status'])).toMatchObject({
      verdict: 'no-filter',
      rewritten: null,
      exitCode: 0,
    });
    expect(checkRtkRewrite(['git', 'status']).message).toContain('no RTK filter');
  });

  it('reports the user-rule denial for exit 2', () => {
    process.env.RTK_STUB_CODE = '2';
    const result = checkRtkRewrite(['git', 'push', '--force']);
    expect(result).toMatchObject({ verdict: 'denied', rewritten: null, exitCode: 0 });
    expect(result.message).toContain('denied by your rules');
  });

  it('fails with exit 1 on an unexpected RTK exit code', () => {
    process.env.RTK_STUB_CODE = '4';
    const result = checkRtkRewrite(['git', 'status']);
    expect(result).toMatchObject({ verdict: 'error', rewritten: null, exitCode: 1 });
    expect(result.message).toContain('exit 4');
  });

  it('reports rtk not installed when no rtk is on PATH', () => {
    const emptyDir = join(dir, 'empty');
    mkdirSync(emptyDir);
    process.env.PATH = emptyDir;
    expect(checkRtkRewrite(['git', 'status'])).toMatchObject({
      verdict: 'not-installed',
      rewritten: null,
      exitCode: 1,
    });
    expect(checkRtkRewrite(['git', 'status']).message).toContain('rtk not installed');
  });

  it('never runs the checked command', () => {
    const marker = join(dir, 'marker');
    process.env.RTK_STUB_CODE = '1';
    checkRtkRewrite(['touch', marker]);
    expect(existsSync(marker)).toBe(false);
  });

  it('prints the JSON verdict and keeps command flags after the first operand', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.env.RTK_STUB_CODE = '0';
    await rtkCheckCommand().parseAsync(['--json', 'ls', '-al'], { from: 'user' });
    expect(recordedArgv()).toEqual(['2', 'rewrite', 'ls -al']);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      verdict: 'rewrite',
      rewritten: 'rtk ls -al',
      exitCode: 0,
    });
    expect(process.exitCode).toBe(0);
  });

  it('preserves target options after the first operand, including options named like the wrapper flag', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.env.RTK_STUB_CODE = '0';
    await rtkCheckCommand().parseAsync(['--json', 'gh', 'pr', 'view', '--json', 'number'], { from: 'user' });
    expect(recordedArgv()).toEqual(['2', 'rewrite', 'gh pr view --json number']);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      verdict: 'rewrite',
      rewritten: 'rtk gh pr view --json number',
      exitCode: 0,
    });
  });

  it('requires a command', async () => {
    await expect(rtkCheckCommand().exitOverride().parseAsync(['--json'], { from: 'user' })).rejects.toMatchObject({
      code: 'commander.missingArgument',
    });
  });
});

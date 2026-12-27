// Delivery check cases that only a real Windows runner shows: a PowerShell call read through the real hook, paths with a drive letter,
// a git.exe called by its full path, the rules of a check script as Windows applies them (the extension and the location decide, the
// mode bits do not), and an 8.3 short name. The other delivery check tests run on every platform. This file runs on win32 only and
// needs no build: it runs the hook script and the check script directly, not dist/.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { validateCheckPath } from '../../scripts/lib/delivery-check.mjs';

const root = process.cwd();
const hookScript = join(root, 'scripts', 'delivery-check-hook.mjs');
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

// A Git repository with one commit; the checks run from inside it.
function makeRepo(): string {
  const repo = tempDir('omc-delivery-repo-');
  const env = { ...process.env, ...GIT_ENV };
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  writeFileSync(join(repo, 'README.md'), 'x\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repo, env });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, env });
  return repo;
}

// Prints the verdict JSON and records what the script was given, in a check script outside any repository.
function recordingCheck(verdict: Record<string, string>): { script: string; record: string } {
  const dir = tempDir('omc-delivery-record-');
  const record = join(dir, 'record.json');
  const script = join(dir, 'check.cjs');
  writeFileSync(
    script,
    `const fs = require('node:fs');
     fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ stdin: fs.readFileSync(0, 'utf8'), env: process.env }));
     process.stdout.write(${JSON.stringify(JSON.stringify(verdict))});\n`,
  );
  return { script, record };
}

interface HookRun {
  status: number | null;
  stderr: string;
}

// Node does not start on Windows without SYSTEMROOT, so it is passed on with PATH and the home directory.
function runHook(input: object, cwd: string, env: Record<string, string>): HookRun {
  const home = tempDir('omc-delivery-home-');
  const result = spawnSync(process.execPath, [hookScript], {
    cwd,
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', HOME: home, USERPROFILE: home, ...env },
    timeout: 30_000,
  });
  return { status: result.status, stderr: result.stderr };
}

const bashPayload = (command: string, cwd: string) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command },
  cwd,
  session_id: 'delivery-test',
});

const psPayload = (command: string, cwd: string) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'PowerShell',
  tool_input: { command },
  cwd,
  session_id: 'delivery-test',
});

// The request the hook gave the check script: its stage and the directory it runs in.
function sentTo(record: string): { stage: string; cwd: string } {
  return JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin);
}

describe.skipIf(process.platform !== 'win32')('delivery check on Windows', () => {
  describe('PowerShell calls through the real hook', () => {
    it.each([
      ['Invoke-Expression', "Invoke-Expression 'git push origin main'"],
      ['a git subcommand in a variable', 'git $sub origin main'],
      ['a .NET call', "[System.Diagnostics.Process]::Start('git', 'push origin main')"],
      ['a string that is not closed', "git push origin 'main"],
    ])('refuses %s, which the reader cannot read', (_name, command) => {
      const repo = makeRepo();
      const { script, record } = recordingCheck({ verdict: 'accepted' });
      const run = runHook(psPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
      expect(run.status).toBe(2);
      expect(run.stderr).toContain('cannot be read');
      expect(() => readFileSync(record, 'utf8')).toThrow();
    });

    it('runs the check for git.exe called by its full path with a drive letter, in the payload directory', () => {
      const repo = makeRepo();
      const { script, record } = recordingCheck({ verdict: 'accepted' });
      const run = runHook(psPayload("& 'C:\\Program Files\\Git\\cmd\\git.exe' push origin main", repo), repo, {
        OMC_DELIVERY_CHECK_COMMAND: script,
      });
      expect(run.status).toBe(0);
      expect(sentTo(record)).toMatchObject({ stage: 'push', cwd: resolve(repo) });
    });

    it('runs the merge check for gh.exe with -R before the subcommand', () => {
      const repo = makeRepo();
      const { script, record } = recordingCheck({ verdict: 'repair', reason: 'stale head' });
      const run = runHook(psPayload('gh.exe pr -R owner/repo merge 7 --squash', repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
      expect(run.status).toBe(2);
      expect(sentTo(record).stage).toBe('merge');
    });

    it('reads a push after Set-Location -Path to a repository with a drive letter, not the payload directory', () => {
      const repo = makeRepo();
      const elsewhere = tempDir('omc-delivery-elsewhere-');
      const { script, record } = recordingCheck({ verdict: 'accepted' });
      const run = runHook(psPayload(`Set-Location -Path '${repo}'; git push origin main`, elsewhere), elsewhere, {
        OMC_DELIVERY_CHECK_COMMAND: script,
      });
      expect(run.status).toBe(0);
      expect(sentTo(record).cwd).toBe(resolve(repo));
    });

    it('reads git -C with a drive-letter directory as the directory of the push', () => {
      const repo = makeRepo();
      const elsewhere = tempDir('omc-delivery-elsewhere-');
      const { script, record } = recordingCheck({ verdict: 'accepted' });
      const run = runHook(psPayload(`git -C '${repo}' push origin main`, elsewhere), elsewhere, { OMC_DELIVERY_CHECK_COMMAND: script });
      expect(run.status).toBe(0);
      expect(sentTo(record).cwd).toBe(resolve(repo));
    });
  });

  describe('Bash calls through the real hook', () => {
    it('lets a real git push through when the .cjs check accepts it', () => {
      const remote = tempDir('omc-delivery-remote-');
      execFileSync('git', ['init', '-q', '--bare', remote], { env: { ...process.env, ...GIT_ENV } });
      const repo = makeRepo();
      execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: repo, env: { ...process.env, ...GIT_ENV } });
      const { script, record } = recordingCheck({ verdict: 'accepted' });
      const run = runHook(bashPayload('git push origin HEAD', repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
      expect(run.status).toBe(0);
      expect(sentTo(record)).toMatchObject({ stage: 'push', cwd: resolve(repo) });
    });

    it('gives the check script LANG and SYSTEMROOT, and not the environment of the hook', () => {
      const repo = makeRepo();
      const { script, record } = recordingCheck({ verdict: 'accepted' });
      const run = runHook(bashPayload('git push origin main', repo), repo, {
        OMC_DELIVERY_CHECK_COMMAND: script,
        DELIVERY_TEST_SECRET: 'not for the check',
      });
      expect(run.status).toBe(0);
      const { env } = JSON.parse(readFileSync(record, 'utf8'));
      expect(env.LANG).toBe('C');
      expect(env.SYSTEMROOT).toBe(process.env.SYSTEMROOT);
      expect(env).not.toHaveProperty('DELIVERY_TEST_SECRET');
    });
  });

  // The Windows rules of validateCheckPath: a script Node runs, judged by its extension and its location; no owner or mode bits.
  describe('the check script under the Windows rules', () => {
    it('takes a .mjs script outside the repository whatever its mode bits', () => {
      const repo = makeRepo();
      const script = join(tempDir('omc-delivery-win-'), 'check.mjs');
      writeFileSync(script, 'process.stdout.write(\'{"verdict":"accepted"}\');\n');
      chmodSync(script, 0o777);
      expect(validateCheckPath(script, repo)).toBeNull();
    });

    it('refuses a script that Node does not run as a script, by its extension', () => {
      const repo = makeRepo();
      const script = join(tempDir('omc-delivery-win-'), 'check.sh');
      writeFileSync(script, 'echo accepted\n');
      expect(validateCheckPath(script, repo)).toContain('.mjs, .cjs or .js');
    });

    it('still refuses a script inside the repository, whatever its mode bits', () => {
      const repo = makeRepo();
      const script = join(repo, 'check.mjs');
      writeFileSync(script, 'process.stdout.write(\'{"verdict":"accepted"}\');\n');
      chmodSync(script, 0o700);
      expect(validateCheckPath(script, repo)).toContain('must live outside the repository');
    });

    it('still refuses a script inside the repository when it is named by its 8.3 short name', () => {
      const repo = makeRepo();
      const script = join(repo, 'check.mjs');
      writeFileSync(script, 'process.exit(0)\n');
      const short = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${script}") do @echo %~sI`], {
        encoding: 'utf8',
        windowsVerbatimArguments: true,
      }).trim();
      expect(short).not.toBe(script);
      expect(validateCheckPath(short, repo)).toContain('must live outside the repository');
    });
  });
});

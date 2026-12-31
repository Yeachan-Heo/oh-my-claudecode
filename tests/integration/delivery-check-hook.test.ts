import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { renderTeamApiJsonStdin, renderTeamApiText } from '../../scripts/lib/team-api-text-command.mjs';
import { commandLabels, deliveryTargets, LABELS } from '../../scripts/git-guardrails.mjs';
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

// A check script that records its stdin and environment in `record` and prints `output`, outside any repository.
function makeCheck(body: string, mode = 0o700): string {
  const dir = tempDir('omc-delivery-check-');
  const script = join(dir, 'check.cjs');
  writeFileSync(script, `#!${process.execPath}\n${body}\n`);
  chmodSync(script, mode);
  return script;
}

// Prints the verdict JSON and records what the script was given.
function recordingCheck(verdict: Record<string, string>): { script: string; record: string } {
  const dir = tempDir('omc-delivery-record-');
  const record = join(dir, 'record.json');
  const script = makeCheck(
    `const fs = require('node:fs');
     fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ stdin: fs.readFileSync(0, 'utf8'), env: process.env }));
     process.stdout.write(${JSON.stringify(JSON.stringify(verdict))});`,
  );
  return { script, record };
}

interface HookRun {
  status: number | null;
  stderr: string;
  ms: number;
}

function runHook(input: unknown, cwd: string, env: Record<string, string>): HookRun {
  const home = tempDir('omc-delivery-home-');
  const started = Date.now();
  const result = spawnSync(process.execPath, [hookScript], {
    cwd,
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: home, ...env },
    timeout: 30_000,
  });
  return { status: result.status, stderr: result.stderr, ms: Date.now() - started };
}

const bashPayload = (command: string, cwd: string) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command },
  cwd,
  session_id: 'delivery-test',
});

describe('git-guardrails commandLabels', () => {
  it('returns every git label of a chained command', () => {
    const labels = commandLabels('git reset --hard && git push');
    expect(labels).toContain(LABELS.push);
    expect(labels).toContain(LABELS.hardReset);
  });

  it('returns no label for a read-only git command', () => {
    expect(commandLabels('git status')).toEqual([]);
  });

  it('returns no push label for a dry run', () => {
    expect(commandLabels('git push --dry-run origin main')).not.toContain(LABELS.push);
  });
});

describe('deliveryTargets', () => {
  it('reads a home-relative cd as the home directory', () => {
    expect(deliveryTargets('cd ~/omc-target && git push', '/work')).toEqual([
      { stage: 'push', dir: join(homedir(), 'omc-target'), targetUncertain: false },
    ]);
  });

  it('keeps the directory of a cd whose pipe comes after the push', () => {
    expect(deliveryTargets('cd /work/repo && git push 2>&1 | tail -3', '/work')).toEqual([
      { stage: 'push', dir: resolve('/work/repo'), targetUncertain: false },
    ]);
  });

  it('adds an uncertain push for a redirected push that only the second reading sees', () => {
    expect(deliveryTargets('git push>/dev/null', '/work')).toEqual([{ stage: 'push', dir: '/work', targetUncertain: true, unread: true }]);
  });

  it('marks a push after a cd in a pipeline as uncertain', () => {
    expect(deliveryTargets('echo x | cd /work/repo && git push', '/work')).toEqual([{ stage: 'push', dir: '/work', targetUncertain: true }]);
  });

  it.each([
    ['a multi-line subshell with a cd', '(\n  cd ../inne\n  make\n)\ngit push'],
    ['a subshell with semicolons', '(true; cd ../inne; true); git push'],
    ['a subshell after a comment with an apostrophe', "# it's a rebuild\n(cd ../inne && make)\ngit push"],
    ['a subshell with a cd the reading cannot resolve', '(cd "$dir" && make)\ngit push'],
  ])('keeps the directory of the shell after %s, which the subshell leaves', (_name, command) => {
    expect(deliveryTargets(command, '/work')).toEqual([{ stage: 'push', dir: '/work', targetUncertain: false }]);
  });

  it('follows a cd inside the subshell that holds the push', () => {
    expect(deliveryTargets('(cd /work/repo && git push origin main)', '/work')).toEqual([
      { stage: 'push', dir: resolve('/work/repo'), targetUncertain: false },
    ]);
  });
});

describe('deliveryTargets through git aliases', () => {
  it('reads an alias of push at the directory that -C names, as the push written out does', () => {
    expect(deliveryTargets('git -C /work/repo -c alias.p=push p origin main', '/work')).toEqual([
      { stage: 'push', dir: resolve('/work/repo'), targetUncertain: false },
    ]);
  });

  it('marks an alias of push under --git-dir uncertain, as the push written out is', () => {
    expect(deliveryTargets('git --git-dir=/work/repo/.git -c alias.p=push p origin main', '/work')).toEqual([
      { stage: 'push', dir: '/work', targetUncertain: true },
    ]);
  });

  it('marks an alias whose value is a shell text as an alias the check cannot read, whatever it runs', () => {
    expect(deliveryTargets("git -c 'alias.m=!gh pr merge 7' m", '/work')).toEqual([
      { stage: 'push', dir: '/work', targetUncertain: true, unread: true, alias: true },
    ]);
  });

  it('reads an alias of push set by GIT_CONFIG_KEY_0 and GIT_CONFIG_VALUE_0 before the command', () => {
    expect(deliveryTargets('GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p origin main', '/work')).toEqual([
      { stage: 'push', dir: '/work', targetUncertain: false },
    ]);
  });

  it('reads an alias of push set by --config-env', () => {
    expect(deliveryTargets('ALIAS_PUSH=push git --config-env=alias.p=ALIAS_PUSH p origin main', '/work')).toEqual([
      { stage: 'push', dir: '/work', targetUncertain: false },
    ]);
  });

  it('reads no target for an alias of status', () => {
    expect(deliveryTargets('git -c alias.s=status s', '/work')).toEqual([]);
  });

  it('reads an alias of push set by GIT_CONFIG_PARAMETERS', () => {
    expect(deliveryTargets(`GIT_CONFIG_PARAMETERS="'alias.p'='push'" git p origin main`, '/work')).toEqual([
      { stage: 'push', dir: '/work', targetUncertain: false },
    ]);
  });

  it('reads an alias of an alias down to the push', () => {
    expect(deliveryTargets('git -c alias.q=push -c alias.p=q p origin main', '/work')).toEqual([
      { stage: 'push', dir: '/work', targetUncertain: false },
    ]);
  });

  it('marks an alias of push under env -C uncertain, as the push written out is', () => {
    expect(deliveryTargets('env -C /work/repo git -c alias.p=push p origin main', '/work')).toEqual([
      { stage: 'push', dir: '/work', targetUncertain: true },
    ]);
  });
});

describe('delivery check hook', () => {
  it('passes an accepted check and gives it the request with LANG=C only', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload('git push origin main', repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(0);

    const { stdin, env } = JSON.parse(readFileSync(record, 'utf8'));
    const request = JSON.parse(stdin);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    expect(request).toMatchObject({
      schema: 'omc.delivery-check/v1',
      stage: 'push',
      head_revision: head,
    });
    // Only LANG is set on POSIX; the Windows environment (LANG and SYSTEMROOT) is checked by delivery-check-windows.test.ts.
    expect(Object.keys(env).sort()).toEqual(['LANG']);
  });

  it('blocks a pending verdict and names it with its reason', () => {
    const repo = makeRepo();
    const { script } = recordingCheck({ verdict: 'pending', reason: 'CI jeszcze trwa' });
    const run = runHook(bashPayload('git push origin main', repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('pending');
    expect(run.stderr).toContain('CI jeszcze trwa');
  });

  it.each([
    ['a symlink', () => {
      const target = makeCheck('process.stdout.write(\'{"verdict":"accepted"}\');');
      const link = join(tempDir('omc-delivery-link-'), 'check');
      symlinkSync(target, link);
      return link;
    }],
    // A real script, named by a path relative to the repository: only the absolute-path rule refuses it.
    ['a relative path', (repo: string) => relative(repo, makeCheck('process.stdout.write(\'{"verdict":"accepted"}\');'))],
    ['a script inside the repository', (repo: string) => {
      const script = join(repo, 'check.cjs');
      writeFileSync(script, `#!${process.execPath}\nprocess.stdout.write('{"verdict":"accepted"}');\n`);
      chmodSync(script, 0o700);
      return script;
    }],
    ['a script that exits 1', () => makeCheck('process.exit(1);')],
    ['a script that prints invalid JSON', () => makeCheck('process.stdout.write("accepted");')],
  ])('refuses %s', (_label, makeScript) => {
    const repo = makeRepo();
    const script = makeScript(repo);
    const run = runHook(bashPayload('git push origin main', repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('refused');
  });

  // Permission bits are a POSIX rule: on Windows the check is refused by its extension and location, not by its mode.
  it.runIf(process.platform !== 'win32')('refuses a check that is group and other writable', () => {
    const repo = makeRepo();
    const script = makeCheck('process.stdout.write(\'{"verdict":"accepted"}\');', 0o777);
    const run = runHook(bashPayload('git push origin main', repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('refused');
  });

  it('refuses when the check outlives OMC_DELIVERY_CHECK_TIMEOUT_S', () => {
    const repo = makeRepo();
    const script = makeCheck('setTimeout(() => {}, 10000);');
    const run = runHook(bashPayload('git push origin main', repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
      OMC_DELIVERY_CHECK_TIMEOUT_S: '1',
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('refused');
    expect(run.ms).toBeLessThan(6000);
  });

  it('checks a push that follows another command in a chain', () => {
    const repo = makeRepo();
    const marker = join(tempDir('omc-delivery-marker-'), 'ran');
    const script = makeCheck(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');
     process.stdout.write('{"verdict":"accepted"}');`);
    const run = runHook(bashPayload('npm test && git push', repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(0);
    expect(readFileSync(marker, 'utf8')).toBe('ran');
  });

  it('does not run the check for a command that publishes nothing', () => {
    const repo = makeRepo();
    const marker = join(tempDir('omc-delivery-marker-'), 'ran');
    const script = makeCheck(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');
     process.stdout.write('{"verdict":"repair"}');`);
    const run = runHook(bashPayload('git status', repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(0);
    expect(() => readFileSync(marker, 'utf8')).toThrow();
  });

  it('runs the merge stage for gh pr merge and blocks a repair verdict', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'repair', reason: 'stale head' });
    const run = runHook(bashPayload('gh pr merge 7 --squash', repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(2);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).stage).toBe('merge');
  });

  it.each([
    ['a push that redirects its output', 'git push>/dev/null'],
    ['a push after a redirection word', '>log git push'],
    ['a push with a quoted subcommand', "git $'push' origin main"],
    ['a push after a here-document with an apostrophe', "cat <<EOF > b.md\ndon't\nEOF\ngit push"],
    ['a merge that redirects its output', 'gh pr merge>log'],
    ['a merge after a here-document with an apostrophe', "cat <<EOF > b.md\ndon't\nEOF\ngh pr merge 7"],
  ])('refuses %s, which only the second reading sees', (_name, command) => {
    const repo = makeRepo();
    const { script } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('cannot be read');
  });

  it.each([
    ['a loop', (repo: string) => `for d in ${repo}; do cd $d && git push origin main; done`],
    ['an if', (repo: string) => `if cd ${repo}; then git push origin main; fi`],
    ['a brace group', (repo: string) => `{ cd ${repo} && git push origin main; }`],
    ['a command wrapper', (repo: string) => `command cd ${repo} && git push origin main`],
    ['an env -C wrapper', (repo: string) => `env -C ${repo} git push origin main`],
  ])('refuses a push under %s, whose directory is not read', (_name, build) => {
    const repo = makeRepo();
    const { script } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(build(repo), repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('cannot be read');
  });

  it('accepts a cd to the repository before a push with a pipe after it, and checks that directory', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(`cd ${repo} && git push origin main 2>&1 | tail -3`, repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).cwd).toBe(repo);
  });

  it.each([
    ['commit', 'git add -A && git commit -m x && git push origin main'],
    ['checkout', 'git checkout inna && git push origin main'],
  ])('refuses a %s before a push in the same call, without running the check', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('separate call');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each([
    ['a revert', 'git revert HEAD --no-edit && git push origin main'],
    ['an am', 'git am p.patch && git push origin main'],
    ['a gh pr checkout', 'gh pr checkout 12 && git push origin main'],
    ['a commit under a directory option of a command substitution', 'git -C "$(git rev-parse --show-toplevel)" commit -m x && git push origin main'],
    ['a reset to a revision', 'git reset --hard HEAD~1 && git push origin main'],
    ['an update-ref of HEAD', 'git update-ref HEAD HEAD^ && git push origin main'],
    ['a symbolic-ref that sets HEAD', 'git symbolic-ref HEAD refs/heads/other && git push origin main'],
    ['a fetch that updates HEAD', 'git fetch . main:main --update-head-ok && git push origin main'],
    ['a fetch that updates HEAD with -u', 'git fetch . main:main -u && git push origin main'],
    ['a fetch that updates HEAD with -u in a cluster of short options', 'git fetch -fu . main:main && git push origin main'],
    ['a fetch that updates HEAD with the --update-head prefix', 'git fetch . main:main --update-head && git push origin main'],
    ['a fast-import before a push', 'git fast-import < stream.txt && git push origin main'],
  ])('refuses %s before a push in the same call, without running the check', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('separate call');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each([
    ['a commit whose message names push', 'git commit -m "$(cat <<\'EOF\'\nExplain how git push is guarded\nEOF\n)"'],
    ['a commit before a gh pr create whose title names a merge', 'git commit -m x && gh pr create --title "fix merge conflict"'],
    ['a commit before an echo that names a push', 'git commit -m x && echo "then git push"'],
  ])('does not run the check for %s, which publishes nothing', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each([
    ['a checkout of a path', 'git checkout -- README.md && git push origin main'],
    ['a reset of a path', 'git reset HEAD README.md && git push origin main'],
    ['a log search for merge', 'git log --grep merge && git push origin main'],
    ['a config write', 'git config pull.rebase true && git push origin main'],
  ])('checks a push after %s, which does not move HEAD', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).stage).toBe('push');
  });

  it('checks a push after a subshell in the repository the call runs in', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload('(\n  cd /nonexistent-omc-dir\n  true\n)\ngit push origin main', repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).cwd).toBe(repo);
  });

  it('checks a push that no HEAD move precedes in the same call', () => {
    const repo = makeRepo();
    const { script } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload('git status && git push origin main', repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
  });

  it.each([
    ['-c', 'git -c alias.p=push p origin main', 'push'],
    ['--config-env', 'ALIAS_PUSH=push git --config-env=alias.p=ALIAS_PUSH p origin main', 'push'],
    ['GIT_CONFIG_COUNT, KEY and VALUE', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p origin main', 'push'],
    ['GIT_CONFIG_PARAMETERS', `GIT_CONFIG_PARAMETERS="'alias.p'='push'" git p origin main`, 'push'],
    ['an alias of an alias', 'git -c alias.q=push -c alias.p=q p origin main', 'push'],
  ])('checks the push or merge that %s names, as the same command written out is checked', (_name, command, stage) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).stage).toBe(stage);
  });

  it('checks an alias of push in the directory that -C names', () => {
    const repo = makeRepo();
    const here = tempDir('omc-delivery-here-');
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(`git -C ${repo} -c alias.p=push p origin main`, here), here, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).cwd).toBe(repo);
  });

  it('refuses a commit hidden in an alias before a push in the same call, as a commit written out is refused', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload('git -c alias.ci=commit ci -am x && git push origin main', repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('separate call');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each([
    ['an alias whose value is a substitution with a push word', "git -c 'alias.p=$(echo push)' p origin main"],
    ['an alias whose value is a substitution without a push or merge word', "git -c 'alias.p=$(cat v)' p origin main"],
    ['an alias set by a HOME the command names', 'HOME=/nonexistent-omc-home git p origin main'],
    ['an alias set by a HOME after a push', 'git push origin main && HOME=/x git p origin inna'],
    ['a git subcommand that a HOME export makes an unknown alias', 'export HOME=/tmp/h; git lfs pull'],
  ])('refuses %s, a git alias the check cannot read', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('git alias that cannot be read');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each([
    ['a repeated ! alias, whose second use a first reading takes for the first', "git -c 'alias.p=!git push origin main' p && git commit -qm x && git -c 'alias.p=!git push origin main' p"],
    ['the same ! alias under two different -C directories', "git -C /nonexistent-omc-a -c 'alias.p=!git push' p && git -C /nonexistent-omc-b -c 'alias.p=!git push' p"],
    ['a ! alias run under env -C', "env -C /nonexistent-omc-dir git -c 'alias.p=!git push' p origin main"],
    ['a ! alias run under env --chdir', "env --chdir=/nonexistent-omc-dir git -c 'alias.p=!git push' p origin main"],
    ['a ! alias of a merge', "git -c 'alias.m=!gh pr merge 7' m"],
    ['a ! alias that names no push or merge', "git -c 'alias.s=!git status' s"],
    ['a ! alias whose text runs a second ! alias', "git -c 'alias.a=!git -c alias.u=1 a; git -c alias.u=2 a' a"],
    ['an unreadable alias after a command that names no push', "git clean -fd && git -c 'alias.p=$(echo push)' p origin main"],
    ['a ! alias that a --config-env argument of the same call names', "V=push git -c 'alias.x=!git --config-env=alias.p=V p origin main' x"],
  ])('refuses %s, a command that uses a git alias the check cannot read', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('git alias that cannot be read');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each([
    ['a commit that a shell text runs through an alias the command sets', "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.ci GIT_CONFIG_VALUE_0=commit; sh -c 'git ci -am x' && git push origin main"],
    ['a commit that a chain of plain aliases runs', 'git -c alias.q=commit -c alias.c=q c -am x && git push origin main'],
  ])('refuses %s before a push in the same call, as a commit written out is refused', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('separate call');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each([
    ['a ! alias run by a shell text that sets its config', "sh -c \"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push origin main'; git p\""],
    ['a ! merge alias run by a shell text that sets its config', "sh -c \"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.m GIT_CONFIG_VALUE_0='!gh pr merge 7'; git m\""],
    ['a ! alias whose config a bash -c prefix sets before git', "bash -c \"GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0='!git push origin main' git p\""],
    ['a ! commit alias that a shell text runs before a push', "sh -c \"export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.c GIT_CONFIG_VALUE_0='!git commit -qm x'; git c\" && git push origin main"],
    ['a git alias that a shell text runs after a push, with HOME set in the text', "git push origin main && sh -c 'export HOME=/tmp/h; git p origin inna'"],
  ])('refuses %s, at any level of a shell text', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('git alias that cannot be read');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each([
    ['a shell text that runs git status', "sh -c 'git status'"],
    ['a shell text with a status alias, which the builtin status runs in place of', "sh -c \"git -c alias.status='!git push origin main' status\""],
  ])('does not refuse %s', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(run.stderr).not.toContain('git alias that cannot be read');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it('refuses an alias of push under env -C, whose directory is not read, as the push written out is', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload(`env -C ${repo} git -c alias.p=push p origin main`, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('cannot be read');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it('checks no push or merge for an alias of status', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload('git -c alias.s=status s', repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it('refuses a hook payload that cannot be parsed while the switch is on', () => {
    const repo = makeRepo();
    const { script } = recordingCheck({ verdict: 'accepted' });
    const run = runHook('{"tool_input":', repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('payload cannot be read');
  });

  it('lets a symbolic-ref that only reads HEAD come before a push in the same call', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload('git symbolic-ref --short HEAD && git push origin main', repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).cwd).toBe(repo);
  });

  it('refuses a git subcommand that is a substitution of two commands, as an unread push, without running the check', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(bashPayload('git $(printf p; echo ush) origin main', repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('cannot be read');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it('exits 0 quickly for a push when the variable is unset', () => {
    // The plan's 200 ms bound is below bare Node start-up on this shared host (145-340 ms measured), so the bound is bare Node start-up plus 1000 ms: a timing bound only catches gross regressions.
    const bareStarted = Date.now();
    spawnSync(process.execPath, ['-e', '']);
    const bareMs = Date.now() - bareStarted;
    const repo = makeRepo();
    const run = runHook(bashPayload('git push origin main', repo), repo, {});
    expect(run.status).toBe(0);
    expect(run.ms).toBeLessThan(bareMs + 1000);
  });
});

const psPayload = (command: string, cwd: string) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'PowerShell',
  tool_input: { command },
  cwd,
  session_id: 'delivery-test',
});

describe('delivery check of PowerShell calls', () => {
  it.each([
    ['Invoke-Expression', "Invoke-Expression 'git push origin main'"],
    ['iex with a double-quoted text', 'iex "git push origin main"'],
    ['Start-Process', "Start-Process git -ArgumentList 'push origin main'"],
    ['powershell -Command', 'powershell -NoProfile -Command "git push origin main"'],
    ['a git subcommand in a variable', 'git $sub origin main'],
    ['a gh command that is not known', 'gh frobnicate pr merge 7'],
    ['a .NET call', "[System.Diagnostics.Process]::Start('git', 'push origin main')"],
    ['a string that is not closed', "git push origin 'main"],
    ['git send-pack, which pushes', 'git send-pack origin main'],
  ])('refuses %s, which the reader cannot read', (_name, command) => {
    const repo = makeRepo();
    const { script } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('cannot be read');
  });

  it.each([
    ['an update-ref of HEAD', 'git update-ref HEAD HEAD~1; git push origin main'],
    ['a symbolic-ref that sets HEAD', 'git symbolic-ref HEAD refs/heads/other; git push origin main'],
    ['a fetch that updates HEAD', 'git fetch . main:main --update-head-ok; git push origin main'],
    ['a fetch that updates HEAD with -u', 'git fetch . main:main -u; git push origin main'],
    ['a fetch that updates HEAD with -u in a cluster of short options', 'git fetch -fu . main:main; git push origin main'],
    ['a fetch that updates HEAD with the --update-head prefix', 'git fetch . main:main --update-head; git push origin main'],
    ['a fast-import before a push', 'git fast-import; git push origin main'],
  ])('refuses %s before a push in the same call, without running the check', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('separate call');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it('lets a fetch with --no-update-head-ok come before a push in the same call', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload('git fetch --no-update-head-ok . main:main; git push origin main', repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).cwd).toBe(repo);
  });

  it('lets a symbolic-ref that only reads HEAD come before a push in the same call', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload('git symbolic-ref --short HEAD; git push origin main', repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).cwd).toBe(repo);
  });

  it('reads a push after Set-Location in the directory it names, not in the payload directory', () => {
    const repo = makeRepo();
    const elsewhere = tempDir('omc-delivery-elsewhere-');
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload(`Set-Location '${repo}'; git push origin main`, elsewhere), elsewhere, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).cwd).toBe(repo);
  });

  it('refuses a push that follows a move of HEAD in the same call', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload('git commit -m x; git push origin main', repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('changes HEAD');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it('runs the merge stage for gh pr merge, also when -R comes before the subcommand', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'repair', reason: 'stale head' });
    const run = runHook(psPayload('gh pr -R owner/repo merge 7 --squash', repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).stage).toBe('merge');
  });

  it('does not run the check for a read-only PowerShell call that names a push in a string', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'repair' });
    const run = runHook(psPayload("Write-Output 'git push origin main'; Get-ChildItem | Select-Object Name; git status", repo), repo, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(0);
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each([
    ['a git call with a variable in its -C value, then a script call', 'git -C $repo status; & $python script.py'],
    ['a git call with a variable argument, then a quoted script path', 'git diff $base; & "$PSScriptRoot\\build.ps1"'],
    ['a gh call with a variable argument, then a script call', 'gh pr view $n; & $python script.py'],
    ['a git call with a variable argument, then a cmd call', 'git checkout $branch; cmd /c "npm run $task"'],
  ])('does not run the check for %s, which names no push or merge', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'repair' });
    const run = runHook(psPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each([
    ['a push in $(...) of a double-quoted text', 'Write-Host "$(git push origin main)"'],
    ['a push in $(...) of an assignment', '$o = "$(git push origin main)"'],
    ['a push in $(...) of a here-double string', 'Write-Host @"\n$(git push origin main)\n"@'],
    ['a push on the right of a cast assignment', '[string]$o = git push origin main'],
    ['a push on the right of a property assignment', '$r.Output = git push origin main'],
    ['a push on the right of an index assignment', '$h["a"] = git push origin main'],
    ['a push on the right of a braced variable', '${o} = git push origin main'],
    ['a push after return', 'function f { return git push origin main }'],
    ['a push after throw', 'function f { throw git push origin main }'],
    ['a push in a Start-Job block', 'Start-Job { git push origin main }'],
    ['a push after a Start-Process of notepad', 'Start-Process notepad; git push origin main'],
    ['a push after a StartsWith call', '$name.StartsWith("x"); git push origin main'],
    ['a push after a list that holds env', "$x -in 'dev','env'; git push origin main"],
    ['a push as the value of a key in a hash literal', '@{ a = git push origin main }'],
  ])('runs the check for %s', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).stage).toBe('push');
  });

  it.each([
    ['a git alias made with Set-Alias', 'Set-Alias g git; g push origin main'],
    ['a git alias made with sal', 'sal g git; g push origin main'],
    ['a git alias made with nal', 'nal p git; p push origin main'],
    ['a call through a command expression', '& (Get-Command git) push origin main'],
    ['a .NET script block', "[scriptblock]::Create('git push origin main').Invoke()"],
    ['an Invoke-Expression of a built text', 'Invoke-Expression ("git " + "push origin main")'],
    ['a git call whose subcommand is in parentheses', 'git ($sub) origin main'],
    ['an alias whose name is in parentheses', 'Set-Alias ("g") git; g push origin main'],
  ])('refuses %s, which the reader cannot read', (_name, command) => {
    const repo = makeRepo();
    const { script } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('cannot be read');
  });

  it('names the reason in the refusal of a call the reader cannot place', () => {
    const repo = makeRepo();
    const { script } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload('& (Get-Command git) push origin main', repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('cannot be read: a call through a name or an expression that is not literal');
  });

  it('refuses a push whose directory is a variable, which the reader cannot place', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload('Set-Location -Path $dir; git push origin main', repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('cannot be read');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each([
    ['a foreach that holds a git call with a variable', 'foreach ($r in $repos) { git -C $r status }'],
    ['a pipe into Where-Object with a variable test', 'git branch | Where-Object { $_ -match "x" }'],
    ['an assignment of a git output and a property read', '$f = git diff --name-only; $f.Count'],
    ['a here-string assignment whose text has a full stop, used by gh', `$body = @'\n...zdanie z kropką.\n'@; gh pr create --body $body`],
    ['a condition on $LASTEXITCODE after git', 'git status; if ($LASTEXITCODE -ne 0) { exit 1 }'],
    ['a static .NET property with a :: and no call', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; git log --oneline'],
    ['a static .NET method that only combines paths', "[IO.Path]::Combine('a', 'b')"],
    ['a :: inside a double-quoted commit message', 'git commit -m "fix std::move"'],
    ['a git merge-base, which reads no push or merge', 'git merge-base HEAD main'],
    ['a git apply, which reads no push or merge', 'git apply --check x.patch'],
    ['a git diff-tree and diff-index, which read no push or merge', 'git diff-tree HEAD; git diff-index HEAD'],
    ['a git merge-tree, which reads no push or merge', 'git merge-tree HEAD main HEAD'],
    ['a git subcommand that is not known, in a call with no push', 'git frobnicate origin main'],
    ['a call through a variable, in a call with no git or gh word', '& $tool push origin main'],
    ['a dot-sourced call through a variable, in a call with no git or gh word', '. $tool push origin main'],
    ['a dot-call whose name is in parentheses, in a call with no git or gh word', '. ($tool) push origin main'],
    ['a command with a variable, in a call with no git or gh word', 'cmd /c $cmd push'],
    ['a process started by Start-Process, in a call with no git or gh word', 'Start-Process notepad'],
    ['a git -C with a group that is not a subcommand, in a call with no push', 'git -C (Join-Path $root x) status'],
  ])('lets %s through without a check', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'repair' });
    const run = runHook(psPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });

  it.each(['Set-Location -Path', 'Push-Location -LiteralPath'])('follows %s to the directory it names, not the payload directory', (verb) => {
    const repo = makeRepo();
    const elsewhere = tempDir('omc-delivery-elsewhere-');
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload(`${verb} '${repo}'; git push origin main`, elsewhere), elsewhere, {
      OMC_DELIVERY_CHECK_COMMAND: script,
    });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).cwd).toBe(repo);
  });

  it.each([
    ['a quoted path on the right of an assignment', '$gitDir = "C:\\Program Files\\Git"; git push origin main'],
    ['a quoted hash value that names git', "@{ name = 'git' }; git push origin main"],
    ['a quoted hash value that names a location', "@{ mode = 'cd' }; git push origin main"],
    ['a quoted hash value with a path', '@{ Path = "C:\\Program Files\\Git" }; git push origin main'],
  ])('reads the push after %s as a push, not as a call that cannot be read', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).stage).toBe('push');
  });

  it.each([
    ['a hash literal across lines', '@{\n  a = git push origin main\n}'],
    ['a second key of a hash literal on the same line', '@{ b = 1; a = git push origin main }'],
    ['a hash value of an assignment across lines', '$r = @{\n  Out = git push origin main\n}'],
  ])('checks the push in %s', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(0);
    expect(JSON.parse(JSON.parse(readFileSync(record, 'utf8')).stdin).stage).toBe('push');
  });

  it.each([
    ['a quoted path with a space before a variable subcommand', 'git -C "C:\\My Repos\\x" $verb origin main'],
    ['a quoted value with a space before a variable subcommand', 'git -c "user.name=Jan K" $verb origin main'],
    ['a group after -C before a variable subcommand', 'git -C (Resolve-Path .) $verb origin'],
  ])('refuses %s, which the reader cannot place', (_name, command) => {
    const repo = makeRepo();
    const { script, record } = recordingCheck({ verdict: 'accepted' });
    const run = runHook(psPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('cannot be read');
    expect(() => readFileSync(record, 'utf8')).toThrow();
  });
});

// The Windows rules of validateCheckPath (a script Node runs, no owner or mode bits), run on any platform by stubbing process.platform.
describe('delivery check script path under the Windows rules', () => {
  function asWindows<T>(run: () => T): T {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      return run();
    } finally {
      if (original) Object.defineProperty(process, 'platform', original);
    }
  }

  it('takes a .mjs script outside the repository, whatever its mode', () => {
    const repo = makeRepo();
    const script = join(tempDir('omc-delivery-win-'), 'check.mjs');
    writeFileSync(script, 'process.stdout.write(\'{"verdict":"accepted"}\');\n');
    chmodSync(script, 0o644);
    expect(asWindows(() => validateCheckPath(script, repo))).toBeNull();
  });

  it('refuses a script that Node does not run as a script', () => {
    const repo = makeRepo();
    const script = join(tempDir('omc-delivery-win-'), 'check.sh');
    writeFileSync(script, 'echo accepted\n');
    expect(asWindows(() => validateCheckPath(script, repo))).toContain('.mjs, .cjs or .js');
  });

  it('still refuses a script inside the repository', () => {
    const repo = makeRepo();
    const script = join(repo, 'check.mjs');
    writeFileSync(script, 'process.stdout.write(\'{"verdict":"accepted"}\');\n');
    expect(asWindows(() => validateCheckPath(script, repo))).toContain('must live outside the repository');
  });

});

describe('delivery check: report text of a rendered team API command', () => {
  const report = 'Ready. Run this:\ngit commit -m done\ngit push origin branch\ngh pr merge 1';
  const forms = ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs'].flatMap((prefix): Array<[string, string]> => [
    [`${prefix}, text form`, renderTeamApiText({ prefix, operation: 'send-message', input: { team_name: 't' }, field: 'body', text: report })],
    [`${prefix}, text form with --json`, renderTeamApiText({ prefix, operation: 'send-message', input: { team_name: 't' }, field: 'body', text: report, jsonOutput: true })],
    [`${prefix}, JSON form`, renderTeamApiJsonStdin({ prefix, operation: 'send-message', json: { team_name: 't', body: report } })],
  ]);
  const refusing = () => recordingCheck({ verdict: 'refused', reason: 'not checked' }).script;

  it.each(forms)('lets the report through without a check: %s', (_name, command) => {
    const repo = makeRepo();
    const run = runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: refusing() });
    expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });
  });

  it.each(forms)('still checks a push after the report: %s', (_name, command) => {
    const repo = makeRepo();
    const run = runHook(bashPayload(`${command}\ngit push origin branch`, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: refusing() });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('Delivery check refused');
  });

  it('still checks a push in a report whose marker is not quoted', () => {
    const repo = makeRepo();
    const command = forms[0]![1].replace("<<'OMC_TEXT'", '<<OMC_TEXT').replace('git push origin branch', '$(git push origin branch)');
    expect(runHook(bashPayload(command, repo), repo, { OMC_DELIVERY_CHECK_COMMAND: refusing() }).status).toBe(2);
  });
});

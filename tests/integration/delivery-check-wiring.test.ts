// The wiring of the delivery check: the hooks.json entries reach the hook for the spellings of git and gh that the guard reads, the check runs in the
// directory the push or merge targets, and the hook has no onFailure of its own (with the switch off a failing hook must not block).
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { commandLabels, deliveryTargets, MERGE_LABEL } from '../../scripts/git-guardrails.mjs';
import { GIT_TIMEOUT_MS, MAX_TIMEOUT_S } from '../../scripts/lib/delivery-check.mjs';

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

function makeRepo(): string {
  const repo = tempDir('omc-wiring-repo-');
  const env = { ...process.env, ...GIT_ENV };
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  writeFileSync(join(repo, 'README.md'), 'x\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repo, env });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, env });
  return repo;
}

// A check outside any repository that records its stdin and prints an accepted verdict.
function recordingCheck(verdict: string): { script: string; record: string } {
  const dir = tempDir('omc-wiring-check-');
  const record = join(dir, 'record.json');
  const script = join(dir, 'check.cjs');
  writeFileSync(
    script,
    `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(record)}, fs.readFileSync(0, 'utf8'));\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ verdict }))});\n`,
  );
  chmodSync(script, 0o700);
  return { script, record };
}

const bashPayload = (command: string, cwd: string) => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: { command },
  cwd,
  session_id: 'delivery-wiring',
});

function runHook(command: string, cwd: string, env: Record<string, string>): number | null {
  const home = tempDir('omc-wiring-home-');
  const result = spawnSync(process.execPath, [hookScript], {
    cwd,
    input: JSON.stringify(bashPayload(command, cwd)),
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: home, ...env },
    timeout: 30_000,
  });
  return result.status;
}

// The `if` rule of a Bash hook entry: `Bash(<prefix> *)` matches a command that starts with the prefix; any other rule matches the text exactly.
function matchesIf(rule: string, command: string): boolean {
  const match = /^Bash\((.*)\)$/.exec(rule);
  if (!match) return false;
  const pattern = match[1] as string;
  return pattern.endsWith(' *') ? command.startsWith(pattern.slice(0, -1)) : command === pattern;
}

type HookEntry = { if?: string; onFailure?: string; args: string[] };
const HOOKS = JSON.parse(readFileSync(join(root, 'hooks', 'hooks.json'), 'utf8')) as {
  hooks: Record<string, Array<{ matcher?: string; hooks: HookEntry[] }>>;
};
const DELIVERY_ENTRIES = (HOOKS.hooks.PreToolUse ?? [])
  .flatMap((entry) => entry.hooks)
  .filter((hook) => hook.args.some((arg) => arg.endsWith('delivery-check-hook.mjs')));

describe('hooks.json delivery entries', () => {
  it.each([
    'git -C ../wt push origin HEAD',
    'git --no-pager push origin main',
    'git -c user.name=x push origin main',
    'gh -R owner/repo pr merge 7 --squash',
    'git push origin main',
    'gh pr merge 7 --squash',
    'cd ../other && git push origin main',
  ])('start the hook for %s', (command) => {
    expect(DELIVERY_ENTRIES.some((hook) => hook.if !== undefined && matchesIf(hook.if, command))).toBe(true);
  });

  it('has no onFailure of its own: a failing hook must not block users who did not switch the check on', () => {
    expect(DELIVERY_ENTRIES.length).toBeGreaterThan(0);
    expect(DELIVERY_ENTRIES.every((hook) => hook.onFailure === undefined)).toBe(true);
  });
});

describe('the push and merge labels of the guard', () => {
  it.each([
    'gh -R owner/repo pr merge 7',
    'gh --repo=owner/repo pr merge 7',
    'env GH_TOKEN=x gh pr merge 7',
    'sudo gh pr merge 7',
  ])('labels %s as a merge', (command) => {
    expect(commandLabels(command)).toContain(MERGE_LABEL);
  });
});

describe('deliveryTargets', () => {
  it('reads the directory of git -C', () => {
    expect(deliveryTargets('git -C /other/repo push origin main', '/here')).toEqual([
      { stage: 'push', dir: '/other/repo', targetUncertain: false },
    ]);
  });

  it('follows a cd before the push', () => {
    expect(deliveryTargets('cd /other/repo && git push origin main', '/here')).toEqual([
      { stage: 'push', dir: '/other/repo', targetUncertain: false },
    ]);
  });

  it('marks a push nested in a shell text as uncertain', () => {
    expect(deliveryTargets("bash -c 'git push origin main'", '/here')[0]?.targetUncertain).toBe(true);
  });
});

describe('delivery check hook targets', () => {
  it('checks the repository that git -C names, not the working directory', () => {
    const here = makeRepo();
    const other = makeRepo();
    const { script, record } = recordingCheck('accepted');
    const status = runHook(`git -C ${other} push origin main`, here, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(status).toBe(0);
    const request = JSON.parse(readFileSync(record, 'utf8'));
    expect(request.head_revision).toBe(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: other, encoding: 'utf8' }).trim());
  });

  it('runs the merge check for gh -R owner/repo pr merge and blocks a repair verdict', () => {
    const repo = makeRepo();
    const { script } = recordingCheck('repair');
    expect(runHook('gh -R owner/repo pr merge 7 --squash', repo, { OMC_DELIVERY_CHECK_COMMAND: script })).toBe(2);
  });
});

describe('delivery check timeouts', () => {
  it('keeps the six git calls and the check inside the 600 s hook budget', () => {
    const gitSeconds = (6 * GIT_TIMEOUT_MS) / 1000;
    expect(MAX_TIMEOUT_S + gitSeconds).toBeLessThan(599.5);
  });
});

describe('delivery check script path', () => {
  it('refuses a relative path with the reason that names it', () => {
    const repo = makeRepo();
    const { script } = recordingCheck('accepted');
    const status = spawnSync(process.execPath, [hookScript], {
      cwd: repo,
      input: JSON.stringify(bashPayload('git push origin main', repo)),
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: tempDir('omc-wiring-home-'), OMC_DELIVERY_CHECK_COMMAND: relative(repo, script) },
      timeout: 30_000,
    });
    expect(status.status).toBe(2);
    expect(status.stderr).toContain('must be an absolute path');
  });
});

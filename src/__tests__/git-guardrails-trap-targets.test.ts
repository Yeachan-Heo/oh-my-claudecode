import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error the script module has no type declarations
import { deliveryTargets, destructiveCommandTargets } from '../../scripts/git-guardrails.mjs';

const REPO_ROOT = resolve(__dirname, '..', '..');
const GUARD = resolve(REPO_ROOT, 'scripts', 'git-guardrails.mjs');
const identity = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

let root: string;
let home: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'git-guardrails-trap-targets-'));
  home = join(root, 'home');
  mkdirSync(home);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): void {
  const result = spawnSync('git', args, {
    cwd,
    env: { ...process.env, ...identity },
    encoding: 'utf8',
    stdio: 'pipe',
  });
  expect(result.status, `${args.join(' ')}: ${result.stderr}`).toBe(0);
}

function dirtyRepo(): string {
  const repo = mkdtempSync(join(root, 'repo-'));
  git(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'tracked.txt'), 'one\n');
  git(repo, ['add', 'tracked.txt']);
  git(repo, ['commit', '-q', '-m', 'init']);
  writeFileSync(join(repo, 'tracked.txt'), 'two\n');
  writeFileSync(join(repo, 'new.txt'), 'untracked\n');
  return repo;
}

function runGuard(command: string, env: Record<string, string>, cwd: string): { status: number | null; stderr: string; stdout: string } {
  const childEnv: Record<string, string | undefined> = { ...process.env, HOME: home, ...env };
  delete childEnv.OMC_TEAM_WORKER;
  delete childEnv.OMC_TEAM_PR_FLOW;
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd });
  const result = spawnSync(process.execPath, [GUARD], {
    input: payload,
    cwd,
    env: childEnv as NodeJS.ProcessEnv,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
  });
  return { status: result.status, stderr: String(result.stderr), stdout: String(result.stdout) };
}

function snapshots(repo: string): string[] {
  const dir = join(repo, '.git', 'omc-preserve');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

describe('git guardrails: a trap action only adds targets and refusals', () => {
  it.each([
    ["trap 'git push' EXIT; git reset --hard>/dev/null", 'git reset --hard'],
    ["git reset --hard>/dev/null; trap 'git push' EXIT", 'git reset --hard'],
    ["trap 'git push' EXIT; git checkout .>/dev/null", 'git checkout . (working-tree discard)'],
    ["git checkout .>/dev/null; trap 'git push' EXIT", 'git checkout . (working-tree discard)'],
    ["trap 'git push' EXIT; git switch --discard-changes>/dev/null main", 'git switch -f (discards local changes)'],
    ["trap 'git reset --hard' EXIT; git switch --discard-changes>/dev/null main", 'git switch -f (discards local changes)'],
    ["trap 'git push' EXIT; git clean -fd>/dev/null", 'git clean -f'],
    ["trap 'git push' EXIT; trap 'git reset --hard>/dev/null' EXIT", 'git reset --hard'],
    ["trap 'git reset --hard>/dev/null' EXIT; trap 'git push' EXIT", 'git reset --hard'],
    ["trap 'git reset --hard' EXIT; git checkout .", 'git checkout . (working-tree discard)'],
    ["bash -c \"trap 'git push' EXIT; git reset --hard>/dev/null\"", 'git reset --hard'],
  ])('keeps %s visible as %s', (command, label) => {
    const labels = destructiveCommandTargets(command, root).map((target: { label: string }) => target.label);
    expect(labels).toContain(label);
  });

  it('does not repeat a trap target the splitter already found', () => {
    const targets = destructiveCommandTargets("trap 'git reset --hard' EXIT", root);
    expect(targets.filter((target: { label: string }) => target.label === 'git reset --hard')).toHaveLength(1);
  });

  it('keeps a trap action out of the enclosing command assignments', () => {
    const targets = destructiveCommandTargets("trap 'X=status' EXIT; git --config-env=alias.x=X x", root);
    expect(targets.map((target: { label: string }) => target.label)).toContain('git alias to inspect');
  });

  it.each(['trap -l X=status', 'trap -p X=status', 'trap X=status', 'trap -- X=status'])('reads no assignment from %s, which sets no action', (trap) => {
    const command = `${trap}; git --config-env=alias.x=X x`;
    const labels = destructiveCommandTargets(command, root).map((target: { label: string }) => target.label);
    expect(labels).toContain('git alias to inspect');
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1', X: 'reset --hard' }, root).status).toBe(2);
  });

  it('refuses an alias from an inherited variable a trap action only changes at exit', () => {
    const result = runGuard("trap 'X=status' EXIT; git --config-env=alias.x=X x", { OMC_GIT_GUARDRAILS: '1', X: 'push origin main' }, root);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('blocked "git alias to inspect"');
  });

  // A DEBUG action runs before each later command, and a signal can arrive before it, so either changes the variable git reads.
  it.each([
    'trap X=reset DEBUG',
    "trap 'X=reset' DEBUG",
    "builtin trap 'eval X=reset' DEBUG",
    'trap -- X=reset EXIT USR1',
  ])('refuses an alias from a variable that %s can change first', (trap) => {
    const command = `export X=status; ${trap}; git --config-env=alias.x=X x --hard`;
    const refused = runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('blocked "git alias to inspect"');
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, dirtyRepo()).status).toBe(2);
  });

  // A DEBUG action also runs before each command of the EXIT action, so it reads what that action assigns.
  it.each([
    `trap 'X="reset --hard"; :' EXIT; trap 'git --config-env=alias.x=X x' DEBUG; :`,
    `trap 'git --config-env=alias.x=X x' DEBUG; trap 'X="reset --hard"; :' EXIT`,
    `trap 'X="reset --hard"; :' EXIT; eval "trap 'git --config-env=alias.x=X x' DEBUG"; :`,
    `trap 'X="reset --hard"; :' EXIT; eval "tr'ap' 'git --config-env=alias.x=X x' DEBUG"; :`,
  ])('refuses an alias in a handler that runs inside the EXIT action: %s', (traps) => {
    const command = `export X=status; ${traps}`;
    const refused = runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('blocked "git alias to inspect"');
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, dirtyRepo()).status).toBe(2);
  });

  it.each(["trap 'Y=reset' EXIT", "trap 'Y=reset' DEBUG"])('allows the alias when %s does not assign its variable', (trap) => {
    expect(runGuard(`export X=status; ${trap}; git --config-env=alias.x=X x`, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(0);
  });

  it('refuses an alias in the EXIT action that assigns its variable, next to a discard the guard can snapshot', () => {
    const command = "export X=status; trap 'X=reset; git -C ../other --config-env=alias.x=X x --hard' EXIT; git reset --hard";
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, dirtyRepo()).status).toBe(2);
  });

  // The hook runner lets a guard that runs past its limit through, so the time matters as much as the refusal.
  it('refuses a reset in time after a trap action that assigns one variable 100,000 times', () => {
    const command = `trap '${'X=;'.repeat(100_000)}' USR1; git reset --hard`;
    const started = Date.now();
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(2);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it.each([
    ['a reset in an EXIT action', "trap 'git reset --hard' EXIT"],
    ['a reset the splitter does not read', 'git reset --hard>/dev/null'],
  ])('refuses %s in time after 8,000 trap actions that assign different variables', (_name, reset) => {
    const command = `${Array.from({ length: 8_000 }, (_, index) => `trap X${index}= 0;`).join('')}${reset}`;
    const started = Date.now();
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(2);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it.each([
    ['git x;', 2_000, 8_000],
    ['HOME=/x git x;', 2_000, 8_000],
    ['sg;', 24_000, 12_000],
    ['X=1 sg;', 12_000, 12_000],
  ])('refuses a reset in time after many times %s next to a trap action that assigns many variables', (call, calls, variables) => {
    const action = Array.from({ length: variables }, (_, index) => `X${index}=;`).join('');
    const command = `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0=x; trap '${action}' EXIT; ${call.repeat(calls)} git reset --hard`;
    const started = Date.now();
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(2);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it('refuses a reset in time after many calls of an alias that runs scanned wrappers with an assignment', () => {
    const action = Array.from({ length: 14_000 }, (_, index) => `X${index}=;`).join('');
    const alias = `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0='!${'Y=1 sg;'.repeat(8)}'`;
    const command = `sg(){ :; }; export -f sg; ${alias}; trap '${action}' EXIT; ${'git x;'.repeat(4_000)} git reset --hard`;
    const started = Date.now();
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(2);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it.each([
    ['a here-document that is only data', 'cat', 0],
    ['a here-document of a command with the argument source', 'echo source', 0],
    ['a here-document of a lookup of source', 'command -v source', 0],
    ['a here-document the action sources', '. /dev/stdin', 2],
    ['a here-document the action sources through command', 'command -p . /dev/stdin', 2],
    ['a here-document the action sources in a group', '{ builtin source /dev/stdin; }', 2],
    ['a here-document the action sources in a function', 'function f { . /dev/stdin; }; f', 2],
  ])('reads %s in an EXIT action', (_name, reader, status) => {
    const command = `export X=status\ntrap '${reader} <<E\nX=reset\nE\n' EXIT\ngit --config-env=alias.x=X x`;
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(status);
  });

  it.each([
    ["sub=push; trap 'p=git' DEBUG; $p $sub origin main", 'push'],
    ["sub=push; q=git; trap 'p=$q' DEBUG; $p $sub origin main", 'push'],
    ["sub=merge; trap 'p=gh' DEBUG; $p pr $sub 1", 'merge'],
    ["sub=push; trap 'p=echo; trap p=git DEBUG' DEBUG; :; $p $sub origin main", 'push'],
    [`sub=push; eval "trap 'p=git' DEBUG"; :; $p $sub origin main`, 'push'],
    ["sub=push; trap 'p=echo; { export p=git; }' DEBUG; $p $sub origin main", 'push'],
    ["sub=push; trap 'p=echo; if true; then declare -g p=git; fi' DEBUG; $p $sub origin main", 'push'],
    [`sub=push; trap 'p=echo; function f { eval ":;p=git"; }; f' DEBUG; $p $sub origin main`, 'push'],
    [`sub=push; trap 'p=echo; f() { command eval ":;p=git"; }; f' DEBUG; $p $sub origin main`, 'push'],
    [`sub=push; trap '${'eval '.repeat(120)}p=git' DEBUG; :; $p $sub origin main`, 'push'],
  ])('reads the program a trap action assigns in the delivery check: %s', (command, kind) => {
    expect(deliveryTargets(command, root).map((target: { stage: string }) => target.stage)).toEqual([kind]);
  });

  it.each([
    ['in a trap action', `trap '${'eval '.repeat(24_000)}p=git' DEBUG`],
    ['on the command line', `${'eval '.repeat(24_000)}p=git`],
  ])('refuses a long eval chain %s before the hook times out', (_where, chain) => {
    const started = Date.now();
    const labels = destructiveCommandTargets(`${chain}; git reset --hard`, root).map((target: { label: string }) => target.label);
    expect(labels).toContain('git reset --hard');
    expect(deliveryTargets(`${chain}; sub=push; $p $sub origin main`, root)).not.toEqual([]);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);

  it('refuses many values of one variable before the hook times out', () => {
    const values = Array.from({ length: 19_000 }, (_, i) => `X=${i.toString(36)}`).join(' ');
    const alias = `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.z GIT_CONFIG_VALUE_0='!${'X=zzz sg; '.repeat(120)}'; sg(){ :; }`;
    const started = Date.now();
    const command = `trap '${values}' EXIT; ${alias}; ${'git z; '.repeat(1_000)}git reset --hard`;
    expect(destructiveCommandTargets(command, root).map((target: { label: string }) => target.label)).toContain('git reset --hard');
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);

  it('never hides a discard label the same line gives without the trap', () => {
    const pairs = [
      ['git reset --hard>/dev/null', "trap 'git push' EXIT; git reset --hard>/dev/null"],
      ['git reset --hard>/dev/null', "trap 'git reset --hard' EXIT; git reset --hard>/dev/null"],
      ['git checkout .>/dev/null', "trap 'git reset --hard' EXIT; git checkout .>/dev/null"],
      ['git switch --discard-changes>/dev/null main', "trap 'git push' EXIT; git switch --discard-changes>/dev/null main"],
      ['git switch --discard-changes>/dev/null main', "trap 'git reset --hard' EXIT; git switch --discard-changes>/dev/null main"],
    ];
    for (const [plain, withTrap] of pairs) {
      const expected = destructiveCommandTargets(plain, root).map((target: { label: string }) => target.label);
      const actual = destructiveCommandTargets(withTrap, root).map((target: { label: string }) => target.label);
      for (const label of expected) expect(actual, withTrap).toContain(label);
    }
  });

  it.each([
    ["trap 'git push' EXIT; git reset --hard>/dev/null", 'git reset --hard'],
    ["git reset --hard>/dev/null; trap 'git push' EXIT", 'git reset --hard'],
    ["trap 'git push' EXIT; git checkout .>/dev/null", 'git checkout . (working-tree discard)'],
    ["trap 'git push' EXIT; git switch --discard-changes>/dev/null main", 'git switch -f (discards local changes)'],
    ["trap 'git reset --hard' EXIT; git checkout .", 'git reset --hard'],
  ])('refuses %s under OMC_PRESERVE_DIRTY=require', (command, label) => {
    const repo = dirtyRepo();
    const result = runGuard(command, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require' }, repo);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`blocked "${label}"`);
    expect(result.stderr).toContain('target-unknown');
  });

  it('still snapshots a reset after a trap push when preserve is not required', () => {
    const repo = dirtyRepo();
    const result = runGuard("trap 'git push' EXIT; git reset --hard>/dev/null", { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: '1' }, repo);
    expect(result.status).toBe(0);
    expect(snapshots(repo).length).toBeGreaterThan(0);
  });
});

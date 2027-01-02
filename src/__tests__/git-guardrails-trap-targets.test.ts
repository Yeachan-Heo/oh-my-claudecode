import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error the script module has no type declarations
import { commandLabels, deliveryTargets, destructiveCommandTargets, guardrailsVerdict, parsedDeliveryStages } from '../../scripts/git-guardrails.mjs';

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

function runGuard(command: string, env: Record<string, string>, cwd: string, tool = 'Bash'): { status: number | null; stderr: string; stdout: string } {
  const childEnv: Record<string, string | undefined> = { ...process.env, HOME: home, OMC_TEAM_WORKER: undefined, OMC_TEAM_PR_FLOW: undefined, ...env };
  const payload = JSON.stringify({ tool_name: tool, tool_input: { command }, cwd });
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

  it('refuses a reset in time after 8,000 overwrites of one branch', () => {
    const command = `${'git branch -f b; '.repeat(8_000)}git reset --hard`;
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
    ['U+0085 (next line)', '\u0085'],
    ['U+001C (file separator)', '\u001c'],
    ['U+001F (unit separator)', '\u001f'],
    ['U+FEFF (byte order mark)', '\ufeff'],
  ])('sees a function defined with %s that sources a here-document of an EXIT action', (_name, separator) => {
    const command = `export X=status\nfunction${separator}f { . /dev/stdin; }\ntrap 'f <<E\nX=reset\nE\n' EXIT\ngit --config-env=alias.x=X x`;
    expect(destructiveCommandTargets(command, root).map((target: { label: string }) => target.label)).toContain('git alias to inspect');
  });

  it('sees a function defined right after a case pattern', () => {
    const command = `export X=status\ncase x in x)function f { . /dev/stdin; };; esac\ntrap 'f <<E\nX=reset\nE\n' EXIT\ngit --config-env=alias.x=X x`;
    expect(destructiveCommandTargets(command, root).map((target: { label: string }) => target.label)).toContain('git alias to inspect');
  });

  it.each([
    "trap 'eval source /dev/stdin <<E\nX=reset\nE\n' DEBUG",
    "trap 'eval . /dev/stdin <<E\nX=reset\nE\n' EXIT",
  ])('refuses an alias from a here-document an eval of a trap action sources: %s', (trap) => {
    const command = `export X=status; ${trap}; git --config-env=alias.x=X x --hard`;
    const refused = runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('blocked "git alias to inspect"');
  });

  it.each([
    ["sub=push; trap 'p=git' DEBUG; $p $sub origin main", 'push'],
    ["sub=push; q=git; trap 'p=$q' DEBUG; $p $sub origin main", 'push'],
    ["sub=merge; trap 'p=gh' DEBUG; $p pr $sub 1", 'merge'],
    ["sub=push; trap 'p=echo; trap p=git DEBUG' DEBUG; :; $p $sub origin main", 'push'],
    [`sub=push; eval "trap 'p=git' DEBUG"; :; $p $sub origin main`, 'push'],
    ["sub=push; trap 'p=echo; { export p=git; }' DEBUG; $p $sub origin main", 'push'],
    ["sub=push; trap 'p=echo; printf -v p %s git' DEBUG; $p $sub origin main", 'push'],
    ["sub=push; trap 'p=echo; p[0]=git' DEBUG; $p $sub origin main", 'push'],
    ["a=merge; trap 'p=git; printf -v p %s gh' DEBUG; $p pr $a 5", 'merge'],
    ["sub=push; trap 'p=echo; read p <<< git' DEBUG; $p $sub origin main", 'push'],
    ["sub=push; trap 'p=echo; declare -n q=p; q=git' DEBUG; $p $sub origin main", 'push'],
    ["sub=push; trap 'p=echo; if true; then declare -g p=git; fi' DEBUG; $p $sub origin main", 'push'],
    [`sub=push; trap 'p=echo; function f { eval ":;p=git"; }; f' DEBUG; $p $sub origin main`, 'push'],
    [`sub=push; trap 'p=echo; f() { command eval ":;p=git"; }; f' DEBUG; $p $sub origin main`, 'push'],
    ["p=echo; sub=push; trap 'printf -v p %s git' DEBUG; $p $sub origin main", 'push'],
    ["p=echo; sub=push; trap 'printf -vp %s git' DEBUG; $p $sub origin main", 'push'],
    ["p=echo; sub=push; trap '{ printf -v p %s git; }' DEBUG; $p $sub origin main", 'push'],
    ["p=echo; sub=push; trap 'p[0]=git' DEBUG; $p $sub origin main", 'push'],
    ["p=echo; sub=push; trap 'read p <<< git' DEBUG; $p $sub origin main", 'push'],
    ["p=echo; sub=push; trap 'declare -n q=p; q=git' DEBUG; $p $sub origin main", 'push'],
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

  it('keeps the targets found before the time limit beside its label', () => {
    // A clock that passes the deadline after n reads: for some n the reset is found before the limit, and its target must stay in the result.
    const real = Date.now;
    const command = `git reset --hard; ${'x'.repeat(200_000)}`;
    const readings: string[] = [];
    try {
      for (let reads = 0; reads <= 60; reads += 1) {
        let count = 0;
        const start = real();
        Date.now = () => (++count > reads ? start + 1e9 : start);
        readings.push(destructiveCommandTargets(command, root).map((target: { label: string }) => target.label).join('|'));
      }
    } finally {
      Date.now = real;
    }
    expect(readings).toContain('text that takes too long to inspect|git reset --hard');
  }, 60_000);

  it('refuses a reset in time after 11 evals of a long word without an assignment', () => {
    const command = `${'eval '.repeat(11)}${'a'.repeat(200_000)}; git reset --hard`;
    const started = Date.now();
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(2);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it('refuses many values of one variable at the size limit, and still lists the reset', () => {
    const values = Array.from({ length: 19_000 }, (_, i) => `X=${i.toString(36)}`).join(' ');
    const alias = `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.z GIT_CONFIG_VALUE_0='!${'X=zzz sg; '.repeat(120)}'; sg(){ :; }`;
    const command = `trap '${values}' EXIT; ${alias}; ${'git z; '.repeat(1_000)}git reset --hard`;
    const labels = destructiveCommandTargets(command, root).map((target: { label: string }) => target.label);
    expect(labels).toContain('git reset --hard');
    expect(labels).toContain('shell text too large to inspect');
  }, 60_000);

  // The text of an eval runs in this shell, so what it assigns reaches the commands after it.
  it.each([
    "eval 'A=1; X=reset'",
    `eval "eval 'A=1; X=reset'"`,
    "command eval 'A=1; X=reset'",
    'eval "$(tool env); X=reset"',
    "eval '{ export X=reset; }'",
    "eval 'command export X=reset'",
    `function f { eval "A=1; X=reset"; }; f`,
  ])('refuses an alias from a variable that %s changes', (text) => {
    const command = `export X=status; ${text}; git --config-env=alias.x=X x --hard`;
    const refused = runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('blocked "git alias to inspect"');
  });

  it("refuses an alias whose config an eval assigns", () => {
    const command = `eval "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.r GIT_CONFIG_VALUE_0='reset --hard'"; git r`;
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(2);
  });

  it('reads the program an eval assigns in the delivery check', () => {
    expect(deliveryTargets("sub=push; p=echo; eval 'A=1; p=git'; $p $sub origin main", root).map((target: { stage: string }) => target.stage)).toEqual(['push']);
  });

  it.each([
    "trap 'p=echo; { export p=git; }' DEBUG",
    "trap 'p=echo; if true; then export p=git; fi' DEBUG",
    `trap 'p=echo; function f { eval ":;p=git"; }; f' DEBUG`,
  ])('reads the program that %s assigns in the delivery check', (text) => {
    expect(deliveryTargets(`git status; sub=push; ${text}; $p $sub origin main`, root).map((target: { stage: string }) => target.stage)).toEqual(['push']);
  });

  it.each([
    "eval 'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/x'",
    "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooks GIT_CONFIG_VALUE_0=/x; eval 'GIT_CONFIG_KEY_0+=Path'",
    "eval 'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.$K GIT_CONFIG_VALUE_0=/x'",
    "export GIT_CONFIG_COUNT=1 GIT_CONFIG_VALUE_0=/x; trap 'GIT_CONFIG_KEY_0=x; printf -v GIT_CONFIG_KEY_0 core.hooksPath' DEBUG",
  ])('refuses a commit when %s may skip its hooks', (text) => {
    const refused = runGuard(`${text}; git commit -m x`, { OMC_GIT_GUARDRAILS: '1' }, root);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('core.hooksPath');
  });

  it.each([
    "eval 'export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=/x'; git commit -m x",
    `eval "export GIT_CONFIG_PARAMETERS=\"'user.name=a'\""; git commit -m x`,
    `export X=status; bash -c "eval 'A=1; X=reset'"; git --config-env=alias.x=X x`,
    `export X=status; eval 'A=1; Y=reset'; git --config-env=alias.x=X x`,
    'eval "$(direnv hook bash)"; git status',
    'eval "$(ssh-agent -s)" && git push --dry-run && git commit -m "x"',
    `eval 'A=1; B=2'; git log --oneline; git co main`,
    `trap 'code=$?; rm -f "$t"; exit $code' EXIT; git commit -m "$code"`,
    "trap 'read -r line < log; echo $line' EXIT; git status",
  ])('allows a line whose eval or trap changes no variable git reads: %s', (command) => {
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(0);
  });

  it("finds no delivery target for a command that printf assigns in a trap action", () => {
    expect(deliveryTargets("trap 'printf -v p %s x' EXIT; npm test", root)).toEqual([]);
  });

  it.each([
    ["p=echo; sub=push; trap 'read -ap <<< git' DEBUG; $p $sub origin main", 'push'],
    [`p=echo; sub=push; trap "printf -v 'p[0]' %s git" DEBUG; $p $sub origin main`, 'push'],
    ["p2=echo; sub=push; trap 'read -ap2 <<< git' DEBUG; $p2 $sub origin main", 'push'],
    ["p_x=echo; sub=push; trap 'read -rap_x <<< git' DEBUG; $p_x $sub origin main", 'push'],
    ["p=echo; sub=push; trap 'read -n1 p <<< git' DEBUG; $p $sub origin main", 'push'],
  ])('reads the name a trap action writes with a glued -a or a subscript: %s', (command, kind) => {
    expect(deliveryTargets(command, root).map((target: { stage: string }) => target.stage)).toEqual([kind]);
  });

  it.each([
    "REPLY=echo; sub=push; trap 'read <<< git' DEBUG; $REPLY $sub origin main",
    "REPLY=echo; sub=push; trap 'read -rp Name <<< git' DEBUG; $REPLY $sub origin main",
    "REPLY=echo; sub=push; trap 'read -r < name.txt' DEBUG; $REPLY $sub origin main",
    "MAPFILE=echo; sub=push; trap 'mapfile -t <<< git' DEBUG; $MAPFILE $sub origin main",
    "MAPFILE=echo; sub=push; trap 'readarray -t <<< git' DEBUG; $MAPFILE $sub origin main",
  ])('reads the default name that a trap action writes when its reader names none: %s', (command) => {
    expect(deliveryTargets(command, root).map((target: { stage: string }) => target.stage)).toEqual(['push']);
  });

  it.each([
    "REPLY=echo; sub=push; trap 'read p' DEBUG; $REPLY $sub origin main",
    "MAPFILE=echo; sub=push; trap 'mapfile -t p' DEBUG; $MAPFILE $sub origin main",
  ])('does not read the default name as written when the reader of a trap action has a name of its own: %s', (command) => {
    expect(deliveryTargets(command, root)).toEqual([]);
  });

  it('refuses a reset in time after read -a with a 300,000-letter word', () => {
    const command = `trap 'read -${'a'.repeat(300_000)}.' EXIT; git reset --hard`;
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(2);
  }, 30_000);

  it.each([
    "p=echo; sub=push; trap 'echo could not read p' EXIT; $p $sub origin main",
    "p=echo; sub=push; trap 'echo wait for p' EXIT; $p $sub origin main",
  ])('does not read a read or for that is an argument of echo in a trap action as a write: %s', (command) => {
    expect(deliveryTargets(command, root)).toEqual([]);
  });

  it('reads a read that a group in a trap action writes, after an echo in the same group', () => {
    expect(deliveryTargets("p=echo; sub=push; trap '{ echo x; read p; } <<< git' DEBUG; $p $sub origin main", root).map((target: { stage: string }) => target.stage)).toEqual(['push']);
  });

  it('reads a clean that the command line runs itself, after a clean of a trap action', () => {
    expect(destructiveCommandTargets("trap 'git clean -f build' EXIT; >/dev/null git clean -fdx", root)).toContainEqual(
      expect.objectContaining({ label: 'git clean -f', gitArgs: null }),
    );
  });

  it('reads the here-document of a trap action that a function sources, when the line defines the function', () => {
    const command = "export X=status; f(){ . /dev/stdin; }; trap 'f <<E\nX=reset\nE\n' DEBUG; git --config-env=alias.x=X x --hard";
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(2);
  });

  it('does not read the here-document of a trap action as an assignment when no function is defined', () => {
    const command = "export X=status; trap 'cat <<E\nX=reset\nE\n' EXIT; git --config-env=alias.x=X x --hard";
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(0);
  });

  it('refuses an alias that a trap action sets before a function runs it', () => {
    expect(runGuard("export X=status; f() { git --config-env=alias.x=X x; }; trap 'X=reset; f' EXIT", { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(2);
  });

  it('refuses a shell text too large to read as unread, with its reason', () => {
    expect(deliveryTargets(`bash -c '${'a'.repeat(2_000_001)}'`, root)).toContainEqual(
      expect.objectContaining({ stage: 'push', unread: true, why: 'shell text too large to inspect' }),
    );
  }, 30_000);

  // The hook runner gives the guard its deadline (OMC_HOOK_DEADLINE_MS) and lets a guard that runs past it through.
  describe('when the time to read the command is over', () => {
    const late = { OMC_HOOK_DEADLINE_MS: '1' };
    const slow = 'text that takes too long to inspect';

    it('refuses the command when the guard is on', () => {
      const refused = runGuard('git log; ls', { OMC_GIT_GUARDRAILS: '1', ...late }, root);
      expect(refused.status).toBe(2);
      expect(refused.stderr).toContain(slow);
      expect(runGuard('git log; ls', { OMC_GIT_GUARDRAILS: '1', OMC_HOOK_DEADLINE_MS: String(Date.now() + 20_000) }, root).status).toBe(0);
    });

    it('refuses it with OMC_PRESERVE_DIRTY=require, and lets it run with a note with OMC_PRESERVE_DIRTY=1', () => {
      expect(runGuard('git log', { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: 'require', ...late }, dirtyRepo()).status).toBe(2);
      const noted = runGuard('git log', { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: '1', ...late }, dirtyRepo());
      expect(noted.status).toBe(0);
      expect(noted.stdout).toContain('not preserved');
    });

    it('lets it run when no unattended mode is active', () => {
      const env = { OMC_GIT_GUARDRAILS: '', ...late };
      expect(runGuard('git reset --hard', env, root).status).toBe(0);
    });

    // Runs the verdict in this process with the clock read past the limit from its second read on: the reading ends at its first check of the time.
    const verdictWithClockPast = async (tool: string, command: string, env: Record<string, string | undefined>) => {
      const vars: Record<string, string | undefined> = { OMC_TEAM_WORKER: undefined, OMC_TEAM_PR_FLOW: undefined, OMC_PRESERVE_DIRTY: undefined, ...env };
      const saved = Object.keys(vars).map((key) => [key, process.env[key]] as const);
      for (const [key, value] of Object.entries(vars)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      const real = Date.now;
      const start = real();
      let reads = 0;
      Date.now = () => (++reads > 1 ? start + 1e9 : start);
      try {
        return await guardrailsVerdict({ tool_name: tool, tool_input: { command }, cwd: root });
      } finally {
        Date.now = real;
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    };
    it.each([
      ['a long PowerShell text', 'PowerShell', `git reset --hard; ${'cd a;'.repeat(41_000)}`, { OMC_GIT_GUARDRAILS: '1' }],
      ['a long text under the team PR flow', 'Bash', `git status; ${'strace git '.repeat(45_000)}`, { OMC_GIT_GUARDRAILS: '0', OMC_TEAM_PR_FLOW: '1', OMC_TEAM_WORKER: 't/w' }],
    ])('ends the reading of %s when the clock passes the limit', async (_name, tool, command, env) => {
      const verdict = await verdictWithClockPast(tool, command, env);
      expect(verdict?.deny).toContain(slow);
    }, 40_000);

    it('gives the delivery check no reading to trust', () => {
      let now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 20_000));
      try {
        for (const read of [deliveryTargets, commandLabels, parsedDeliveryStages]) expect(() => read('git log', root)).toThrow(slow);
      } finally {
        clock.mockRestore();
      }
    });

    // Runs the verdict with the clock past the limit only inside a branch check (git branch -f), where a reading that has found targets is cut short.
    const verdictAtBranchCheck = async (command: string, cwd: string, env: Record<string, string | undefined>) => {
      const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
      const real = Date.now;
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      Date.now = () => (new Error().stack?.includes('branchMayExist') ? real() + 1e9 : real());
      try {
        return await guardrailsVerdict({ tool_name: 'Bash', tool_input: { command }, cwd });
      } finally {
        Date.now = real;
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    };

    it('keeps the targets read before a branch check runs past the limit', async () => {
      // The reset is read before the check of git branch -f. Its snapshot is still taken, and a guard that is on still refuses with the limit's label.
      const other = dirtyRepo();
      const cwd = mkdtempSync(join(root, 'cwd-'));
      const command = `git -C ${other} reset --hard; git -C ${other} branch -f b`;
      const noted = await verdictAtBranchCheck(command, cwd, { OMC_GIT_GUARDRAILS: '0', OMC_PRESERVE_DIRTY: '1' });
      expect(noted?.note).toContain(`${other}/.git/omc-preserve/`);
      const refused = await verdictAtBranchCheck(command, cwd, { OMC_GIT_GUARDRAILS: '1', OMC_PRESERVE_DIRTY: undefined });
      expect(refused?.deny).toContain(slow);
    }, 30_000);
  });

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

describe('git guardrails: reads and calls in a trap action', () => {
  // A trap action that defines echo as a function runs its words, so the read it holds writes the variable the alias reads.
  it('refuses an alias from a variable that a read in a trap action writes, when the action defines echo', () => {
    const command = "export X=status; trap 'echo() { \"$@\"; }; echo read X <<< reset' DEBUG; git --config-env=alias.x=X x --hard";
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(2);
  });

  // A function that an EXIT action calls runs its body when it is called: the reset in the body is read whatever the action does.
  it('refuses a reset in a function that a trap action calls at exit', () => {
    const labels = destructiveCommandTargets("f() { git reset --hard; }; trap 'f' EXIT", root).map((target: { label: string }) => target.label);
    expect(labels).toContain('git reset --hard');
  });

  // Without a definition of echo, echo only prints its words: the read is an argument, and the alias keeps the value it had.
  it('still lets an alias through when echo only prints a read in a trap action', () => {
    const command = "export X=status; trap 'echo read X <<< reset' DEBUG; git --config-env=alias.x=X x --hard";
    expect(runGuard(command, { OMC_GIT_GUARDRAILS: '1' }, root).status).toBe(0);
  });
});

describe('git guardrails: a command whose program is a variable the text assigns', () => {
  // The program is read as git when the variable holds git, in the line itself or in a DEBUG trap action that assigns it before the command runs.
  it.each([
    'c=git; $c reset --hard',
    "trap 'c=git' DEBUG; $c reset --hard",
    'c=git; env $c reset --hard',
  ])('refuses a hard reset through the variable in %s', (command) => {
    const labels = destructiveCommandTargets(command, root).map((target: { label: string }) => target.label);
    expect(labels).toContain('git reset --hard');
  });

  it('does not read a variable that holds another program as git', () => {
    const labels = destructiveCommandTargets('c=ls; $c reset --hard', root).map((target: { label: string }) => target.label);
    expect(labels).not.toContain('git reset --hard');
  });
});

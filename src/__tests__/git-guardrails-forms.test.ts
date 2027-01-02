import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { renderTeamApiJsonStdin, renderTeamApiText } from '../../scripts/lib/team-api-text-command.mjs';
// @ts-expect-error the script module has no type declarations
import { checkoutChanges } from '../../scripts/git-guardrails.mjs';

const REPO_ROOT = resolve(__dirname, '..', '..');
const GUARD = resolve(REPO_ROOT, 'scripts', 'git-guardrails.mjs');

let root: string;
let repo: string;
let home: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'git-guardrails-forms-'));
  repo = join(root, 'repo');
  home = join(root, 'home');
  mkdirSync(repo);
  mkdirSync(home);
  spawnSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'pipe' });
  spawnSync('git', ['-C', repo, '-c', 'user.email=test@example.invalid', '-c', 'user.name=test', 'commit', '-q', '--allow-empty', '-m', 'init'], { stdio: 'pipe' });
  spawnSync('git', ['-C', repo, 'branch', 'renamed'], { stdio: 'pipe' });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// The PreToolUse guard as Claude Code starts it for a Bash call: the payload on stdin, the exit status 2 means refused.
// Blocking needs the explicit switch OMC_GIT_GUARDRAILS=1, as it does in the other guard tests.
function runGuard(command: string): { status: number | null; stderr: string } {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, OMC_GIT_GUARDRAILS: '1' };
  delete env.OMC_TEAM_WORKER;
  delete env.OMC_TEAM_PR_FLOW;
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: repo });
  const result = spawnSync(process.execPath, [GUARD], {
    input: payload,
    cwd: repo,
    env: env as NodeJS.ProcessEnv,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
  });
  return { status: result.status, stderr: String(result.stderr) };
}

describe('git guardrails: destructive forms missing from the block list', () => {
  const refused: Array<[string, string]> = [
    ['checkout -f', 'git checkout -f main'],
    ['switch -f', 'git switch -f main'],
    ['switch --discard-changes', 'git switch --discard-changes main'],
    ['checkout --pathspec-from-file', 'git checkout --pathspec-from-file=paths.txt'],
    ['clean -fd', 'git clean -fd'],
    ['trap push that hides a reset', "trap 'git push' EXIT; git reset --hard>/dev/null"],
    ['stash drop', 'git stash drop'],
    ['stash clear', 'git stash clear'],
    ['worktree remove --force', 'git worktree remove --force ../wt'],
    ['branch -f', 'git branch -f main HEAD~1'],
    ['branch -M', 'git branch -M renamed'],
    ['a here-string branch -f after a branch -f that is not refused', "git branch -f fresh; bash <<< 'git branch -f main HEAD~3'"],
    ['group of echo before a pipe', "(echo 'git reset --hard'; echo ok) | sh"],
    ['brace group of echo before a pipe', "{ echo 'git reset --hard'; echo ok; } | sh"],
    ['echo -e with a hex escape before a pipe to bash', "echo -e 'git\\x20reset\\x20--hard' | bash"],
    ['echo with an octal escape before a pipe to sh', "echo '\\147it reset --hard' | sh"],
    ['echo with a four-digit octal escape before a pipe to sh', "echo '\\0147it reset --hard' | sh"],
    ['printf %b with a hex escape before a pipe to bash', "printf '%b' 'git\\x20reset\\x20--hard' | bash"],
    ['printf format with a hex escape before a pipe to bash', "printf '\\x67it reset --hard' | bash"],
    ['if with an echo before a pipe to bash', "if true; then echo 'git reset --hard'; fi | bash"],
    ['for loop with an echo before a pipe to bash', "for i in 1; do echo 'git reset --hard'; done | bash"],
    ['while loop with a printf before a pipe to sh', "while read -r x; do printf '%s\\n' 'git reset --hard'; done | sh"],
    ['branch -f with a partial substitution', 'git branch -f "backup-$(date +%F)" HEAD~1'],
    ['branch -f after the value of --format', "git branch -f --format '%(refname)' renamed"],
    ['branch -m -f', 'git branch -m -f old main'],
    ['branch -c -f', 'git branch -c -f old main'],
    ['branch -mf', 'git branch -mf old main'],
    ['branch --force -m', 'git branch --force -m old main'],
    ['printf -- without the option end', "printf -- 'git reset --hard' | bash"],
    ['printf with a width and a string conversion', "printf '%-5s\\n' 'git reset --hard' | bash"],
  ];

  // -u takes the rest of its cluster as the upstream: the letters of origin/feature are not git branch -f flags.
  it('lets git branch -uorigin/feature through', () => {
    expect(runGuard('git branch -uorigin/feature').status).toBe(0);
  });

  // A listing overwrites no branch, -f or not; -u sets the upstream of the branch after its value and overwrites none.
  it.each([
    'git branch --force --list',
    'git branch -f --contains main',
    'git branch -f --show-current',
    'git branch -f -l',
    'git branch -f -u main renamed',
    'for f in a; do echo x; done | cat',
  ])('lets %s through', (command) => {
    expect(runGuard(command).status).toBe(0);
  });

  it.each(refused)('[D01101, D01099, D01111] refuses %s (exit 2)', (_label, command) => {
    const r = runGuard(command);
    expect(r.status, `${command}: ${r.stderr}`).toBe(2);
  });

  // The format is repeated over 25 000 arguments: the expansion is refused once it passes 64 KiB, so it never grows to the full size.
  it('refuses a 100 kB printf that repeats its format before a pipe to bash, within 2 seconds', () => {
    const command = `printf '${'x'.repeat(50_000)}%s' ${'a '.repeat(25_000)}| bash`;
    const started = Date.now();
    const r = runGuard(command);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r.status, r.stderr).toBe(2);
  });
});

describe('git guardrails: branch changes of a checkout another session may share', () => {
  // The changes the shared checkout guard reads: a branch that is created, or moved to, and a worktree that is removed.
  const changesOf = (command: string) => checkoutChanges(command, repo).map((change: { kind: string; ref: string | null }) => [change.kind, change.ref]);

  it.each<[string, string | null]>([
    ['git checkout -qb nowa origin/main', null],
    ['git checkout -bnowa', null],
    ['git switch -cnowa', null],
    ['git switch -qC nowa', null],
    ['git switch --create=nowa', null],
    ['git stash branch nowa', null],
    ['git rebase origin/main feature', 'feature'],
    ['git rebase --onto main origin/x feature', 'feature'],
    ['git symbolic-ref HEAD refs/heads/dev', 'dev'],
  ])('reads %s as a switch to %s', (command, ref) => {
    expect(changesOf(command)).toEqual([['switch', ref]]);
  });

  // Commands that move no branch, or move one by a name the guard already read, keep their reading.
  it.each<[string, Array<[string, string | null]>]>([
    ['git checkout -q main', [['switch', 'main']]],
    ['git switch main', [['switch', 'main']]],
    ['git rebase --onto main feature', []],
    ['git rebase --continue', []],
    ['git symbolic-ref HEAD', []],
    ['git symbolic-ref refs/heads/dev HEAD', []],
  ])('keeps the reading of %s', (command, changes) => {
    expect(changesOf(command)).toEqual(changes);
  });

  // git rebase --empty and --whitespace take their value as the next word, so that word is no operand of the rebase.
  it.each<[string, Array<[string, string | null]>]>([
    ['git rebase --empty drop origin/main feature', [['switch', 'feature']]],
    ['git rebase --empty drop main', []],
    ['git rebase --whitespace fix origin/main feature', [['switch', 'feature']]],
    ['git rebase --whitespace fix main', []],
  ])('reads the operands of %s past the value option', (command, changes) => {
    expect(changesOf(command)).toEqual(changes);
  });

  it('names the work tree that git worktree remove names by the end of its path', () => {
    const linked = join(root, 'linked-feature');
    spawnSync('git', ['-C', repo, 'worktree', 'add', '-q', linked, 'renamed'], { stdio: 'pipe' });
    const paths = checkoutChanges('git worktree remove linked-feature', repo).map((change: { path: string }) => change.path);
    expect(paths).toEqual([realpathSync.native(linked)]);
  });
});

describe('git guardrails: value options before the hook-bypass flag of a rebase', () => {
  it.each(['--empty drop', '--whitespace fix'])('blocks a rebase whose --no-verify follows the value of %s', (option) => {
    const r = runGuard(`git rebase ${option} --no-verify main`);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain('blocked "git rebase --no-verify"');
  });

  // git refuses --no-verify as the value of --empty ("unrecognized empty type"), so the word is no bypass flag.
  it('does not read --no-verify as the value of --empty as a bypass flag', () => {
    const r = runGuard('git rebase --empty --no-verify main');
    expect(r.stderr).not.toContain('blocked "git rebase --no-verify"');
  });

  // git refuses --no-verify as the value of --whitespace ("Invalid whitespace option"), so the word is no bypass flag.
  it('does not read --no-verify as the value of --whitespace as a bypass flag', () => {
    const r = runGuard('git rebase --whitespace --no-verify main');
    expect(r.stderr).not.toContain('blocked "git rebase --no-verify"');
  });
});

describe('git guardrails: report text of a rendered team API command', () => {
  const report = "The bug needs this:\ngit reset --hard\nthen it's gone";
  const forms = ['omc', 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs'].flatMap((prefix): Array<[string, string]> => [
    [`${prefix}, text form`, renderTeamApiText({ prefix, operation: 'send-message', input: { team_name: 't' }, field: 'body', text: report })],
    [`${prefix}, text form with --json`, renderTeamApiText({ prefix, operation: 'send-message', input: { team_name: 't' }, field: 'body', text: report, jsonOutput: true })],
    [`${prefix}, JSON form`, renderTeamApiJsonStdin({ prefix, operation: 'send-message', json: { team_name: 't', body: 'run `git reset --hard` or $(git clean -fd)' } })],
  ]);

  it.each(forms)('lets the report through: %s', (_name, command) => {
    expect(runGuard(command)).toEqual({ status: 0, stderr: '' });
  });

  it.each(forms)('still refuses a command after the report: %s', (_name, command) => {
    expect(runGuard(`${command}\ngit reset --hard`).status).toBe(2);
  });

  it.each([
    ['an unquoted marker, whose text the shell expands', (command: string) => command.replace("<<'OMC_TEXT'", '<<OMC_TEXT').replace('git reset --hard', '$(git reset --hard)')],
    ['a pipe into a shell', (command: string) => command.replace("<<'OMC_TEXT'", "<<'OMC_TEXT' | sh")],
    ['a marker line inside the text', (command: string) => command.replace('git reset --hard', 'OMC_TEXT\ngit reset --hard')],
  ])('still refuses %s', (_name, change) => {
    expect(runGuard(change(forms[0]![1])).status).toBe(2);
  });
});

describe('git guardrails: shell options before the script', () => {
  // -rcfile takes the next word only in bash and sh, and only before the first short option; elsewhere its letters are a cluster whose c takes the
  // next word as the script.
  it.each([
    ['zsh -rcfile, which is no option of zsh', "zsh -rcfile 'git push --force'"],
    ['bash -rcfile after a short option', "bash -x -rcfile 'git push --force'"],
    ['bash -rcfile before a -c', "bash -rcfile rc.sh -c 'git push --force'"],
    ['a script file given by a variable, then -c', "bash $X -c 'git push --force'"],
    ['a word that ends inside a substitution, then -c', "bash \"$(echo /x)\" -c 'git push --force'"],
  ])('refuses %s (exit 2)', (_label, command) => {
    expect(runGuard(command).status, command).toBe(2);
  });

  // A script named by a path with a variable in it is a file: its arguments are not a -c text, so the command passes.
  it.each([
    'bash "$DIR/run.sh" "$ARG"',
    `bash "$DIR/notify.sh" "It's done"`,
  ])('lets a script with a variable in its path and arguments through: %s', (command) => {
    expect(runGuard(command).status).toBe(0);
  });

  // A word that the shell expands and that ends in a literal path ("$DIR/x.sh", "${DIR}/x.sh", "$(dirname "$0")/x.sh") is a file: the -c and -s
  // after it are its arguments, and a pipe into it does not feed a script to the shell.
  it.each([
    "bash \"$DIR/x.sh\" -c 'git push --force'",
    "printf 'git reset --hard\\n' | bash \"$DIR/x.sh\" -s",
    "bash \"${DIR}/x.sh\" -c 'git push --force'",
    "bash \"$(dirname \"$0\")/x.sh\" -c 'git push --force'",
  ])('lets a script file named by an expanded path through, arguments included: %s', (command) => {
    expect(runGuard(command).status, command).toBe(0);
  });
});

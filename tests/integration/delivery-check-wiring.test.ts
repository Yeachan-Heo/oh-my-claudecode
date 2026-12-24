// The wiring of the delivery check: the hooks.json entries reach the hook for the spellings of git and gh that the guard reads, the check runs in the
// directory the push or merge targets, and the hook has no onFailure of its own (with the switch off a failing hook must not block).
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { commandLabels, deliveryTargets, MERGE_LABEL } from '../../scripts/git-guardrails.mjs';
import { checkTimeoutMs, deliveryCheckTimeoutMs, GIT_TIMEOUT_MS, MAX_TIMEOUT_S, runDeliveryCheck } from '../../scripts/lib/delivery-check.mjs';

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

// The message is part of the commit, so two repositories made with different messages have different HEAD commits.
function makeRepo(message = 'init'): string {
  const repo = tempDir('omc-wiring-repo-');
  const env = { ...process.env, ...GIT_ENV };
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  writeFileSync(join(repo, 'README.md'), 'x\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repo, env });
  execFileSync('git', ['commit', '-qm', message], { cwd: repo, env });
  return repo;
}

const headOf = (repo: string): string => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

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

// The `if` rule of a delivery entry: `Bash(<pattern>)` or `PowerShell(<pattern>)`, where each `*` matches any text and the rest is literal.
// This is how this file reads the rule, not Claude Code's own matcher, which is not in this repository; the rule strings themselves are pinned below.
function matchesIf(rule: string, command: string): boolean {
  const match = /^(?:Bash|PowerShell)\((.*)\)$/.exec(rule);
  if (!match) return false;
  const source = (match[1] as string).split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`).test(command);
}

type HookEntry = { if?: string; onFailure?: string; timeout?: number; args: string[] };
const HOOKS = JSON.parse(readFileSync(join(root, 'hooks', 'hooks.json'), 'utf8')) as {
  hooks: Record<string, Array<{ matcher?: string; hooks: HookEntry[] }>>;
};
// The delivery entries of PreToolUse whose matcher names the tool.
const deliveryEntries = (tool: string): HookEntry[] =>
  (HOOKS.hooks.PreToolUse ?? [])
    .filter((entry) => entry.matcher?.split('|').includes(tool))
    .flatMap((entry) => entry.hooks)
    .filter((hook) => hook.args.some((arg) => arg.endsWith('delivery-check-hook.mjs')));
const DELIVERY_ENTRIES = [...deliveryEntries('Bash'), ...deliveryEntries('PowerShell')];

// Whether the PowerShell entries start the check for a command: the PowerShell entry has no `if` rule, so every call starts it.
const startsForPowerShell = (command: string): boolean =>
  deliveryEntries('PowerShell').some((hook) => hook.if === undefined || matchesIf(hook.if, command));

describe('hooks.json delivery entries', () => {
  it.each([
    'git -C ../wt push origin HEAD',
    'git --no-pager push origin main',
    'git -c user.name=x push origin main',
    'gh -R owner/repo pr merge 7 --squash',
    'git push origin main',
    'gh pr merge 7 --squash',
    'env GIT_TRACE=1 git push origin main',
    "bash -c 'git push origin main'",
    'sudo gh pr merge 7',
    'command git push origin main',
    '/usr/bin/git push origin main',
    'echo ok && xargs git push',
    'cd ../other && git push origin main',
    'npm test && git push origin main',
    'sudo git push origin main',
    'GH_TOKEN=x gh pr merge 7 --squash',
    'cd ../other && gh pr merge 7 --squash',
    "Set-Location '../other'; git push origin main",
    '& git push origin main',
  ])('start the hook for %s', (command) => {
    expect(DELIVERY_ENTRIES.some((hook) => hook.if !== undefined && matchesIf(hook.if, command))).toBe(true);
  });

  it('pins the two Bash `if` rules, and one PowerShell entry with no `if` rule', () => {
    for (const tool of ['Bash', 'Monitor']) {
      expect(deliveryEntries(tool).map((hook) => hook.if).sort(), tool).toEqual(['Bash(*gh *)', 'Bash(*git *)']);
    }
    expect(deliveryEntries('PowerShell').map((hook) => hook.if)).toEqual([undefined]);
  });

  it.each([
    'git.exe push origin main',
    'gh.exe pr merge 7',
    '& "git" push origin main',
    "& 'C:\\Program Files\\Git\\cmd\\git.exe' push origin main",
    'Write-Host "$(git push origin main)"',
  ])('starts the PowerShell check for %s', (command) => {
    expect(startsForPowerShell(command)).toBe(true);
  });

  it('gives each entry a timeout that covers the whole check budget of one hook call', () => {
    const budget = MAX_TIMEOUT_S + (6 * GIT_TIMEOUT_MS) / 1000;
    expect(DELIVERY_ENTRIES.length).toBeGreaterThan(0);
    for (const hook of DELIVERY_ENTRIES) expect(hook.timeout).toBeGreaterThanOrEqual(budget);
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
    'gh pr -R owner/repo merge 7',
    'gh pr --repo owner/repo merge 7',
    'gh pr --repo=owner/repo merge 7 --squash',
    'gh -R owner/repo pr -R owner/repo merge 7',
  ])('labels %s as a merge', (command) => {
    expect(commandLabels(command)).toContain(MERGE_LABEL);
  });
});

describe('deliveryTargets', () => {
  it.each(['gh pr -R owner/repo merge 7', 'gh pr --repo owner/repo merge 7', 'gh pr --repo=owner/repo merge 7 --squash'])(
    'finds the merge of %s, with gh options between pr and merge',
    (command) => {
      expect(deliveryTargets(command, '/here')).toEqual([{ stage: 'merge', dir: '/here', targetUncertain: false }]);
    },
  );

  it.each(['gh pr -R owner/repo view 7', 'gh pr --repo=owner/repo checkout 7', 'gh pr list --search merge'])(
    'finds no merge in %s',
    (command) => {
      expect(deliveryTargets(command, '/here')).toEqual([]);
      expect(commandLabels(command)).not.toContain(MERGE_LABEL);
    },
  );

  it.each([
    'git --work-tree=/other/repo push origin main',
    'git --work-tree /other/repo push origin main',
    'git -c core.worktree=/other/repo push origin main',
  ])(
    'keeps the directory of the shell for %s: --work-tree or core.worktree does not change the repository that is pushed',
    (command) => {
      expect(deliveryTargets(command, '/here')).toEqual([{ stage: 'push', dir: '/here', targetUncertain: false }]);
    },
  );

  it('reads -C and ignores --work-tree when both are given', () => {
    expect(deliveryTargets('git -C /a --work-tree=/b push origin main', '/here')).toEqual([
      { stage: 'push', dir: resolve('/a'), targetUncertain: false },
    ]);
  });

  it('reads the directory of git -C', () => {
    expect(deliveryTargets('git -C /other/repo push origin main', '/here')).toEqual([
      { stage: 'push', dir: resolve('/other/repo'), targetUncertain: false },
    ]);
  });

  it('follows a cd before the push', () => {
    expect(deliveryTargets('cd /other/repo && git push origin main', '/here')).toEqual([
      { stage: 'push', dir: resolve('/other/repo'), targetUncertain: false },
    ]);
  });

  it.each([
    'GIT_DIR=../B/.git gh pr merge 7 --squash',
    'env GIT_WORK_TREE=../B gh pr merge 7',
    'env GIT_DIR=../B/.git gh -R owner/repo pr merge 7',
  ])('marks the merge of %s as uncertain: gh reads the repository the variable names', (command) => {
    expect(deliveryTargets(command, '/here')).toEqual([{ stage: 'merge', dir: '/here', targetUncertain: true }]);
  });

  it('marks a push nested in a shell text as uncertain', () => {
    expect(deliveryTargets("bash -c 'git push origin main'", '/here')[0]?.targetUncertain).toBe(true);
  });

  it.each([
    'git --git-dir=../B/.git push origin main',
    'git --git-dir ../B/.git push origin main',
    'GIT_DIR=../B/.git git push origin main',
    'env GIT_WORK_TREE=../B git push origin main',
    'export GIT_DIR=../B/.git; git push origin main',
  ])('marks the push of %s as uncertain: the directory it judges is not the one it pushes', (command) => {
    expect(deliveryTargets(command, '/here').every((target) => target.targetUncertain)).toBe(true);
    expect(deliveryTargets(command, '/here').length).toBeGreaterThan(0);
  });

  it('reads the directory of a push whose refspec holds a substitution', () => {
    expect(deliveryTargets('git push origin "$(git branch --show-current)"', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: false },
    ]);
    expect(deliveryTargets('git push origin `git branch --show-current`', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: false },
    ]);
  });

  it('reads the directory of a merge whose body or environment holds a substitution', () => {
    expect(deliveryTargets('gh pr merge 7 --squash --body "$(cat <<\'EOF\'\nthe body\nEOF\n)"', '/here')).toEqual([
      { stage: 'merge', dir: '/here', targetUncertain: false },
    ]);
    expect(deliveryTargets('GH_TOKEN=$(gh auth token) gh pr merge 7', '/here')).toEqual([
      { stage: 'merge', dir: '/here', targetUncertain: false },
    ]);
    expect(deliveryTargets('GH_TOKEN=`gh auth token` gh pr merge 7', '/here')).toEqual([
      { stage: 'merge', dir: '/here', targetUncertain: false },
    ]);
  });

  it('keeps a cd inside a substitution from moving the directory of the push after it', () => {
    expect(deliveryTargets('git push origin "$(cd sub && git status)"', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: false },
    ]);
  });

  it('still refuses a push that a substitution holds, as an uncertain target', () => {
    expect(deliveryTargets('git push origin "$(git push x)"', '/here').some((target) => target.targetUncertain)).toBe(true);
  });

  it.each([
    ['a brace group in a pipeline', '{ echo start; cd sub; make; } | tee log; git push origin main'],
    ['a case branch', 'case $E in prod) cd ../inne;; esac; git push origin main'],
    ['an if branch', 'if true; then cd sub; fi; git push origin main'],
    ['a loop', 'for d in a; do cd sub; done; git push origin main'],
    ['a nested if', 'if a; then if b; then cd x; fi; cd y; fi; git push origin main'],
    ['a cd after a pipe that ends its line', 'echo x |\n cd sub\n git push origin main'],
  ])('marks the push after %s as uncertain', (_name, command) => {
    expect(deliveryTargets(command, '/here')).toEqual([{ stage: 'push', dir: '/here', targetUncertain: true }]);
  });

  it('does not read the body of a cat that is a git commit or gh argument as a command', () => {
    expect(deliveryTargets('git commit -m "$(cat <<\'EOF\'\ngit push origin main\nEOF\n)"', '/here')).toEqual([]);
    expect(deliveryTargets('gh pr create -b "$(cat <<EOF\ngit push origin main\nEOF\n)"', '/here')).toEqual([]);
    expect(deliveryTargets('git commit -m "$(cat <<-\'EOF\'\n\tgit push origin main\n\tEOF\n)" && git push origin main', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: false },
    ]);
  });

  it('keeps the body of a cat that writes a file as a command, so its push is uncertain', () => {
    expect(deliveryTargets("cat <<'EOF' > notes.md\ngit push origin main\nEOF", '/here').some((target) => target.targetUncertain)).toBe(true);
    expect(deliveryTargets("cat <<'EOF' > notes.md\ngit push origin main\nEOF\ngit push origin main", '/here').some((target) => target.targetUncertain)).toBe(true);
  });

  it('matches a word with a substitution by the rest of the word, as the splitter reads it', () => {
    expect(deliveryTargets('git "$(echo fetch)" origin main; cd /other && git push origin main', '/here')).toEqual([
      { stage: 'push', dir: '/other', targetUncertain: false },
    ]);
    expect(deliveryTargets('A=$(date) push origin main; cd /other && git push origin main', '/here')).toEqual([
      { stage: 'push', dir: '/other', targetUncertain: false },
    ]);
    expect(deliveryTargets('echo "$(git push origin main)"; cd /other; git "$(echo x)" origin main', '/here').some((target) => target.targetUncertain)).toBe(true);
    expect(deliveryTargets('gh pr "$(echo view)" 7; cd /other && gh pr merge 7', '/here')).toEqual([
      { stage: 'merge', dir: '/other', targetUncertain: false },
    ]);
    expect(deliveryTargets('git push origin "$(git rev-parse HEAD)"; cd /other && git push origin main', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: false },
      { stage: 'push', dir: '/other', targetUncertain: false },
    ]);
  });

  it('does not close a compound command at a case pattern named like a closer', () => {
    expect(deliveryTargets('case $s in a) :;; done) cd /other;; esac; git push origin main', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: true },
    ]);
    expect(deliveryTargets('case $s in a) :;; fi|x) cd /other;; esac; git push origin main', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: true },
    ]);
  });

  it.each([
    ['an esac after |', 'case $s in x|esac) cd /other;; esac; git push origin main'],
    ['an esac after (', 'case $s in (esac) cd /other;; esac; git push origin main'],
  ])('does not close the case at %s, so the push after the cd is uncertain', (_name, command) => {
    expect(deliveryTargets(command, '/here')).toEqual([{ stage: 'push', dir: '/here', targetUncertain: true }]);
  });

  it.each([
    ['a loop in a subshell', '(for f in *.js; do node --check "$f"; done) && cd /repo && git push origin main'],
    ['an if in a subshell', '(if [ -f x ]; then echo y; fi) && cd /repo && git push origin main'],
    ['a brace group in a subshell', '(cd /a && { make; }) && cd /repo && git push origin main'],
    ['a case in a subshell', '(case x in a) :;; esac) && cd /repo && git push origin main'],
    ['a loop with a redirection in a subshell', '(for f in a; do echo $f; done > log) ; cd /repo && git push origin main'],
    ['a subshell in a loop in a subshell', '(for f in a; do (if b; then :; fi); done) && cd /repo && git push origin main'],
  ])('reads the directory after a cd that follows %s', (_name, command) => {
    expect(deliveryTargets(command, '/here')).toEqual([{ stage: 'push', dir: resolve('/repo'), targetUncertain: false }]);
  });

  it.each([
    ['a default with a substitution, quoted', 'git push origin "${BRANCH:-$(git branch --show-current)}"'],
    ['a default with a substitution, unquoted', 'git push origin ${BRANCH:-$(git branch --show-current)}'],
    ['an assigned default with a substitution', 'git push "${REMOTE:-origin}" "${BRANCH:=$(git rev-parse --abbrev-ref HEAD)}"'],
    ['a default nested in a default with a substitution', 'git push origin "${X:-${Y:-$(echo a)}}"'],
  ])('matches a push with %s as the splitter reads it', (_name, command) => {
    expect(deliveryTargets(command, '/here')).toEqual([{ stage: 'push', dir: '/here', targetUncertain: false }]);
  });

  it('keeps the directory of each push that follows a default with a substitution', () => {
    expect(deliveryTargets('git push origin "${X:-$(echo a)}"; cd /other && git push origin "${X:-$(echo b)}"', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: false },
      { stage: 'push', dir: '/other', targetUncertain: false },
    ]);
  });

  it.each([
    ['git $(echo) push origin main', 'push'],
    ['git "$(echo push)" origin main', 'push'],
    ['cd /other && git $(echo) push origin main', 'push'],
    ['git -C /other $(echo) push origin main', 'push'],
    ['$(echo) git push origin main', 'push'],
    ['$(echo git) push origin main', 'push'],
    ['gh pr $(echo) merge 7', 'merge'],
  ])('refuses %s, which hides a %s the splitter does not read, as an unread target', (command, stage) => {
    expect(deliveryTargets(command, '/here')).toEqual([{ stage, dir: '/here', targetUncertain: true, unread: true }]);
  });

  it('still passes a git command whose subcommand is a substitution and that names no push or merge', () => {
    expect(deliveryTargets('git $(echo) status', '/here')).toEqual([]);
    expect(deliveryTargets('git "$(echo fetch)" origin main', '/here')).toEqual([]);
  });

  // The stages of the unread targets a command leaves, sorted and without repeats.
  const unreadStages = (command: string): string[] =>
    Array.from(new Set(deliveryTargets(command, '/here').filter((target) => target.unread === true).map((target) => target.stage))).sort();

  // One row per form of a call's program and subcommand, and of the words around them: [name, command, the stages of the unread targets it leaves].
  // An empty list is a command the guard reads and holds nothing for, or an ordinary command with a variable that is not held.
  // Thirty variables, each made of the next one twice, and the last one git: each variable is read once, so the read finishes at once.
  const doubledChain = [
    ...Array.from({ length: 29 }, (_, i) => `v${i + 1}="$v${i + 2} $v${i + 2}"`),
    'v30=git',
    'sub=push',
    '$v1 $sub origin main',
  ].join('; ');
  const UNREAD_FORMS: Array<[string, string, string[]]> = [
    ['a literal git push is read, not held', 'git push origin main', []],
    ['a literal git with a variable subcommand', 'sub=push; git $sub origin main', ['push']],
    ['a literal git with a quoted variable subcommand', 'sub=push; git "$sub" origin main', ['push']],
    ['a literal git with a variable subcommand after -C', 'git -C dir $sub origin main', ['push']],
    ['a literal git push after -C', 'git -C dir push origin main', []],
    ['a literal git with a substitution of echo as subcommand', 'git $(echo push) origin main', ['push']],
    ['a literal git with a substitution of two commands as subcommand', 'git $(printf p; echo ush) origin main', ['push']],
    ['a literal gh pr merge is read, not held', 'gh pr merge 7', []],
    ['a literal gh pr with a variable action', 'gh pr "$a" 7', ['merge']],
    ['a literal gh with a variable group', 'gh $x merge 7', ['merge']],
    ['a variable program with a literal push', '"$g" push origin main', ['push']],
    ['a variable program with a global option and a literal push', '"$g" --no-pager push origin main', ['push']],
    ['a variable program with -C and a literal push', '$g -C dir push origin main', ['push']],
    ['a variable program with -c and a literal merge', '$g -c k=v merge x', ['merge']],
    ['a path ending in git with a variable subcommand', '"$P/git" $sub origin main', ['push']],
    ['a path ending in git with -C of a variable directory and a literal push', '"$DIR/git" -C "$d" push origin main', ['push']],
    ['a path ending in git with a substitution of echo as subcommand', '"$P/git" $(echo push) origin main', ['push']],
    ['a variable program with a literal pr merge', '$P pr merge', ['merge']],
    ['a variable program with a substitution of echo as action', '$P pr $(echo merge)', ['merge']],
    ['a path ending in gh with a substitution of echo as action', '"$P/gh" pr $(echo merge) 7', ['merge']],
    ['a variable program and subcommand, neither assigned in the text', '$c $sub origin main', []],
    ['a variable program and subcommand, both assigned in the text', 'c=git; sub=push; $c $sub origin main', ['push']],
    ['a quoted variable program and subcommand, both assigned', 'c=git; sub=push; "$c" "$sub" origin main', ['push']],
    ['a variable subcommand after -C, program assigned git', 'c=git; sub=push; $c -C dir $sub origin main', ['push']],
    ['a program assigned git, subcommand not assigned in the text', 'c=git; $c $sub origin main', ['push']],
    ['a program assigned gh, group and action variables', 'p=gh; g=pr; a=merge; $p $g $a 7', ['merge']],
    ['a program assigned gh, literal pr and action variable', 'p=gh; a=merge; $p pr $a 7', ['merge']],
    ['a program assigned a plain name that is neither git nor gh', 'cmd=ls; args=-la; $cmd $args', []],
    ['an editor held in a variable, with a file named push.txt', '$EDITOR push.txt', []],
    ['an interpreter held in a variable, with a script and merge', '"$PY" script.py merge', []],
    ['an interpreter held in a variable, with -m and push', '"$PY" -m pytest push', []],
    ['git with a variable file argument', 'git add "$f"', []],
    ['git with a variable commit message', 'git commit -m "$m"', []],
    ['git with a variable log range', 'git log $range', []],
    ['git with a variable directory and status', 'git -C "$d" status', []],
    ['git with two variable diff arguments', 'git diff $a $b', []],
    ['a variable git program with grep for push', '"$P/git" log --grep push', []],
    ['a variable program after env', 'env $c push origin main', ['push']],
    ['a variable program after sudo', 'sudo $c push origin main', ['push']],
    ['a variable program after xargs', 'xargs $c push', ['push']],
    ['a variable program and subcommand after env, both assigned', 'c=git; sub=push; env $c $sub origin main', ['push']],
    ['a variable program in find -exec', 'find . -exec $c push \\;', ['push']],
    ['a variable program and subcommand in find -exec, both assigned', 'c=git; sub=push; find . -exec $c $sub \\;', ['push']],
    ['a variable find operand with a push argument', 'find "$DIR" -name push', []],
    ['a variable program behind strace, its first operand', 'strace $c push origin main', ['push']],
    ['a variable program behind strace, its subcommand a variable, both assigned', 'c=git; sub=push; strace $c $sub origin main', ['push']],
    ['a program assigned a path ending in python, with a variable argument', 'PY="$VENV/bin/python"; git status; "$PY" "$SCRIPT"', []],
    ['a program assigned g++, with a variable operand', 'CXX=g++; git status; $CXX "$SRC" -o out', []],
    ['a program assigned make with an option, with a variable target', 'M="make -j4"; git status; $M $target', []],
    ['a program assigned an empty value, with a variable subcommand', 'SUDO=""; git status; $SUDO $PM install', []],
    ['a program assigned the which substitution of git, with a variable subcommand', 'G=$(which git); $G $sub origin main', ['push']],
    ['a program assigned git, subcommand with a default', 'c=git; $c ${sub:-push} origin main', ['push']],
    ['a program assigned git, subcommand with two variables', 'c=git; a=pu; b=sh; $c $a$b origin main', ['push']],
    ['a program assigned git, subcommand a quoted "$@"', 'c=git; $c "$@" origin main', ['push']],
    ['a program assigned gh, action with two variables', 'p=gh; a=me; b=rge; $p pr $a$b 7', ['merge']],
    ['rule 1, an empty value holds no program, with a variable subcommand', 'SUDO=""; sub=push; $SUDO $sub origin main', []],
    ['rule 2, a path to git.exe under Program Files, with a variable subcommand', "G='C:\\Program Files\\Git\\cmd\\git.exe'; sub=push; $G $sub origin main", ['push']],
    ['rule 2, a path to gh.exe under Program Files, with a variable action', "GH='C:\\Program Files\\GitHub CLI\\gh.exe'; a=merge; $GH pr $a 7", ['merge']],
    ['rule 2, a path to /usr/bin/git, with a variable subcommand', 'G=/usr/bin/git; sub=push; $G $sub origin main', ['push']],
    ['rule 2, a path to another program under Program Files, with a variable subcommand', "G='C:\\Program Files\\Tool\\tool.exe'; sub=push; $G $sub origin main", []],
    ['rule 3, sudo before git, with a variable subcommand', 'G="sudo git"; sub=push; $G $sub origin main', ['push']],
    ['rule 3, env with an option before git, with a variable subcommand', 'G="env -u HOME git"; sub=push; $G $sub origin main', ['push']],
    ['rule 3, sudo before a program that is not git, with a variable subcommand', 'G="sudo ls"; sub=push; $G $sub origin main', []],
    ['rule 4, which by path, with a variable subcommand', 'G=$(/usr/bin/which git); sub=push; $G $sub origin main', ['push']],
    ['rule 4, command -v of python3, with a variable subcommand', 'PY=$(command -v python3); sub=push; $PY $sub origin main', []],
    ['rule 4, type -p of gh in backticks, with a variable action', 'GH=`type -p gh`; a=merge; $GH pr $a 7', ['merge']],
    ['rule 4, default of a variable that is git, with a variable subcommand', 'P="${G:-git}"; sub=push; $P $sub origin main', ['push']],
    ['rule 4, default of a variable that is g++, with a variable operand', 'CXX="${CXX:-g++}"; git status; $CXX "$SRC" -o out', []],
    ['rule 5, a literal name other than git or gh, with a variable subcommand', 'CXX=g++; sub=push; $CXX $sub origin main', []],
    ['rule 5, a path ending in python, with a variable subcommand', 'PY="$VENV/bin/python"; sub=push; "$PY" $sub origin main', []],
    ['rule 5, git with a subcommand in its value, which is not read', 'c="git push"; $c origin main', []],
    ['rule 5, git with an option in its value, read as git', 'G="git -C dir"; sub=push; $G $sub origin main', ['push']],
    ['rule 5, git with a path to gh in its value, read as either', 'G="git -C /work/gh"; sub=push; $G $sub origin main', ['merge', 'push']],
    ['rule 5, git with a path to gh in its value, with -c before the subcommand', 'G="git -C /work/gh"; sub=push; $G -c k=v $sub origin main', ['push']],
    ['rule 6, a substitution of echo, with a variable subcommand', 'G=$(echo git); sub=push; $G $sub origin main', ['push']],
    ['rule 6, a substitution of echo, with literal arguments', 'G=$(echo git); $G status', []],
    ['a path to git under a folder with spaces, quoted, after git status', 'G="/c/Program Files/Git/cmd/git.exe"; sub=push; git status; "$G" $sub origin main', ['push']],
    ['a path to gh.exe under Program Files, quoted, after git status', 'GH="C:\\Program Files\\GitHub CLI\\gh.exe"; a=merge; git status; "$GH" pr $a 7', ['merge']],
    ['timeout with a value before git', 'G="timeout 60 git"; sub=push; $G $sub origin main', ['push']],
    ['flock with a lock file before git', 'G="flock /tmp/git.lock git"; sub=push; $G $sub origin main', ['push']],
    ['sudo with a combined option before git', 'G="sudo -Eu bob git"; sub=push; $G $sub origin main', ['push']],
    ['env before git', 'G="env git"; sub=push; $G $sub origin main', ['push']],
    ['which with an option before the name', 'G=$(/usr/bin/which -a git); sub=push; git status; $G $sub origin main', ['push']],
    ['which with a redirection after the name', 'G=$(/usr/bin/which git 2>/dev/null); sub=push; git status; $G $sub origin main', ['push']],
    ['env before which by path', 'G=$(/usr/bin/env which git); sub=push; git status; $G $sub origin main', ['push']],
    ['echo by path', 'G=$(/bin/echo git); sub=push; git status; $G $sub origin main', ['push']],
    ['a default that is another variable of the text, read as git', 'G=git; P="${G:-}"; sub=push; $P $sub origin main', ['push']],
    ['a default with another variable of the text, and a literal other program', 'G=git; P=${G:-ls}; sub=push; $P $sub origin main', ['push']],
    ['make with a path to git as an option, a false hold accepted by the docs', 'M="make -C /srv/git"; git status; $M $target', ['push']],
    ['python with a default of python3, and a variable script', 'PY="${PYTHON:-python3}"; git status; "$PY" "$SCRIPT"', []],
    ['python found by command -v, with a variable path', 'PY=$(command -v python3); git status; "$PY" "$ROOT/tool.py"', []],
    ['a function that runs a variable git, with its arguments in the body', 'GIT=git; run() { "$GIT" "$@"; }; run push origin main', ['push']],
    ['type -p of gh in backticks, with a variable subcommand', 'GH=`type -p gh`; sub=push; $GH $sub origin main', ['merge']],
    ['a python path whose directory holds a variable that is git, read by its last part only', 'ROOT=$(git rev-parse --show-toplevel); PY="$ROOT/.venv/bin/python"; "$PY" "$ROOT/scripts/check.py"', []],
    ['a python path whose directory holds a variable of a git substitution, with a variable subcommand', 'VENV=$(git rev-parse --show-toplevel)/.venv; PY="$VENV/bin/python"; sub=push; "$PY" $sub origin main', []],
    ['a path ending in a variable that holds git, with a variable subcommand', 'p=git; G=/usr/bin/$p; sub=push; $G $sub origin main', ['push']],
    ['a quoted path whose last part is a variable that holds git, after a directory variable', 'p=git; D=/usr/bin; G="$D/$p"; sub=push; $G $sub origin main', ['push']],
    ['a doubled chain of thirty variables ending in git, with a variable subcommand', doubledChain, ['push']],
    ['rule 4, default with a dash of a variable that is git, with a variable subcommand', 'P="${GIT-git}"; sub=push; $P $sub origin main', ['push']],
    ['rule 4, alternative with a plus of a variable that is git, with a variable subcommand', 'P="${GIT+git}"; sub=push; $P $sub origin main', ['push']],
    ['a braced directory variable before a separator holds no program, though it holds git', 'ROOT=$(git rev-parse --show-toplevel); PY="${ROOT}/.venv/bin/python"; "$PY" "${ROOT}/scripts/check.py"', []],
    ['a braced directory variable with a default before a separator holds no program', 'ROOT=$(git rev-parse --show-toplevel); PY="${ROOT:-.}/.venv/bin/python"; "$PY" scripts/check.py', []],
    ['a command substitution naming git before a separator holds no program', 'PY=$(git rev-parse --show-toplevel)/.venv/bin/python; "$PY" scripts/check.py', []],
    ['a git found by command -v with no separator after it, with a variable subcommand', 'G=$(command -v git); sub=push; $G $sub origin main', ['push']],
    ['a path ending in a braced variable that is git, with a variable subcommand', 'p=git; G=/usr/bin/${p}; sub=push; $G $sub origin main', ['push']],
    ['a braced variable with a colon question mark operator that is git, with a variable subcommand', 'p=git; G="${p:?brak}"; sub=push; $G $sub origin main', ['push']],
    ['a braced variable with a percent operator that is git, with a variable subcommand', 'p=git; G="${p%/}"; sub=push; $G $sub origin main', ['push']],
  ];

  it.each(UNREAD_FORMS)('%s: %s', (_name, command, stages) => {
    expect(unreadStages(command)).toEqual(stages);
  });

  it.each([
    ['a -C in a substitution of the git subcommand', "git $(echo '-C /other ')push origin main", 'push'],
    ['a -C in a substitution of the command word', "$(echo 'env -C /other ')git push origin main", 'push'],
    ['a -C in a backtick substitution of the git subcommand', "git `echo '-C /other '`push origin main", 'push'],
    ['a --git-dir in a substitution of the git subcommand', "git $(printf -- '--git-dir=/other/.git ')push origin main", 'push'],
    ['a -R in a substitution of the gh pr action', "gh pr $(echo '-R o/r ')merge 7", 'merge'],
  ])('adds an unread target for the %s, which the first reading finds in the working directory', (_name, command, stage) => {
    expect(deliveryTargets(command, '/here').filter((target) => target.unread)).toEqual([
      { stage, dir: '/here', targetUncertain: true, unread: true },
    ]);
  });

  it('gives one unread target per stage, however many pushes or merges a substitution hides', () => {
    expect(deliveryTargets('git $(echo) push origin main; git $(echo) push origin main', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: true, unread: true },
    ]);
    expect(deliveryTargets('gh pr $(echo) merge 7; gh pr $(echo) merge 8', '/here')).toEqual([
      { stage: 'merge', dir: '/here', targetUncertain: true, unread: true },
    ]);
  });

  it('reads the directory of a push after a quoted program path that holds a substitution', () => {
    expect(deliveryTargets('"$(git rev-parse --show-toplevel)/scripts/check.sh" && git push origin main', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: false },
    ]);
  });

  it.each([
    ['a substitution followed by a literal path, which bash may run as cd /other/..', '$(echo cd /other)/..; git push origin main'],
    ['a brace in unquoted text, which bash may expand into cd /other', '{cd,/other}"$(true)"; git push origin main'],
    ['a brace in unquoted text after a quoted substitution', '{cd,/other/}"$(true)" && git push origin main'],
    ['"$@" in a quoted command word, which bash splits into cd /other', 'set -- cd /other; "$@$(true)/"; git push origin main'],
    ['"${@}" in a quoted command word, which bash splits into cd /other', 'set -- cd /other; "${@}$(true)/"; git push origin main'],
    ['"${@:1}" in a quoted command word, which bash splits into cd /other', 'set -- cd /other; "${@:1}$(true)/"; git push origin main'],
    ['"${x:-$@}" in a quoted command word, which bash splits into cd /other', 'set -- cd /other; "${x:-$@}$(true)/"; git push origin main'],
    ['"${a[@]}" in a quoted command word, which bash splits into cd /other', 'a=(cd /other); "${a[@]}$(true)/"; git push origin main'],
    ['"$" and "@" split by a backslash-newline in a quoted command word, which bash splits into cd /other', 'set -- cd /other; "$\\\n@$(true)/"; git push origin main'],
    ['an unquoted command word that holds a substitution', '$(which node) scripts/build.mjs && git push origin main'],
    ['an unquoted command word that holds a substitution, in a list', '$(which node) x.mjs && git push origin main'],
    ['a command word that holds a substitution, after a status', 'git status; $(which node) x.mjs; git push'],
  ])('still marks the push after %s as uncertain', (_name, command) => {
    expect(deliveryTargets(command, '/here')).toEqual([{ stage: 'push', dir: '/here', targetUncertain: true }]);
  });

  it.each([
    ['a vitest path whose argument is push.test.ts', '"$(npm prefix)/node_modules/.bin/vitest" run src/push.test.ts'],
    ['a release script with --no-push', '"$(git rev-parse --show-toplevel)/scripts/release.sh" --no-push'],
  ])('finds no push in %s', (_name, command) => {
    expect(deliveryTargets(command, '/here')).toEqual([]);
  });

  it('still refuses a substituted command word before a push argument, as an unread target', () => {
    expect(deliveryTargets('$(which docker) push registry/img:1', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: true, unread: true },
    ]);
  });

  it.each([
    ['a gh run with push as the value of --event', '"$(command -v gh)" run list --event push'],
    ['a git log with push as the value of --grep', 'git "$(echo log)" --grep "push"'],
  ])('refuses %s as an unread target: the guard does not know which options take a value', (_name, command) => {
    expect(deliveryTargets(command, '/here')).toEqual([{ stage: 'push', dir: '/here', targetUncertain: true, unread: true }]);
  });

  it.each([
    ['a global flag before push, after a substituted command word', '$(which git) --no-pager push origin main'],
    ['a quoted substituted command word, a global flag and push', '"$(command -v git)" --no-pager push origin main'],
    ['a short global flag before push', '$(which git) -P push origin main'],
    ['a --git-dir before push', '$(which git) --git-dir=/other/.git push origin main'],
    ['a -C and a flag before push', '$(which git) -C /other --no-pager push'],
    ['a global flag after a substituted git subcommand', 'git $(echo) --no-pager push origin main'],
    ['a flag and a short option after a substituted git subcommand', 'git $(printf -- --no-pager) -p push'],
    ['a global flag after a cd and a substituted command word', 'cd /repo && $(echo git) --no-replace-objects push origin main'],
  ])('refuses the push hidden behind %s as an unread target', (_name, command) => {
    expect(deliveryTargets(command, '/here')).toEqual([{ stage: 'push', dir: '/here', targetUncertain: true, unread: true }]);
  });

  it('refuses a push after a quoted program path built by a substitution, which the hidden reading adds as an unread target', () => {
    expect(deliveryTargets('"$(brew --prefix)/bin/git" push origin main', '/here')).toEqual([
      { stage: 'push', dir: '/here', targetUncertain: false },
      { stage: 'push', dir: '/here', targetUncertain: true, unread: true },
    ]);
  });

  it.each([
    ['a command word that is a substitution', '$(true) cd /other; git push origin main'],
    ['a command word that is a substitution, before &&', '$(true) cd /other && git push origin main'],
    ['a command word that is a substitution naming cd', '$(echo cd) /other; git push origin main'],
  ])('marks the push after a cd that %s hides as uncertain', (_name, command) => {
    expect(deliveryTargets(command, '/here')).toEqual([{ stage: 'push', dir: '/here', targetUncertain: true }]);
  });

  it('reads the directory of a cd that follows a prefix assignment with a substitution', () => {
    expect(deliveryTargets('A=$(date) cd /x; git push origin main', '/here')).toEqual([{ stage: 'push', dir: '/x', targetUncertain: false }]);
  });

  it('reads a push after 30 nested substitutions within two seconds', () => {
    let text = 'echo x';
    for (let i = 0; i < 30; i += 1) text = `echo $(${text})`;
    const started = performance.now();
    const targets = deliveryTargets(`${text}; git push origin main`, '/here');
    // The walk is linear in the depth. A walk that reads each substitution twice takes minutes at this depth. vitest's testTimeout cannot stop a
    // synchronous test, so the limit is checked here.
    expect(performance.now() - started).toBeLessThan(2000);
    expect(targets).toEqual([{ stage: 'push', dir: '/here', targetUncertain: false }]);
  });

  it.each([
    ['a shell that reads the body', "bash <<'EOF'\ngit push origin main\nEOF"],
    ['a cat piped to a shell', "cat <<'EOF' | sh\ngit push origin main\nEOF"],
    ['a subshell cat piped to a shell', "(cat <<'EOF'\ngit push origin main\nEOF\n) | sh"],
    ['a shell text of a commit substitution', 'bash -c "$(cat <<\'EOF\'\ngit push origin main\nEOF\n)"'],
    ['an unquoted body with a substitution', 'cat <<EOF > x\n$(git push origin main)\nEOF'],
    ['a cat in a group piped to a shell', "{\ncat <<'EOF'\ngit push origin main\nEOF\n} | sh"],
    ['a cat in a function piped to a shell', "f() {\ncat <<'EOF'\ngit push origin main\nEOF\n}; f | sh"],
    ['a cat that writes to a process substitution', "cat <<'EOF' > >(sh)\ngit push origin main\nEOF"],
    ['a shell text of a commit substitution', 'git commit -m "$(bash -c "$(cat <<\'EOF\'\ngit push origin main\nEOF\n)")"'],
    ['a group of a commit substitution', 'git commit -m "$({\ncat <<\'EOF\'\ngit push origin main\nEOF\n} | sh)"'],
    ['a redirected cat of a commit substitution', 'git commit -m "$(cat <<\'EOF\' > s.sh\ngit push origin main\nEOF\n)"'],
    ['a cat followed by an operator in a commit substitution', 'git commit -m "$(cat <<\'EOF\' && true\ngit push origin main\nEOF\n)"'],
    ['a cat of an eval substitution', 'eval "$(cat <<\'EOF\'\ngit push origin main\nEOF\n)"'],
  ])('keeps the body of %s as a command, so its push is uncertain', (_name, command) => {
    expect(deliveryTargets(command, '/here').some((target) => target.targetUncertain)).toBe(true);
  });
});

describe('delivery check hook targets', () => {
  it('checks the repository that git -C names, not the working directory', () => {
    const here = makeRepo('here');
    const other = makeRepo('other');
    expect(headOf(other)).not.toBe(headOf(here));
    const { script, record } = recordingCheck('accepted');
    const status = runHook(`git -C ${other} push origin main`, here, { OMC_DELIVERY_CHECK_COMMAND: script });
    expect(status).toBe(0);
    const request = JSON.parse(readFileSync(record, 'utf8'));
    expect(request.cwd).toBe(other);
    expect(request.head_revision).toBe(headOf(other));
    expect(request.head_revision).not.toBe(headOf(here));
  });

  it.each(['git --work-tree=%OTHER% push origin main', 'git --work-tree %OTHER% push origin main'])(
    'checks the repository of the working directory for %s, not the work tree it names',
    (template) => {
      const here = makeRepo('here');
      const other = makeRepo('other');
      const { script, record } = recordingCheck('accepted');
      const status = runHook(template.replace('%OTHER%', other), here, { OMC_DELIVERY_CHECK_COMMAND: script });
      expect(status).toBe(0);
      const request = JSON.parse(readFileSync(record, 'utf8'));
      expect(request.cwd).toBe(here);
      expect(request.head_revision).toBe(headOf(here));
    },
  );

  it.each(['gh pr -R owner/repo merge 7 --squash', 'gh pr --repo owner/repo merge 7', 'gh pr --repo=owner/repo merge 7'])(
    'runs the merge check for %s and blocks a repair verdict',
    (command) => {
      const repo = makeRepo();
      const { script } = recordingCheck('repair');
      expect(runHook(command, repo, { OMC_DELIVERY_CHECK_COMMAND: script })).toBe(2);
    },
  );

  it('runs the merge check for gh -R owner/repo pr merge and blocks a repair verdict', () => {
    const repo = makeRepo();
    const { script } = recordingCheck('repair');
    expect(runHook('gh -R owner/repo pr merge 7 --squash', repo, { OMC_DELIVERY_CHECK_COMMAND: script })).toBe(2);
  });
});

describe('delivery check budget', () => {
  const now = 1_000_000;

  it('gives a check its own timeout when the hook budget has room', () => {
    expect(checkTimeoutMs({ OMC_DELIVERY_CHECK_TIMEOUT_S: '60' }, now + MAX_TIMEOUT_S * 1000, now)).toBe(60_000);
  });

  it('gives the second check of one hook call only the time the first one left', () => {
    const deadline = now + MAX_TIMEOUT_S * 1000;
    expect(checkTimeoutMs({}, deadline, now + 400_000)).toBe(80_000);
  });

  it('refuses to start a check when less than the minimum is left of the hook budget', () => {
    expect(checkTimeoutMs({}, now + 5_000, now)).toBeNull();
  });

  it('refuses a check, and does not run it, when the hook budget has no time left', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck('accepted');
    const result = runDeliveryCheck({
      stage: 'push',
      cwd: repo,
      args: ['git push origin main'],
      env: { OMC_DELIVERY_CHECK_COMMAND: script },
      deadlineMs: Date.now() + 5_000,
    });
    expect(result).toEqual({ verdict: 'refused', reason: 'the hook budget has no time left for the check' });
    expect(existsSync(record)).toBe(false);
  });

  it('creates the hook budget once, before the checks, and passes it to every check', () => {
    const source = readFileSync(hookScript, 'utf8');
    expect(source.match(/const deadlineMs = /g)).toHaveLength(1);
    // The loop header lists the fields of each check; a field added to it must not break this test.
    const loop = source.search(/for \(const \{[^}]*\} of checks\) \{/);
    expect(loop).toBeGreaterThan(-1);
    expect(source.indexOf('const deadlineMs = ')).toBeLessThan(loop);
    const call = source.search(/runDeliveryCheck\(\{[^}]*\bdeadlineMs\b[^}]*\}\)/);
    expect(call).toBeGreaterThan(loop);
  });
});

describe('delivery check timeout in whole milliseconds', () => {
  it.each(['16.1', '2.01', '32.2', '540'])('gives a whole number of milliseconds for OMC_DELIVERY_CHECK_TIMEOUT_S=%s', (seconds) => {
    const ms = deliveryCheckTimeoutMs({ OMC_DELIVERY_CHECK_TIMEOUT_S: seconds });
    expect(Number.isInteger(ms)).toBe(true);
    expect(ms).toBeLessThanOrEqual(MAX_TIMEOUT_S * 1000);
  });

  it('never gives 0 ms, which spawnSync reads as no timeout, for a value below half a millisecond', () => {
    expect(deliveryCheckTimeoutMs({ OMC_DELIVERY_CHECK_TIMEOUT_S: '0.0004' })).toBe(1);
  });

  it.each(['16.1', '2.01', '32.2'])('runs an accepting check when OMC_DELIVERY_CHECK_TIMEOUT_S=%s', (seconds) => {
    const repo = makeRepo();
    const { script } = recordingCheck('accepted');
    const result = runDeliveryCheck({
      stage: 'push',
      cwd: repo,
      args: ['git push origin main'],
      env: { OMC_DELIVERY_CHECK_COMMAND: script, OMC_DELIVERY_CHECK_TIMEOUT_S: seconds },
    });
    expect(result).toEqual({ verdict: 'accepted', reason: '' });
  });

  it('runs an accepting check when the hook budget ends on a fraction of a millisecond', () => {
    const repo = makeRepo();
    const { script } = recordingCheck('accepted');
    const result = runDeliveryCheck({
      stage: 'push',
      cwd: repo,
      args: ['git push origin main'],
      env: { OMC_DELIVERY_CHECK_COMMAND: script },
      deadlineMs: Date.now() + 60_000.5,
    });
    expect(result.verdict).toBe('accepted');
  });

  it('lets the hook run the check and accept a push with OMC_DELIVERY_CHECK_TIMEOUT_S=16.1', () => {
    const repo = makeRepo();
    const { script, record } = recordingCheck('accepted');
    expect(runHook('git push origin main', repo, { OMC_DELIVERY_CHECK_COMMAND: script, OMC_DELIVERY_CHECK_TIMEOUT_S: '16.1' })).toBe(0);
    // Exit 0 also comes from a hook that skipped the check, so the record the check writes is the proof that it ran.
    expect(existsSync(record)).toBe(true);
    expect(JSON.parse(readFileSync(record, 'utf8')).cwd).toBe(repo);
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

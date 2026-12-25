import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { storeDir as storeDirOf } from '../../skills/owner-goals/scripts/lib/store.mjs';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SAVE = join(REPO, 'skills', 'owner-goals', 'scripts', 'save-goals.mjs');

describe('entry points reached through a symbolic link', () => {
  it('runs the scripts from a linked plugin folder', () => {
    const base = mkdtempSync(join(tmpdir(), 'owner-link-'));
    try {
      const repo = join(base, 'repo');
      mkdirSync(repo);
      execFileSync('git', ['init', '-q', repo]);
      const link = join(base, 'plugin');
      symlinkSync(join(REPO, 'skills', 'owner-goals', 'scripts'), link, 'dir');

      expect(execFileSync('node', [join(link, 'save-goals.mjs')], { cwd: repo, encoding: 'utf-8' })).toBe(`${realpathSync(repo)}\n`);
      const ledger = spawnSync('node', [join(link, 'request-ledger.mjs')], { cwd: repo, encoding: 'utf-8' });
      expect(ledger.stderr).toContain('commands: grouping-input');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('shares one store between the worktrees of a bare repository', () => {
    const base = mkdtempSync(join(tmpdir(), 'owner-bare-'));
    try {
      const repo = join(base, 'repo');
      mkdirSync(repo);
      execFileSync('git', ['init', '-q', repo]);
      execFileSync('git', ['-C', repo, '-c', 'user.name=owner-goals', '-c', 'user.email=owner-goals@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'Start']);
      const bare = join(base, 'bare.git');
      execFileSync('git', ['clone', '-q', '--bare', repo, bare]);
      const first = join(base, 'first');
      const second = join(base, 'second');
      execFileSync('git', ['-C', bare, 'worktree', 'add', '-q', '--detach', first]);
      execFileSync('git', ['-C', bare, 'worktree', 'add', '-q', '--detach', second]);

      expect(storeDirOf(second)).toBe(storeDirOf(first));
      expect(storeDirOf(first)).toBe(join(realpathSync(bare), '.omc', 'owner-goals'));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

let root: string;
let project: string;
let prompts: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'owner-save-'));
  project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  prompts = join(root, 'owner-prompts.md');
  writeFileSync(
    prompts,
    [
      '# Owner prompts',
      '',
      '2 prompts, oldest first.',
      '',
      '## 2026-12-10 08:00 · claude · app',
      'session `aaaaaaaa`',
      '',
      'Please fix the login bug in the parser module before lunch.',
      '',
      '---',
      '',
      '## 2026-12-10 09:30 · claude · app',
      'session `aaaaaaaa`',
      '',
      'Keep the export path stable for the nightly job.',
      '',
    ].join('\n'),
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const FIRST = { text: 'Please fix the login bug in the parser module before lunch.', at: '2026-12-10 08:00' };
const SECOND = { text: 'Keep the export path stable for the nightly job.', at: '2026-12-10 09:30' };
const RULE_QUOTES = [FIRST, SECOND];

function writeGoals(name: string, goals: unknown): string {
  const file = join(root, name);
  writeFileSync(file, JSON.stringify(goals));
  return file;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd,
    encoding: 'utf-8',
  });
}

function runSave(args: string[], allowFailure = false, cwd = project): { status: number; stdout: string } {
  try {
    const stdout = execFileSync(process.execPath, [SAVE, ...args], {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { status: 0, stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: string };
    if (!allowFailure) throw err;
    return { status: e.status ?? -1, stdout: e.stdout ?? '' };
  }
}

const storeDir = (): string => join(project, '.omc', 'owner-goals');
const storeFile = (): string => join(storeDir(), 'owner-goals.json');

interface Position {
  id: string;
  text: string;
  status: string;
  quotes: Array<{ text: string; at: string }>;
}
interface Store {
  focus_areas: Position[];
  asks: Position[];
  rules: Position[];
}

function readStore(): Store {
  return JSON.parse(readFileSync(storeFile(), 'utf-8')) as Store;
}

function activeCount(store: Store): number {
  return [...store.focus_areas, ...store.asks, ...store.rules].filter((position) => position.status === 'active').length;
}

describe('owner-goals save-goals: store location', () => {
  it('prints the project root with no arguments, and writes nothing', () => {
    expect(runSave([]).stdout).toBe(`${realpathSync(project)}\n`);
    expect(existsSync(storeDir())).toBe(false);
  });

  it('keeps the store out of git in a checkout, with one exclude entry however often it is used', () => {
    git(project, ['init', '-q']);
    const goals = writeGoals('goals.json', { focus_areas: [{ text: 'Login parser', quotes: [FIRST] }] });

    runSave(['--goals', goals, '--prompts', prompts]);
    runSave(['--goals', goals, '--prompts', prompts]);

    expect(git(project, ['status', '--porcelain', '--untracked-files=all'])).toBe('');
    const exclude = readFileSync(join(project, '.git', 'info', 'exclude'), 'utf-8');
    expect(exclude.split('\n').filter((line) => line.trim() === '/.omc/owner-goals/')).toHaveLength(1);
  });

  it('shares one store between a worktree and its main checkout', () => {
    git(project, ['init', '-q']);
    git(project, ['commit', '-q', '--allow-empty', '-m', 'init']);
    const worktree = join(root, 'worktree');
    git(project, ['worktree', 'add', '-q', '--detach', worktree]);
    const goals = writeGoals('goals.json', { focus_areas: [{ text: 'Login parser', quotes: [FIRST] }] });

    runSave(['--goals', goals, '--prompts', prompts], false, worktree);

    expect(existsSync(storeFile())).toBe(true);
    expect(existsSync(join(worktree, '.omc'))).toBe(false);
  });

  it('finds the project of a removed worktree, so the store stays with the repository', () => {
    git(project, ['init', '-q']);
    git(project, ['commit', '-q', '--allow-empty', '-m', 'init']);
    const worktree = join(project, 'removed-worktree');
    git(project, ['worktree', 'add', '-q', '--detach', worktree]);
    rmSync(worktree, { recursive: true, force: true });

    expect(storeDirOf(worktree)).toBe(join(realpathSync(project), '.omc', 'owner-goals'));
  });

  it('stores a submodule in its own working tree, not inside the superproject git directory', () => {
    const library = join(root, 'library');
    mkdirSync(library);
    git(library, ['init', '-q']);
    git(library, ['commit', '-q', '--allow-empty', '-m', 'init']);
    git(project, ['init', '-q']);
    git(project, ['commit', '-q', '--allow-empty', '-m', 'init']);
    git(project, ['submodule', '-q', 'add', library, 'lib']);
    const submodule = join(project, 'lib');
    const goals = writeGoals('goals.json', { focus_areas: [{ text: 'Login parser', quotes: [FIRST] }] });

    runSave(['--goals', goals, '--prompts', prompts], false, submodule);

    expect(existsSync(join(submodule, '.omc', 'owner-goals', 'owner-goals.json'))).toBe(true);
  });

  it('keeps the store in the working tree of a repository whose git directory lies apart from it', () => {
    git(root, ['init', '-q', `--separate-git-dir=${join(root, 'separate.git')}`, project]);
    const goals = writeGoals('goals.json', { focus_areas: [{ text: 'Login parser', quotes: [FIRST] }] });

    expect(runSave([]).stdout).toBe(`${realpathSync(project)}\n`);
    runSave(['--goals', goals, '--prompts', prompts]);

    expect(existsSync(storeFile())).toBe(true);
    expect(existsSync(join(root, 'separate.git', '.omc'))).toBe(false);
  });

  it('keeps a worktree of a repository whose git directory lies apart in that git directory, apart from the main checkout', () => {
    const separate = join(root, 'separate.git');
    git(root, ['init', '-q', `--separate-git-dir=${separate}`, project]);
    git(project, ['commit', '-q', '--allow-empty', '-m', 'init']);
    const worktree = join(root, 'worktree');
    git(project, ['worktree', 'add', '-q', '--detach', worktree]);

    expect(storeDirOf(project)).toBe(join(realpathSync(project), '.omc', 'owner-goals'));
    expect(storeDirOf(worktree)).toBe(join(realpathSync(separate), '.omc', 'owner-goals'));
  });

  it('runs the Windows executable search hardening at the entry point', () => {
    const source = readFileSync(SAVE, 'utf-8');

    expect(source).toContain("import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';");
    expect(source).toMatch(/^hardenWindowsExeSearch\(\);$/m);
  });
});

// Runs the body with a git that prints an unknown --path-format flag before it runs the command, as git before 2.31 does.
function withGitBefore231<T>(body: () => T): T {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
  const shimDir = mkdtempSync(join(root, 'old-git-'));
  writeFileSync(
    join(shimDir, 'git'),
    [
      '#!/bin/sh',
      'for arg in "$@"; do',
      '  case "$arg" in --path-format=*) printf \'%s\\n\' "$arg" ;; esac',
      'done',
      `exec '${realGit}' "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const path = process.env.PATH ?? '';
  process.env.PATH = `${shimDir}${delimiter}${path}`;
  try {
    return body();
  } finally {
    process.env.PATH = path;
  }
}

describe.skipIf(process.platform === 'win32')('owner-goals save-goals: store location on git before 2.31', () => {
  it('resolves the git directory of a separate git directory and of its worktree', () => {
    const separate = join(root, 'separate.git');
    git(root, ['init', '-q', `--separate-git-dir=${separate}`, project]);
    git(project, ['commit', '-q', '--allow-empty', '-m', 'init']);
    const worktree = join(root, 'worktree');
    git(project, ['worktree', 'add', '-q', '--detach', worktree]);

    withGitBefore231(() => {
      expect(storeDirOf(project)).toBe(join(realpathSync(project), '.omc', 'owner-goals'));
      expect(storeDirOf(worktree)).toBe(join(realpathSync(separate), '.omc', 'owner-goals'));
    });
  });
});

describe('owner-goals save-goals: quote coverage', () => {
  it('keeps the covered positions, drops the uncovered quote and the position left without quotes, and stores the map', () => {
    const goals = writeGoals('goals.json', {
      focus_areas: [
        { text: 'Login parser', quotes: [FIRST] },
        { text: 'Invented area', quotes: [{ text: 'This sentence is in no prompt at all.', at: '2026-12-10 08:00' }] },
      ],
      asks: [{ text: 'Stable export path', quotes: [SECOND] }],
    });
    const map = join(root, 'owner-map.md');
    writeFileSync(map, '# Map\n');

    const summary = JSON.parse(runSave(['--goals', goals, '--prompts', prompts, '--map', map]).stdout) as Record<string, unknown>;

    expect(summary).toMatchObject({ dropped_quotes: 1, dropped_positions: 1 });
    const store = readStore();
    expect(activeCount(store)).toBe(2);
    expect(store.focus_areas.map((position) => position.text)).toEqual(['Login parser']);
    expect(existsSync(join(storeDir(), 'owner-map.md'))).toBe(true);
  });

  it('refuses the write and creates no file when every position is uncovered', () => {
    const goals = writeGoals('goals.json', {
      focus_areas: [{ text: 'Invented', quotes: [{ text: 'Nothing like this was typed.', at: '2026-12-10 08:00' }] }],
    });

    const result = runSave(['--goals', goals, '--prompts', prompts], true);

    expect(result.status).toBe(1);
    expect(existsSync(storeFile())).toBe(false);
  });

  it('refuses a quote shorter than 12 characters, such as a single letter', () => {
    const goals = writeGoals('goals.json', {
      asks: [{ text: 'Too short', quotes: [{ text: 'a', at: '2026-12-10 08:00' }] }],
    });

    expect(runSave(['--goals', goals, '--prompts', prompts], true).status).toBe(1);
    expect(existsSync(storeFile())).toBe(false);
  });

  it('refuses a quote longer than 240 characters', () => {
    const goals = writeGoals('goals.json', {
      asks: [{ text: 'Too long', quotes: [{ text: 'x'.repeat(241), at: '2026-12-10 08:00' }] }],
    });

    expect(runSave(['--goals', goals, '--prompts', prompts], true).status).toBe(1);
    expect(existsSync(storeFile())).toBe(false);
  });

  it('refuses a real quote that the prompt of another minute holds', () => {
    const goals = writeGoals('goals.json', {
      asks: [{ text: 'Stable export path', quotes: [{ text: SECOND.text, at: FIRST.at }] }],
    });

    expect(runSave(['--goals', goals, '--prompts', prompts], true).status).toBe(1);
    expect(existsSync(storeFile())).toBe(false);
  });

  it('refuses a quote of 241 characters even when a prompt holds it word for word', () => {
    const long = 'x'.repeat(241);
    const longPrompts = join(root, 'long-prompts.md');
    writeFileSync(longPrompts, `## 2026-12-10 10:00 · claude · app\n\n${long}\n`);
    const goals = writeGoals('goals.json', { asks: [{ text: 'Too long', quotes: [{ text: long, at: '2026-12-10 10:00' }] }] });

    expect(runSave(['--goals', goals, '--prompts', longPrompts], true).status).toBe(1);
    expect(existsSync(storeFile())).toBe(false);
  });

  it('keeps only the covered quotes of a kept position and of a kept rule', () => {
    const invented = { text: 'This sentence is in no prompt at all.', at: '2026-12-10 08:00' };
    const goals = writeGoals('goals.json', {
      focus_areas: [{ text: 'Login parser', quotes: [FIRST, invented] }],
      rules: [{ text: 'Keep export paths stable', quotes: [FIRST, SECOND, invented] }],
    });

    runSave(['--goals', goals, '--prompts', prompts]);

    const store = readStore();
    expect(store.focus_areas[0]?.quotes).toEqual([FIRST]);
    expect(store.rules[0]?.quotes).toEqual([FIRST, SECOND]);
  });
});

describe('owner-goals save-goals: updates', () => {
  it('marks a position that a full run does not name as dropped', () => {
    const first = writeGoals('first.json', {
      focus_areas: [{ text: 'Login parser', quotes: [FIRST] }],
      asks: [{ text: 'Stable export path', quotes: [SECOND] }],
    });
    runSave(['--goals', first, '--prompts', prompts]);

    const second = writeGoals('second.json', { focus_areas: [{ text: 'Login parser', quotes: [FIRST] }] });
    runSave(['--goals', second, '--prompts', prompts]);

    const store = readStore();
    expect(store.asks[0]?.status).toBe('dropped');
    expect(store.focus_areas[0]?.status).toBe('active');
  });

  it('keeps the status of a position an incremental update does not name, even with newer quotes', () => {
    const first = writeGoals('first.json', {
      focus_areas: [{ text: 'Login parser', quotes: [FIRST] }],
      asks: [{ text: 'Stable export path', quotes: [SECOND] }],
    });
    runSave(['--goals', first, '--prompts', prompts]);

    const second = writeGoals('second.json', { focus_areas: [{ text: 'Login parser', quotes: [FIRST] }] });
    runSave(['--goals', second, '--prompts', prompts, '--carried-before', '2026-12-10 09:00']);

    const store = readStore();
    expect(store.asks[0]?.status).toBe('active');
    expect(store.focus_areas[0]?.status).toBe('active');
  });

  it('does not revive a position a full run dropped, even in an incremental update', () => {
    const first = writeGoals('first.json', {
      focus_areas: [{ text: 'Login parser', quotes: [FIRST] }],
      asks: [{ text: 'Stable export path', quotes: [SECOND] }],
    });
    runSave(['--goals', first, '--prompts', prompts]);
    const second = writeGoals('second.json', { focus_areas: [{ text: 'Login parser', quotes: [FIRST] }] });
    runSave(['--goals', second, '--prompts', prompts]);

    runSave(['--goals', second, '--prompts', prompts, '--carried-before', '2026-12-10 10:00']);

    expect(readStore().asks[0]?.status).toBe('dropped');
  });

  it('stops the write when an update brings a new quote that no prompt covers, and leaves the stored file as it was', () => {
    const first = writeGoals('first.json', { focus_areas: [{ text: 'Login parser', quotes: [FIRST] }] });
    runSave(['--goals', first, '--prompts', prompts]);
    const before = readFileSync(storeFile(), 'utf-8');

    const update = writeGoals('update.json', {
      focus_areas: [{ text: 'Login parser', quotes: [FIRST, { text: 'A new sentence no prompt holds.', at: '2026-12-10 08:00' }] }],
    });
    const result = runSave(['--goals', update, '--prompts', prompts], true);

    expect(result.status).toBe(1);
    expect(readFileSync(storeFile(), 'utf-8')).toBe(before);
  });

  it('keeps a stored quote whose prompt has left the export window', () => {
    const goals = writeGoals('goals.json', { focus_areas: [{ text: 'Login parser', quotes: [FIRST, SECOND] }] });
    runSave(['--goals', goals, '--prompts', prompts]);
    const later = join(root, 'later-prompts.md');
    writeFileSync(later, ['## 2026-12-10 09:30 · claude · app', '', SECOND.text, ''].join('\n'));

    const result = runSave(['--goals', goals, '--prompts', later]);

    expect(result.status).toBe(0);
    expect(readStore().focus_areas[0]?.quotes).toEqual([FIRST, SECOND]);
  });
});

describe('owner-goals save-goals: rules and dismissal', () => {
  it('keeps a rule with two covered quotes out of the memory store and lists it in rules-suggested.md until it is dismissed', () => {
    const first = writeGoals('first.json', { rules: [{ text: 'Keep export paths stable', quotes: RULE_QUOTES }] });
    runSave(['--goals', first, '--prompts', prompts]);
    const ruleId = readStore().rules[0]?.id ?? '';
    expect(ruleId).toMatch(/^[0-9a-f]{12}$/);
    expect(readFileSync(join(storeDir(), 'rules-suggested.md'), 'utf-8')).toContain(ruleId);

    runSave(['--dismiss-rule', ruleId]);
    expect(JSON.parse(readFileSync(join(storeDir(), 'dismissed-rules.json'), 'utf-8'))).toEqual([
      { id: ruleId, text: 'Keep export paths stable' },
    ]);

    const again = writeGoals('again.json', { rules: [{ text: 'Keep export paths stable', quotes: RULE_QUOTES }] });
    runSave(['--goals', again, '--prompts', prompts]);

    expect(readStore().rules).toEqual([]);
    expect(readFileSync(join(storeDir(), 'rules-suggested.md'), 'utf-8')).not.toContain(ruleId);
  });

  it('refuses to dismiss an id the store does not hold', () => {
    const goals = writeGoals('goals.json', { focus_areas: [{ text: 'Login parser', quotes: [FIRST] }] });
    runSave(['--goals', goals, '--prompts', prompts]);

    expect(runSave(['--dismiss-rule', 'aaaaaaaaaaaa'], true).status).toBe(1);
    expect(existsSync(join(storeDir(), 'dismissed-rules.json'))).toBe(false);
  });

  it('refuses a rule with fewer than two or more than four quotes', () => {
    const one = writeGoals('one.json', { rules: [{ text: 'One quote only', quotes: [FIRST] }] });
    expect(runSave(['--goals', one, '--prompts', prompts], true).status).toBe(1);
    const five = writeGoals('five.json', { rules: [{ text: 'Five quotes', quotes: [FIRST, SECOND, FIRST, SECOND, FIRST] }] });
    expect(runSave(['--goals', five, '--prompts', prompts], true).status).toBe(1);
    expect(existsSync(storeFile())).toBe(false);
  });
});

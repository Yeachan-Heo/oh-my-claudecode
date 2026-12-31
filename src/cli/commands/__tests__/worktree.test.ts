import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskFolderRemoveResult } from '../../../features/task-folder/index.js';
import { shellQuote } from '../../../lib/worktree-cleanup-safety.js';
import { worktreeCommand } from '../worktree.js';

// A removal result set by one test; the removal runs for real unless a test sets one.
const removeOverride = vi.hoisted(() => ({ next: undefined as TaskFolderRemoveResult | undefined }));

vi.mock('../../../features/task-folder/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../features/task-folder/index.js')>();
  return {
    ...actual,
    removeTaskFolder: (options: Parameters<typeof actual.removeTaskFolder>[0]) => {
      const next = removeOverride.next;
      removeOverride.next = undefined;
      return next ?? actual.removeTaskFolder(options);
    },
  };
});

// Git reads these before `-C`, so a value exported by a git hook would point the helpers at another repository.
const GIT_REDIRECT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'];

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};
for (const name of GIT_REDIRECT_VARS) delete GIT_ENV[name];

let root: string;
let repo: string;
let copy: string;

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, ...args], { env: GIT_ENV, stdio: 'pipe' });
}

beforeEach(() => {
  for (const name of GIT_REDIRECT_VARS) vi.stubEnv(name, undefined);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-cli-test-')));
  repo = join(root, 'app');
  copy = join(root, 'copy');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  git(repo, 'worktree', 'add', '-q', '--detach', copy, 'main');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

/** A new command for each call: commander keeps option values on a command between parses. */
async function runWorktree(args: string[]): Promise<void> {
  await worktreeCommand().parseAsync(args, { from: 'user' });
}

/** Runs the command from `dir`, as a user runs it from a workspace or from outside every task folder. */
async function runFrom(dir: string, args: string[]): Promise<void> {
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    await runWorktree(args);
  } finally {
    process.chdir(cwd);
  }
}

/** Points HOME and USERPROFILE (what os.homedir reads on Windows) at a new home folder under the test root. */
function useHome(): string {
  const home = join(root, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  return home;
}

/** A workspace folder holding one git repository per name, each with one commit on main. */
function makeWorkspace(names: string[]): string {
  const workspace = join(root, 'shop');
  mkdirSync(workspace);
  writeFileSync(join(workspace, '.omc-workspace'), '{}\n');
  for (const name of names) {
    const path = join(workspace, name);
    mkdirSync(path);
    git(path, 'init', '-q', '-b', 'main');
    writeFileSync(join(path, 'README.md'), 'base\n');
    git(path, 'add', '.');
    git(path, 'commit', '-q', '-m', 'base');
  }
  return workspace;
}

function captureLog(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
    lines.push(String(line));
  });
  return lines;
}

/** Creates task folder `shop-login` in the default root, with one copy of `backend`, and returns its path. */
async function createLogin(): Promise<string> {
  const workspace = makeWorkspace(['backend']);
  useHome();
  captureLog();
  await runFrom(workspace, ['create', 'login', '--repos', 'backend']);
  return join(root, 'home', 'Workspace', 'omc-worktrees', 'task', 'shop-login');
}

describe('omc worktree report', () => {
  it('prints the report as JSON with schemaVersion 1', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      lines.push(String(line));
    });

    await runWorktree(['report', '--repo', repo, '--json']);

    const report = JSON.parse(lines.join('\n'));
    expect(report.schemaVersion).toBe(1);
    expect(report.entries.map((entry: { path: string }) => entry.path)).toEqual([copy]);
    expect(process.exitCode).toBeUndefined();
  });

  it('exits with code 2 for a --repo that does not exist', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line?: unknown) => {
      errors.push(String(line));
    });

    await runWorktree(['report', '--repo', join(root, 'missing')]);

    expect(process.exitCode).toBe(2);
    expect(errors.join('\n')).toContain('is not a directory');
  });

  it('exits with code 2 for an --idle-days value that is not a whole number', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await expect(runWorktree(['report', '--repo', repo, '--idle-days', 'soon'])).rejects.toMatchObject({ exitCode: 2 });
  });
});

describe('omc worktree create', () => {
  it('creates the task folder with one copy per repository and prints it as JSON', async () => {
    const workspace = makeWorkspace(['backend', 'frontend']);
    const home = useHome();
    const lines = captureLog();

    await runFrom(workspace, ['create', 'login', '--repos', 'backend,frontend', '--json']);

    const result = JSON.parse(lines.join('\n'));
    expect(result.success).toBe(true);
    expect(result.copies.map((copy: { name: string }) => copy.name)).toEqual(['backend', 'frontend']);
    expect(result.folder).toBe(join(home, 'Workspace', 'omc-worktrees', 'task', 'shop-login'));
    expect(process.exitCode).toBeUndefined();
  });

  it('prints the name to remove a folder in the default root', async () => {
    const workspace = makeWorkspace(['backend']);
    useHome();
    const lines = captureLog();

    await runFrom(workspace, ['create', 'login', '--repos', 'backend']);

    expect(lines).toContain('  omc worktree remove shop-login');
  });

  it('prints the quoted path to enter and remove a folder outside the default root', async () => {
    const workspace = makeWorkspace(['backend']);
    useHome();
    const outside = join(root, "the work's");
    const lines = captureLog();

    await runFrom(workspace, ['create', 'login', '--repos', 'backend', '--path', outside]);

    const folder = join(outside, 'task', 'shop-login');
    const quoted = process.platform === 'win32' ? `"${folder}"` : `'${folder.replace(/'/g, "'\\''")}'`;
    expect(lines).toContain(`  cd ${quoted}`);
    expect(lines).toContain(`  omc worktree remove ${quoted}`);
  });

  it('aligns the branch column after the longest repository name', async () => {
    const workspace = makeWorkspace(['backend', 'frontend-webapp']);
    useHome();
    const lines = captureLog();

    await runFrom(workspace, ['create', 'login', '--repos', 'backend,frontend-webapp']);

    expect(lines).toContain(`  backend${' '.repeat(10)}feat/login`);
    expect(lines).toContain('  frontend-webapp  feat/login');
  });

  it('rejects a --repos list with no repository name with exit code 2', async () => {
    const workspace = makeWorkspace(['backend']);
    useHome();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await expect(runFrom(workspace, ['create', 'login', '--repos', ','])).rejects.toMatchObject({ exitCode: 2 });
  });

  it('reports a create outside any workspace as JSON with exit code 1', async () => {
    useHome();
    const lines = captureLog();

    await runFrom(root, ['create', 'login', '--json']);

    const result = JSON.parse(lines.join('\n'));
    expect(result.success).toBe(false);
    expect(result.error).toContain('No .omc-workspace file found');
    expect(process.exitCode).toBe(1);
  });
});

describe('omc worktree remove', () => {
  it('blocks a folder whose copy holds uncommitted files: exit 1, blockers in JSON, nothing removed', async () => {
    const folder = await createLogin();
    const backend = join(folder, 'backend');
    writeFileSync(join(backend, 'draft.txt'), 'unsaved\n');
    const lines = captureLog();

    await runFrom(root, ['remove', folder, '--json']);

    const result = JSON.parse(lines.join('\n'));
    expect(result.success).toBe(false);
    expect(result.error).toBe('Nothing was removed.');
    expect(result.removalStarted).toBe(false);
    expect(result.blockers).toContain('backend: 1 uncommitted or untracked file');
    expect(existsSync(backend)).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('prints what stopped the removal in text mode and exits 1', async () => {
    const folder = await createLogin();
    writeFileSync(join(folder, 'backend', 'draft.txt'), 'unsaved\n');
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line?: unknown) => {
      errors.push(String(line));
    });

    await runFrom(root, ['remove', folder]);

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('Nothing was removed.');
    expect(errors.join('\n')).toContain('backend: 1 uncommitted or untracked file');
  });

  it('removes a clean folder by name, and deletes the branch that has no commits', async () => {
    const folder = await createLogin();
    const lines = captureLog();

    await runFrom(root, ['remove', 'shop-login', '--json']);

    const result = JSON.parse(lines.join('\n'));
    expect(result).toMatchObject({ success: true, folder });
    expect(result).not.toHaveProperty('removalStarted');
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(join(folder, 'backend'))).toBe(false);
    expect(() => git(join(root, 'shop', 'backend'), 'show-ref', '--verify', '--quiet', 'refs/heads/feat/login')).toThrow();
    expect(process.exitCode).toBeUndefined();
  });

  it('keeps a branch that has commits and reports it in the JSON notes', async () => {
    const folder = await createLogin();
    const backend = join(folder, 'backend');
    writeFileSync(join(backend, 'work.txt'), 'work\n');
    git(backend, 'add', '.');
    git(backend, 'commit', '-q', '-m', 'work');
    const lines = captureLog();

    await runFrom(root, ['remove', 'shop-login', '--json']);

    const result = JSON.parse(lines.join('\n'));
    expect(result).toMatchObject({ success: true, folder });
    expect(result.notes).toContain('Kept branch feat/login in backend: it has commits');
    expect(() => git(join(root, 'shop', 'backend'), 'show-ref', '--verify', '--quiet', 'refs/heads/feat/login')).not.toThrow();
  });
});

describe('omc worktree remove stopped while removing', () => {
  /** Makes the branch deletion of `backend` fail: git cannot take the lock of its branch. */
  function lockBranch(): void {
    writeFileSync(join(root, 'shop', 'backend', '.git', 'refs', 'heads', 'feat', 'login.lock'), '');
  }

  it('prints that the removal stopped partway, not that nothing was removed, and exits 1', async () => {
    await createLogin();
    lockBranch();
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line?: unknown) => {
      errors.push(String(line));
    });

    await runFrom(root, ['remove', 'shop-login']);

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('Removal stopped partway; see the blockers.');
    expect(errors.join('\n')).not.toContain('Nothing was removed.');
    expect(errors.join('\n')).toContain('backend: could not delete branch feat/login');
  });

  it('reports the same stop in JSON with removalStarted and the blocker, and exits 1', async () => {
    await createLogin();
    lockBranch();
    const lines = captureLog();

    await runFrom(root, ['remove', 'shop-login', '--json']);

    const result = JSON.parse(lines.join('\n'));
    expect(result).toMatchObject({
      success: false,
      error: 'Removal stopped partway; see the blockers.',
      removalStarted: true,
    });
    expect(result.blockers).toContainEqual(expect.stringContaining('backend: could not delete branch feat/login'));
    expect(process.exitCode).toBe(1);
  });
});

describe('omc worktree remove stopped by a blocker', () => {
  const note = 'Kept branch feat/login in backend: it has commits';
  const warning = "backend: commit 1234567 is only in this copy's reflog; removing the copy drops it";
  const blocker = 'frontend: 1 uncommitted or untracked file';

  /** A removal that removed the first copy (with its note and warning) and then found a blocker in the second. */
  function stoppedRemoval(folder: string): TaskFolderRemoveResult {
    return {
      folder,
      removed: false,
      blockers: [blocker],
      copiesRemoved: 1,
      removalStarted: true,
      notes: [note],
      warnings: [warning],
    };
  }

  it('keeps the notes and warnings with the blockers in the JSON output, and exits 1', async () => {
    const folder = join(root, 'home', 'Workspace', 'omc-worktrees', 'task', 'shop-login');
    removeOverride.next = stoppedRemoval(folder);
    const lines = captureLog();

    await runFrom(root, ['remove', 'shop-login', '--json']);

    expect(JSON.parse(lines.join('\n'))).toEqual({
      success: false,
      folder,
      error: 'Some copies were removed; the task folder stays.',
      blockers: [blocker],
      removalStarted: true,
      notes: [note],
      warnings: [warning],
    });
    expect(process.exitCode).toBe(1);
  });

  it('prints the notes and warnings before the blockers in text mode, and exits 1', async () => {
    const folder = join(root, 'home', 'Workspace', 'omc-worktrees', 'task', 'shop-login');
    removeOverride.next = stoppedRemoval(folder);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      output.push(String(line));
    });
    vi.spyOn(console, 'warn').mockImplementation((line?: unknown) => {
      output.push(String(line));
    });
    vi.spyOn(console, 'error').mockImplementation((line?: unknown) => {
      output.push(String(line));
    });

    await runFrom(root, ['remove', 'shop-login']);

    const at = (text: string): number => output.findIndex((line) => line.includes(text));
    const stop = 'Some copies were removed; the task folder stays.';
    expect(at(note)).toBeGreaterThanOrEqual(0);
    expect(at(warning)).toBeGreaterThan(at(note));
    expect(at(stop)).toBeGreaterThan(at(warning));
    expect(at(blocker)).toBeGreaterThan(at(stop));
    expect(process.exitCode).toBe(1);
  });
});

describe('omc CLI program', () => {
  it('registers the worktree command', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    const { buildProgram } = await import('../../index.js');

    expect(buildProgram().commands.map((command) => command.name())).toContain('worktree');
  });
});

describe('shellQuote', () => {
  it('quotes a POSIX path with a space and an apostrophe for sh', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      expect(shellQuote("/home/ana/the work's")).toBe("'/home/ana/the work'\\''s'");
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('wraps a Windows path in double quotes, which PowerShell and cmd both read as one argument', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      expect(shellQuote("C:\\Users\\Ana\\the work's")).toBe("\"C:\\Users\\Ana\\the work's\"");
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});

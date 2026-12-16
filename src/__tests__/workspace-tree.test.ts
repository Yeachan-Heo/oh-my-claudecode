import { execFileSync, fork, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { buildWorkspaceTree } from '../../scripts/lib/workspace-tree.mjs';

const SCRIPTS_DIR = fileURLToPath(new URL('../../scripts/', import.meta.url));
const SESSION_ADVISORY = fileURLToPath(new URL('../../scripts/lib/session-advisory.mjs', import.meta.url));
const fixtures: string[] = [];

afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-workspace-tree-'));
  fixtures.push(dir);
  return dir;
}

function writeFile(path: string, mtime?: Date): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'x'.repeat(40));
  if (mtime) utimesSync(path, mtime, mtime);
}

describe('buildWorkspaceTree', () => {
  it('lists the newest entry first and fits the short form to 200 characters', () => {
    const dir = fixture();
    const now = Date.now();
    writeFile(join(dir, 'old.txt'), new Date(now - 3 * 24 * 3600_000));
    writeFile(join(dir, 'mid.txt'), new Date(now - 2 * 3600_000));
    writeFile(join(dir, 'new.txt'), new Date(now - 60_000));

    const tree = buildWorkspaceTree(dir);

    expect(tree).not.toBeNull();
    const { full, short } = tree!;
    expect(full.indexOf('new.txt')).toBeGreaterThan(-1);
    expect(full.indexOf('new.txt')).toBeLessThan(full.indexOf('mid.txt'));
    expect(full.indexOf('mid.txt')).toBeLessThan(full.indexOf('old.txt'));
    expect(full).toContain('2h ago');
    expect(short.length).toBeLessThanOrEqual(200);
    expect(short).toContain('new.txt');
  });

  it('keeps 5000 files in 50 directories within the scan budget and the block size', () => {
    const dir = fixture();
    for (let d = 0; d < 50; d++) {
      for (let f = 0; f < 100; f++) writeFile(join(dir, `dir-${d}`, `file-${f}.ts`));
    }

    const started = performance.now();
    const tree = buildWorkspaceTree(dir);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(600);
    expect(tree).not.toBeNull();
    expect(tree!.full.length).toBeLessThanOrEqual(700);
    expect(tree!.full).toMatch(/more|omitted/);
  }, 60_000);

  it('leaves out node_modules, dist, and dot directories', () => {
    const dir = fixture();
    writeFile(join(dir, 'node_modules', 'left-pad', 'index.js'));
    writeFile(join(dir, 'dist', 'bundle.js'));
    writeFile(join(dir, '.cache', 'hidden.txt'));
    writeFile(join(dir, 'src', 'app.ts'));

    const tree = buildWorkspaceTree(dir);

    expect(tree!.full).toContain('app.ts');
    for (const name of ['node_modules', 'left-pad', 'bundle.js', '.cache', 'hidden.txt']) {
      expect(tree!.full).not.toContain(name);
    }
  });

  it('leaves out the paths given in skipPaths', () => {
    const dir = fixture();
    writeFile(join(dir, 'hot.ts'));
    writeFile(join(dir, 'cold.ts'));

    const tree = buildWorkspaceTree(dir, { skipPaths: [join(dir, 'hot.ts')] });

    expect(tree!.full).toContain('cold.ts');
    expect(tree!.full).not.toContain('hot.ts');
  });

  it('returns null when the scan budget is already spent', () => {
    const dir = fixture();
    writeFile(join(dir, 'a.ts'));

    expect(buildWorkspaceTree(dir, { deadlineMs: 0 })).toBeNull();
  });

  it('takes the file list from git and drops ignored files in a repository', () => {
    const dir = fixture();
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
    writeFileSync(join(dir, '.gitignore'), 'ignored.log\n');
    writeFile(join(dir, 'tracked.ts'));
    writeFile(join(dir, 'ignored.log'));

    const tree = buildWorkspaceTree(dir);

    expect(tree!.full).toContain('tracked.ts');
    expect(tree!.full).not.toContain('ignored.log');
  });
});

// Runs one advisory step in its own child process, as session-start does.
function runAdvisoryStep(step: string, options: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = fork(SESSION_ADVISORY, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [] });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`advisory step ${step} did not answer`));
    }, 5000);
    child.once('message', (message) => {
      clearTimeout(timer);
      child.disconnect();
      resolve(message);
    });
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.send({ step, options, deadline: Date.now() + 5000 });
  });
}

describe('tree step in the session-advisory process', () => {
  it('returns the block for the tree step name', async () => {
    const dir = fixture();
    writeFile(join(dir, 'step-file.ts'));

    const block = await runAdvisoryStep('tree', { directory: dir, deadlineMs: 400, skipPaths: [] });

    expect(block).toMatchObject({ full: expect.stringContaining('step-file.ts') });
  });

  it('answers null when the budget is already spent', async () => {
    const dir = fixture();
    writeFile(join(dir, 'step-file.ts'));

    expect(await runAdvisoryStep('tree', { directory: dir, deadlineMs: 0, skipPaths: [] })).toBeNull();
  });
});

// The hook runs from a copy of scripts/ in a temporary root. The workspace is a git repository under that root.
// A stub may replace lib/workspace-tree.mjs to observe whether the step ran and how long it took.
const RECORDING_STUB = `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
export function buildWorkspaceTree() {
  writeFileSync(join(process.cwd(), 'tree-ran'), 'ran');
  return { full: '<workspace-tree>\\nstub\\n</workspace-tree>', short: '<workspace-tree>stub</workspace-tree>' };
}
`;

function runSessionStart(source: string, options: { env?: Record<string, string>; stubTree?: string } = {}) {
  const root = fixture();
  const scripts = join(root, 'scripts');
  const home = join(root, 'home');
  const workspace = join(root, 'work');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: workspace, stdio: 'ignore' });
  writeFileSync(join(workspace, 'visible-entry.ts'), 'export {};\n');
  cpSync(SCRIPTS_DIR, scripts, { recursive: true });
  writeFileSync(join(scripts, 'stale-run-reporter.mjs'), `
    export async function staleRunContext() {
      return '[STALE RUN] sibling advisory';
    }
  `);
  if (options.stubTree !== undefined) writeFileSync(join(scripts, 'lib', 'workspace-tree.mjs'), options.stubTree);

  const result = spawnSync(process.execPath, [join(scripts, 'session-start.mjs')], {
    cwd: workspace,
    input: JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: 'tree-session', cwd: workspace }),
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      XDG_CONFIG_HOME: join(home, '.config'),
      OMC_STATE_DIR: join(root, 'omc-state'),
      OMC_DISABLE_MULTIREPO: '1',
      OMC_NOTIFY: '0',
      OMC_HOOK_BACKGROUND_CHILD: '1',
      ...options.env,
    },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout.trim());
  return { workspace, context: (output.hookSpecificOutput?.additionalContext ?? '') as string };
}

describe('workspace tree in the SessionStart context', () => {
  it.each(['startup', 'clear'])('adds the tree on %s when OMC_WORKSPACE_TREE=1', (source) => {
    const { context } = runSessionStart(source, { env: { OMC_WORKSPACE_TREE: '1' } });

    expect(context).toContain('<workspace-tree>');
    expect(context).toContain('visible-entry.ts');
    expect(context).toContain('[STALE RUN] sibling advisory');
  }, 15_000);

  it('runs no tree step and adds no block when the switch is off', () => {
    const { workspace, context } = runSessionStart('startup', { stubTree: RECORDING_STUB });

    expect(context).not.toContain('<workspace-tree>');
    expect(context).toContain('[STALE RUN] sibling advisory');
    expect(existsSync(join(workspace, 'tree-ran'))).toBe(false);
  }, 15_000);

  it('runs no tree step on resume even with the switch on', () => {
    const { workspace, context } = runSessionStart('resume', {
      stubTree: RECORDING_STUB,
      env: { OMC_WORKSPACE_TREE: '1' },
    });

    expect(context).not.toContain('<workspace-tree>');
    expect(existsSync(join(workspace, 'tree-ran'))).toBe(false);
  }, 15_000);

  it('drops a tree step that outlasts the process budget and keeps the sibling advisory', () => {
    const slowStub = `
      export async function buildWorkspaceTree() {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return { full: '<workspace-tree>late</workspace-tree>', short: '<workspace-tree>late</workspace-tree>' };
      }
    `;

    const { context } = runSessionStart('startup', { stubTree: slowStub, env: { OMC_WORKSPACE_TREE: '1' } });

    expect(context).not.toContain('<workspace-tree>');
    expect(context).toContain('[STALE RUN] sibling advisory');
  }, 15_000);
});

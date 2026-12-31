import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'project-memory-posttool.mjs');
const tempDirs: string[] = [];
const SKIP_ENVIRONMENTS: Record<string, string>[] = [
  { DISABLE_OMC: '1' },
  { DISABLE_OMC: 'true' },
  { OMC_SKIP_HOOKS: 'project-memory-posttool' },
  { OMC_SKIP_HOOKS: ' keyword-detector , post-tool-use ' },
];
const RUN_CJS_PATH = join(process.cwd(), 'scripts', 'run.cjs');
const DIST_LEARNER_PATH = join(process.cwd(), 'dist', 'hooks', 'project-memory', 'learner.js');

function seededProjectMemory(root: string): string {
  return JSON.stringify({
    version: '1.0.0',
    lastScanned: Date.now(),
    projectRoot: root,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
  });
}

function runHook(
  env: Record<string, string>,
  input: Record<string, unknown> | string = {
    cwd: '',
    tool_name: 'Read',
    tool_input: { file_path: 'README.md' },
    tool_response: 'ok',
  },
) {
  const root = mkdtempSync(join(tmpdir(), 'project-memory-posttool-'));
  tempDirs.push(root);
  mkdirSync(join(root, '.git'));
  mkdirSync(join(root, '.omc'));
  mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
  const copiedScriptPath = join(root, 'scripts', 'project-memory-posttool.mjs');
  writeFileSync(copiedScriptPath, readFileSync(SCRIPT_PATH));
  // The hook imports its helpers from scripts/lib (stdin, off-record-gate and the modules those import).
  cpSync(join(process.cwd(), 'scripts', 'lib'), join(root, 'scripts', 'lib'), { recursive: true });
  const memoryPath = join(root, '.omc', 'project-memory.json');
  const memory = seededProjectMemory(root);
  writeFileSync(memoryPath, memory);
  const result = spawnSync(process.execPath, [copiedScriptPath], {
    cwd: root,
    encoding: 'utf8',
    input: typeof input === 'string'
      ? input
      : JSON.stringify({
          cwd: root,
          ...input,
        }),
    env: { ...process.env, DISABLE_OMC: '', OMC_SKIP_HOOKS: '', OMC_DEBUG: '1', ...env },
  });
  expect(result.status, result.stderr).toBe(0);
  return {
    output: JSON.parse(result.stdout),
    stderr: result.stderr,
    memory: readFileSync(memoryPath, 'utf8'),
    expectedMemory: memory,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('project-memory-posttool skip guards', () => {
  it.each(SKIP_ENVIRONMENTS)('does not touch project memory when disabled by %j', (env) => {
    const result = runHook(env);
    expect(result.output).toEqual({ continue: true });
    expect(result.stderr).toBe('');
    expect(result.memory).toBe(result.expectedMemory);
  });
});

describe('project-memory-posttool registration', () => {
  it('is registered only for the tools the learner reads from', () => {
    // learner.ts learns file paths from Read/Write/Edit, directories from Glob/Grep and hints from Bash output.
    const config = JSON.parse(readFileSync(join(process.cwd(), 'hooks', 'hooks.json'), 'utf-8')) as {
      hooks: Record<string, Array<{ matcher: string; hooks: Array<{ args?: string[] }> }>>;
    };
    const matchers = (config.hooks.PostToolUse ?? [])
      .filter((group) => group.hooks.some((hook) => (hook.args ?? []).some((arg) => arg.endsWith('project-memory-posttool.mjs'))))
      .map((group) => group.matcher);

    expect(matchers).toEqual(['Read|Write|Edit|Glob|Grep|Bash']);
  });
});

describe('project-memory-posttool response contract', () => {
  it('returns a bare continue response when runtime modules are unavailable', () => {
    const result = runHook({ OMC_DEBUG: '' });

    expect(result.output).toEqual({ continue: true });
  });

  it('returns a bare continue response when input parsing fails', () => {
    const result = runHook({ OMC_DEBUG: '' }, '{');

    expect(result.output).toEqual({ continue: true });
  });
});

describe('project-memory-posttool through run.cjs', () => {
  // The hook loads its learner from dist/, so a run without a build would
  // skip the write silently. On CI that absence must fail the test instead.
  const itWithDist = existsSync(DIST_LEARNER_PATH) || process.env.CI ? it : it.skip;

  function makeProject(): string {
    const root = mkdtempSync(join(tmpdir(), 'project-memory-posttool-run-'));
    tempDirs.push(root);
    const init = spawnSync('git', ['init', '-q'], { cwd: root, encoding: 'utf8' });
    expect(init.status, init.stderr).toBe(0);
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'app.ts'), 'export const app = 1;\n');
    mkdirSync(join(root, '.omc'));
    writeFileSync(join(root, '.omc', 'project-memory.json'), seededProjectMemory(root));
    return root;
  }

  function readPayload(root: string, sessionId = 'project-memory-posttool-run-cjs'): string {
    return JSON.stringify({
      session_id: sessionId,
      cwd: root,
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: join(root, 'src', 'app.ts') },
      tool_response: 'ok',
    });
  }

  function hotPathsAfter(root: string): Array<{ path: string; type: string }> {
    const memory = JSON.parse(readFileSync(join(root, '.omc', 'project-memory.json'), 'utf8')) as {
      hotPaths: Array<{ path: string; type: string }>;
    };
    return memory.hotPaths.map(({ path, type }) => ({ path, type }));
  }

  function runWrapped(root: string) {
    const home = mkdtempSync(join(tmpdir(), 'project-memory-posttool-home-'));
    tempDirs.push(home);
    const result = spawnSync(process.execPath, [RUN_CJS_PATH, SCRIPT_PATH], {
      cwd: root,
      encoding: 'utf8',
      input: readPayload(root),
      env: {
        ...process.env,
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_DEBUG: '1',
        HOME: home,
        CLAUDE_PLUGIN_ROOT: process.cwd(),
      },
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    return result;
  }

  function runDirect(root: string, env: Record<string, string> = {}, sessionId?: string) {
    const home = mkdtempSync(join(tmpdir(), 'project-memory-posttool-home-'));
    tempDirs.push(home);
    const result = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd: root,
      encoding: 'utf8',
      input: readPayload(root, sessionId),
      env: { ...process.env, DISABLE_OMC: '', OMC_SKIP_HOOKS: '', OMC_DEBUG: '1', HOME: home, ...env },
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    return result;
  }

  itWithDist('records a Read hot path through run.cjs the same way a direct run does', () => {
    expect(existsSync(DIST_LEARNER_PATH), 'dist/ is missing: run npx tsc -p tsconfig.build.json').toBe(true);

    const wrappedRoot = makeProject();
    const wrapped = runWrapped(wrappedRoot);
    expect(hotPathsAfter(wrappedRoot), wrapped.stderr).toEqual([{ path: 'src/app.ts', type: 'file' }]);

    const directRoot = makeProject();
    runDirect(directRoot);
    expect(hotPathsAfter(directRoot)).toEqual(hotPathsAfter(wrappedRoot));
  }, 60_000);

  // The switch and the marker of a session: OMC_JEV_LOG_DIR/off-record/<session id>, as setOffRecord writes it.
  function jevDirOf(): string {
    const dir = mkdtempSync(join(tmpdir(), 'project-memory-posttool-jev-'));
    tempDirs.push(dir);
    return dir;
  }

  itWithDist('does not record a hot path in a session switched off-record', () => {
    const root = makeProject();
    const logDir = jevDirOf();
    const sessionId = 'project-memory-posttool-off-record';
    mkdirSync(join(logDir, 'off-record'), { recursive: true });
    writeFileSync(join(logDir, 'off-record', sessionId), '');

    runDirect(root, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir }, sessionId);
    expect(hotPathsAfter(root)).toEqual([]);
  }, 60_000);

  itWithDist('control: records a hot path in a session with the switch on and no marker', () => {
    const root = makeProject();
    const logDir = jevDirOf();

    runDirect(root, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir }, 'project-memory-posttool-on-record');
    expect(hotPathsAfter(root)).toEqual([{ path: 'src/app.ts', type: 'file' }]);
  }, 60_000);

  itWithDist('does not record a hot path when the marker cannot be read', () => {
    const root = makeProject();
    // The state directory is a file, so the marker cannot be read: the session counts as off-record.
    const logFile = join(jevDirOf(), 'jev-is-a-file');
    writeFileSync(logFile, '');

    runDirect(root, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logFile }, 'project-memory-posttool-unreadable');
    expect(hotPathsAfter(root)).toEqual([]);
  }, 60_000);
});

describe('project-memory-posttool under OMC_MEMORY=1', () => {
  // The hook loads its learner from dist/, so a run without a build would skip the write silently. On CI that absence must fail.
  const itWithDist = existsSync(DIST_LEARNER_PATH) || process.env.CI ? it : it.skip;

  function gitIn(cwd: string, args: string[]): void {
    const result = spawnSync('git', ['-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
      cwd,
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
  }

  // A repository with one commit and its memory in <repo>/.omc. Returns the paths of the repository, its base and the home directory.
  function makeRepo(): { base: string; repo: string; home: string } {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'project-memory-posttool-worktree-')));
    tempDirs.push(base);
    const repo = join(base, 'repo');
    const home = join(base, 'home');
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(home);
    writeFileSync(join(repo, 'src', 'app.ts'), 'export const app = 1;\n');
    gitIn(repo, ['init', '-q']);
    gitIn(repo, ['add', '.']);
    gitIn(repo, ['commit', '-q', '-m', 'init']);
    mkdirSync(join(repo, '.omc'));
    writeFileSync(join(repo, '.omc', 'project-memory.json'), seededProjectMemory(repo));
    return { base, repo, home };
  }

  function addWorktree(repo: string, path: string, branch: string): void {
    mkdirSync(dirname(path), { recursive: true });
    gitIn(repo, ['worktree', 'add', '-q', path, '-b', branch]);
  }

  // One Read of filePath in a session whose directory is cwd.
  function readIn(cwd: string, filePath: string, home: string): void {
    const result = spawnSync(process.execPath, [SCRIPT_PATH], {
      cwd,
      encoding: 'utf8',
      input: JSON.stringify({
        session_id: 'project-memory-posttool-worktree',
        cwd,
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: filePath },
        tool_response: 'ok',
      }),
      env: { ...process.env, DISABLE_OMC: '', OMC_SKIP_HOOKS: '', OMC_DEBUG: '1', OMC_MEMORY: '1', HOME: home, USERPROFILE: home },
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
  }

  function hotPathsOf(repo: string): Array<{ path: string; type: string }> {
    const memory = JSON.parse(readFileSync(join(repo, '.omc', 'project-memory.json'), 'utf8')) as {
      hotPaths: Array<{ path: string; type: string }>;
    };
    return memory.hotPaths.map(({ path, type }) => ({ path, type }));
  }

  itWithDist('writes a Read from a linked worktree to the memory of the shared root, relative to that worktree, and not to the home directory', () => {
    const { base, repo, home } = makeRepo();
    const worktree = join(base, 'linked');
    addWorktree(repo, worktree, 'linked');

    readIn(worktree, join(worktree, 'src', 'app.ts'), home);

    expect(hotPathsOf(repo)).toEqual([{ path: 'src/app.ts', type: 'file' }]);
    expect(existsSync(join(worktree, '.omc', 'project-memory.json'))).toBe(false);
    expect(existsSync(join(home, '.omc', 'project-memory.json'))).toBe(false);
  }, 60_000);

  itWithDist.each(['.claude/worktrees/linked', '.omc/team/linked'])('keeps the path relative to a linked worktree at %s', (dir) => {
    const { repo, home } = makeRepo();
    const worktree = join(repo, dir);
    addWorktree(repo, worktree, 'linked');

    readIn(worktree, join(worktree, 'src', 'app.ts'), home);

    expect(hotPathsOf(repo)).toEqual([{ path: 'src/app.ts', type: 'file' }]);
  }, 60_000);

  itWithDist('records the same path read from two linked worktrees as one entry', () => {
    const { base, repo, home } = makeRepo();
    const first = join(base, 'first');
    const second = join(repo, '.claude', 'worktrees', 'second');
    addWorktree(repo, first, 'first');
    addWorktree(repo, second, 'second');

    readIn(first, join(first, 'src', 'app.ts'), home);
    readIn(second, join(second, 'src', 'app.ts'), home);

    expect(hotPathsOf(repo)).toEqual([{ path: 'src/app.ts', type: 'file' }]);
  }, 60_000);

  itWithDist('does not record a file of the shared root that is outside the session worktree', () => {
    const { base, repo, home } = makeRepo();
    const worktree = join(base, 'linked');
    addWorktree(repo, worktree, 'linked');

    readIn(worktree, join(repo, 'src', 'app.ts'), home);

    expect(hotPathsOf(repo)).toEqual([]);
  }, 60_000);

  itWithDist('records a Read through a symlinked worktree under the real path', () => {
    const { base, repo, home } = makeRepo();
    const worktree = join(base, 'linked');
    addWorktree(repo, worktree, 'linked');
    const link = join(base, 'link');
    symlinkSync(worktree, link, process.platform === 'win32' ? 'junction' : 'dir');

    readIn(link, join(link, 'src', 'app.ts'), home);

    expect(hotPathsOf(repo)).toEqual([{ path: 'src/app.ts', type: 'file' }]);
  }, 60_000);
});

describe('project-memory-posttool answer deadline', () => {
  // A plugin root whose learner takes delayMs and leaves a marker file when it is allowed to finish.
  function runSlowHook(delayMs: number, env: Record<string, string>, toolName: string) {
    const root = mkdtempSync(join(tmpdir(), 'project-memory-posttool-slow-'));
    tempDirs.push(root);
    for (const path of ['scripts/run.cjs', 'scripts/lib', 'scripts/project-memory-posttool.mjs', 'hooks/hooks.json']) {
      cpSync(join(process.cwd(), path), join(root, path), { recursive: true });
    }
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    mkdirSync(join(root, 'dist', 'hooks', 'project-memory'), { recursive: true });
    mkdirSync(join(root, 'dist', 'hooks', 'rules-injector'), { recursive: true });
    writeFileSync(join(root, 'dist', 'hooks', 'project-memory', 'learner.js'), [
      "import { writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'export async function learnFromToolOutput(_tool, _input, _response, projectRoot) {',
      `  await new Promise((resolve) => setTimeout(resolve, ${delayMs}));`,
      "  writeFileSync(join(projectRoot, 'learned'), '');",
      '}',
    ].join('\n'));
    writeFileSync(
      join(root, 'dist', 'hooks', 'rules-injector', 'finder.js'),
      'export function findProjectRoot(directory) { return directory; }',
    );
    const startedAt = Date.now();
    const result = spawnSync(process.execPath, [join(root, 'scripts', 'run.cjs'), join(root, 'scripts', 'project-memory-posttool.mjs')], {
      cwd: root,
      encoding: 'utf8',
      input: JSON.stringify({
        cwd: root,
        hook_event_name: 'PostToolUse',
        tool_name: toolName,
        tool_input: { file_path: join(root, 'package.json') },
        tool_response: 'ok',
      }),
      env: { ...process.env, DISABLE_OMC: '', OMC_SKIP_HOOKS: '', OMC_MEDIA_MEMORY: '', HOME: root, CLAUDE_PLUGIN_ROOT: root, ...env },
      timeout: 25_000,
    });
    const elapsed = Date.now() - startedAt;
    expect(result.error, result.error?.message).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return { output: JSON.parse(result.stdout), stderr: result.stderr, elapsed, learned: existsSync(join(root, 'learned')) };
  }

  it.each<[string, Record<string, string>, string]>([
    ['the media switch is off', {}, 'Read'],
    ['the media switch is on and the tool is not Read', { OMC_MEDIA_MEMORY: '1' }, 'Bash'],
  ])('answers continue after about 3 s when %s', (_case, env, toolName) => {
    const result = runSlowHook(20_000, env, toolName);

    expect(result.output, result.stderr).toEqual({ continue: true });
    expect(result.elapsed).toBeGreaterThanOrEqual(2900);
    expect(result.elapsed).toBeLessThan(8000);
    expect(result.learned).toBe(false);
  }, 30_000);

  it('keeps the full limit for a Read with the media switch on', () => {
    const result = runSlowHook(4000, { OMC_MEDIA_MEMORY: '1' }, 'Read');

    expect(result.output, result.stderr).toEqual({ continue: true });
    expect(result.learned, result.stderr).toBe(true);
  }, 30_000);
});

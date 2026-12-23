import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'scripts', 'figma-skills.mjs');
const ROUTER_DIR = join(REPO_ROOT, 'skills', 'figma');
const BUNDLED_LOCK = join(ROUTER_DIR, 'figma-skills.lock.json');
const ROUTER_BYTE_LIMIT = 3584;
// The 14 module names of the pinned upstream skills list.
const MODULES = [
  'figma-code-connect',
  'figma-create-new-file',
  'figma-design-to-code',
  'figma-generate-design',
  'figma-generate-diagram',
  'figma-generate-library',
  'figma-generative-plugins',
  'figma-implement-motion',
  'figma-shaders',
  'figma-swiftui',
  'figma-use',
  'figma-use-figjam',
  'figma-use-motion',
  'figma-use-slides',
];

function run(args: string[], env: NodeJS.ProcessEnv = cleanEnv()): { code: number | null; output: string; stdout: string } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}`, stdout: result.stdout };
}

// The caller's environment without GIT_* variables. A git hook exports GIT_DIR and GIT_INDEX_FILE, and a fixture must
// never act on that repository.
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  return { ...env, ...extra };
}

function git(cwd: string, args: string[]): string {
  const env = cleanEnv({
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  });
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

function makeUpstream(root: string, files: Record<string, string>): { repo: string; revision: string } {
  const repo = join(root, 'upstream');
  mkdirSync(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  commitFiles(repo, files);
  return { repo, revision: git(repo, ['rev-parse', 'HEAD']) };
}

function commitFiles(repo: string, files: Record<string, string>): void {
  writeFiles(repo, files);
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture']);
}

describe('scripts/figma-skills.mjs', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'figma-skills-test-'));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('fetch without the Figma terms flag exits 2 and leaves the destination empty', () => {
    const dest = join(root, 'dest');
    mkdirSync(dest);
    const result = run(['fetch', '--dest', dest]);
    expect(result.code).toBe(2);
    expect(result.output).toContain('figma.com/legal/developer-terms');
    expect(readdirSync(dest)).toEqual([]);
  });

  it('status reads the shipped lock and reports nothing fetched', () => {
    const result = run(['status', '--dest', join(root, 'dest')]);
    expect(result.code, result.output).toBe(0);
    expect(result.stdout.trim()).toBe('not fetched');
  });

  describe.skipIf(process.platform === 'win32')('against a local upstream fixture', () => {
    const USE_TEXT = '# figma-use fixture\n';
    const CONNECT_TEXT = '# figma-code-connect fixture\n';

    function lockFor(revision: string, repo: string, lockFile: string): void {
      const made = run([
        'lock', '--from', repo, '--repo', `file://${repo}`, '--revision', revision,
        '--skills', 'figma-use,figma-code-connect', '--out', lockFile,
      ]);
      expect(made.code, made.output).toBe(0);
    }

    it('fetch installs the pinned revision, and path and status report it', () => {
      const upstream = makeUpstream(root, {
        'skills/figma-use/SKILL.md': USE_TEXT,
        'skills/figma-code-connect/SKILL.md': CONNECT_TEXT,
      });
      const lockFile = join(root, 'lock.json');
      lockFor(upstream.revision, upstream.repo, lockFile);
      const dest = join(root, 'dest');

      const fetched = run(['fetch', '--accept-figma-terms', '--dest', dest, '--lock', lockFile]);
      expect(fetched.code, fetched.output).toBe(0);
      const installed = join(dest, upstream.revision, 'figma-use', 'SKILL.md');
      expect(readFileSync(installed, 'utf8')).toBe(USE_TEXT);

      const path = run(['path', 'figma-use', '--dest', dest, '--lock', lockFile]);
      expect(path.code, path.output).toBe(0);
      expect(path.stdout.trim()).toBe(installed);

      const status = run(['status', '--dest', dest, '--lock', lockFile]);
      expect(status.code).toBe(0);
      expect(status.stdout).toContain(`fetched ${upstream.revision}`);
      expect(status.stdout).toContain('figma-code-connect');
    });

    it('fetch rejects bytes that differ from the lock and writes nothing', () => {
      const upstream = makeUpstream(root, {
        'skills/figma-use/SKILL.md': USE_TEXT,
        'skills/figma-code-connect/SKILL.md': CONNECT_TEXT,
      });
      const lockFile = join(root, 'lock.json');
      lockFor(upstream.revision, upstream.repo, lockFile);

      // Upstream changes one byte in a new revision; the lock still pins the old hashes.
      commitFiles(upstream.repo, { 'skills/figma-use/SKILL.md': '# figma-use changed\n' });
      const changed = git(upstream.repo, ['rev-parse', 'HEAD']);
      const lock = JSON.parse(readFileSync(lockFile, 'utf8')) as { revision: string };
      lock.revision = changed;
      writeFileSync(lockFile, JSON.stringify(lock, null, 2));

      const dest = join(root, 'dest');
      const result = run(['fetch', '--accept-figma-terms', '--dest', dest, '--lock', lockFile]);
      expect(result.code).toBe(1);
      expect(result.output).toContain('sha256 mismatch');
      expect(existsSync(dest) ? readdirSync(dest) : []).toEqual([]);
    });

    it('status and path report nothing fetched before a fetch', () => {
      const upstream = makeUpstream(root, {
        'skills/figma-use/SKILL.md': USE_TEXT,
        'skills/figma-code-connect/SKILL.md': CONNECT_TEXT,
      });
      const lockFile = join(root, 'lock.json');
      lockFor(upstream.revision, upstream.repo, lockFile);
      const dest = join(root, 'dest');

      const status = run(['status', '--dest', dest, '--lock', lockFile]);
      expect(status.code).toBe(0);
      expect(status.stdout.trim()).toBe('not fetched');
      expect(run(['path', 'figma-use', '--dest', dest, '--lock', lockFile]).code).toBe(1);
    });

    it('path refuses names outside the lock', () => {
      const upstream = makeUpstream(root, {
        'skills/figma-use/SKILL.md': USE_TEXT,
        'skills/figma-code-connect/SKILL.md': CONNECT_TEXT,
      });
      const lockFile = join(root, 'lock.json');
      lockFor(upstream.revision, upstream.repo, lockFile);
      const dest = join(root, 'dest');
      run(['fetch', '--accept-figma-terms', '--dest', dest, '--lock', lockFile]);

      expect(run(['path', '../figma-use', '--dest', dest, '--lock', lockFile]).code).toBe(1);
      expect(run(['path', 'figma-missing', '--dest', dest, '--lock', lockFile]).code).toBe(1);
    });

    it('an installed file that no longer matches the lock is not reported as fetched', () => {
      const upstream = makeUpstream(root, {
        'skills/figma-use/SKILL.md': USE_TEXT,
        'skills/figma-code-connect/SKILL.md': CONNECT_TEXT,
      });
      const lockFile = join(root, 'lock.json');
      lockFor(upstream.revision, upstream.repo, lockFile);
      const dest = join(root, 'dest');
      expect(run(['fetch', '--accept-figma-terms', '--dest', dest, '--lock', lockFile]).code).toBe(0);

      writeFileSync(join(dest, upstream.revision, 'figma-use', 'SKILL.md'), '# edited after fetch\n');
      const status = run(['status', '--dest', dest, '--lock', lockFile]);
      expect(status.code).toBe(0);
      expect(status.stdout.trim()).toBe('not fetched');
      expect(run(['path', 'figma-use', '--dest', dest, '--lock', lockFile]).code).toBe(1);
    });

    it('a second fetch replaces an existing install', () => {
      const upstream = makeUpstream(root, {
        'skills/figma-use/SKILL.md': USE_TEXT,
        'skills/figma-code-connect/SKILL.md': CONNECT_TEXT,
      });
      const lockFile = join(root, 'lock.json');
      lockFor(upstream.revision, upstream.repo, lockFile);
      const dest = join(root, 'dest');
      const fetch = ['fetch', '--accept-figma-terms', '--dest', dest, '--lock', lockFile];
      expect(run(fetch).code).toBe(0);
      const installed = join(dest, upstream.revision, 'figma-use', 'SKILL.md');
      writeFileSync(installed, '# edited after fetch\n');
      const again = run(fetch);
      expect(again.code, again.output).toBe(0);
      expect(readFileSync(installed, 'utf8')).toBe(USE_TEXT);
      const status = run(['status', '--dest', dest, '--lock', lockFile]);
      expect(status.stdout).toContain(`fetched ${upstream.revision}`);
      expect(readFileSync(join(dest, upstream.revision, 'figma-use', 'SKILL.md'), 'utf8')).toBe(USE_TEXT);
    });

    it('path and status use the plugin data directory when --dest is absent', () => {
      const upstream = makeUpstream(root, {
        'skills/figma-use/SKILL.md': USE_TEXT,
        'skills/figma-code-connect/SKILL.md': CONNECT_TEXT,
      });
      const lockFile = join(root, 'lock.json');
      lockFor(upstream.revision, upstream.repo, lockFile);
      const data = join(root, 'plugin-data');
      const env = cleanEnv({ CLAUDE_PLUGIN_DATA: data });
      const fetched = run(['fetch', '--accept-figma-terms', '--lock', lockFile], env);
      expect(fetched.code, fetched.output).toBe(0);
      const path = run(['path', 'figma-use', '--lock', lockFile], env);
      expect(path.code, path.output).toBe(0);
      expect(path.stdout.trim()).toBe(join(data, 'figma-skills', upstream.revision, 'figma-use', 'SKILL.md'));
    });

    it('fetch and path fall back to the home plugin data directory without CLAUDE_PLUGIN_DATA', () => {
      const upstream = makeUpstream(root, {
        'skills/figma-use/SKILL.md': USE_TEXT,
        'skills/figma-code-connect/SKILL.md': CONNECT_TEXT,
      });
      const lockFile = join(root, 'lock.json');
      lockFor(upstream.revision, upstream.repo, lockFile);
      const home = join(root, 'home');
      mkdirSync(home);
      const env = cleanEnv({ HOME: home, USERPROFILE: home });
      delete env.CLAUDE_PLUGIN_DATA;
      delete env.CLAUDE_CONFIG_DIR;
      const fetched = run(['fetch', '--accept-figma-terms', '--lock', lockFile], env);
      expect(fetched.code, fetched.output).toBe(0);
      const installed = join(home, '.claude', 'plugins', 'data', 'oh-my-claudecode-omc', 'figma-skills', upstream.revision, 'figma-use', 'SKILL.md');
      expect(readFileSync(installed, 'utf8')).toBe(USE_TEXT);
      const path = run(['path', 'figma-use', '--lock', lockFile], env);
      expect(path.code, path.output).toBe(0);
      expect(path.stdout.trim()).toBe(installed);
    });

    it('fetch and path follow CLAUDE_CONFIG_DIR for the home plugin data directory', () => {
      const upstream = makeUpstream(root, {
        'skills/figma-use/SKILL.md': USE_TEXT,
        'skills/figma-code-connect/SKILL.md': CONNECT_TEXT,
      });
      const lockFile = join(root, 'lock.json');
      lockFor(upstream.revision, upstream.repo, lockFile);
      const home = join(root, 'home');
      const configDir = join(root, 'claude-work');
      mkdirSync(home);
      const env = cleanEnv({ HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: configDir });
      delete env.CLAUDE_PLUGIN_DATA;
      const fetched = run(['fetch', '--accept-figma-terms', '--lock', lockFile], env);
      expect(fetched.code, fetched.output).toBe(0);
      const installed = join(configDir, 'plugins', 'data', 'oh-my-claudecode-omc', 'figma-skills', upstream.revision, 'figma-use', 'SKILL.md');
      expect(readFileSync(installed, 'utf8')).toBe(USE_TEXT);
      expect(existsSync(join(home, '.claude'))).toBe(false);
      const path = run(['path', 'figma-use', '--lock', lockFile], env);
      expect(path.code, path.output).toBe(0);
      expect(path.stdout.trim()).toBe(installed);
    });

    it('an empty --dest is a usage error', () => {
      const upstream = makeUpstream(root, {
        'skills/figma-use/SKILL.md': USE_TEXT,
        'skills/figma-code-connect/SKILL.md': CONNECT_TEXT,
      });
      const lockFile = join(root, 'lock.json');
      lockFor(upstream.revision, upstream.repo, lockFile);
      expect(run(['path', 'figma-use', '--dest', '', '--lock', lockFile]).code).toBe(2);
    });

    it('fetch ignores inherited GIT_* variables and writes into no repository they name', () => {
      const outer = join(root, 'outer');
      mkdirSync(outer);
      git(outer, ['init', '-q']);
      writeFiles(outer, { 'README.md': 'outer\n' });
      git(outer, ['add', '-A']);
      git(outer, ['commit', '-q', '-m', 'outer']);
      const gitDir = join(outer, '.git');
      const objects = () => git(outer, ['--git-dir', gitDir, 'cat-file', '--batch-all-objects', '--batch-check']);
      const indexBefore = readFileSync(join(gitDir, 'index'));
      const objectsBefore = objects();
      const upstream = makeUpstream(root, {
        'skills/figma-use/SKILL.md': USE_TEXT,
        'skills/figma-code-connect/SKILL.md': CONNECT_TEXT,
      });
      const lockFile = join(root, 'lock.json');
      lockFor(upstream.revision, upstream.repo, lockFile);
      const env = cleanEnv({
        GIT_DIR: gitDir,
        GIT_INDEX_FILE: join(gitDir, 'index'),
        GIT_OBJECT_DIRECTORY: join(gitDir, 'objects'),
      });
      const fetched = run(['fetch', '--accept-figma-terms', '--dest', join(root, 'dest'), '--lock', lockFile], env);
      expect(fetched.code, fetched.output).toBe(0);
      expect(existsSync(join(gitDir, 'FETCH_HEAD'))).toBe(false);
      expect(readFileSync(join(gitDir, 'index'))).toEqual(indexBefore);
      expect(objects()).toBe(objectsBefore);
    });

    it('lock refuses a module directory that is not in the upstream checkout', () => {
      const upstream = makeUpstream(root, { 'skills/figma-use/SKILL.md': USE_TEXT });
      const result = run([
        'lock', '--from', upstream.repo, '--repo', `file://${upstream.repo}`, '--revision', upstream.revision,
        '--skills', 'figma-missing', '--out', join(root, 'lock.json'),
      ]);
      expect(result.code).toBe(1);
    });
  });

  it('skills/figma holds only the router and the lock file', () => {
    expect(readdirSync(ROUTER_DIR).sort()).toEqual(['SKILL.md', 'figma-skills.lock.json']);
  });

  it('the router is manual-only, under its size limit, and names every module', () => {
    const text = readFileSync(join(ROUTER_DIR, 'SKILL.md'), 'utf8');
    const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
    expect(frontmatter).toMatch(/^disable-model-invocation:\s*true\s*$/m);
    expect(statSync(join(ROUTER_DIR, 'SKILL.md')).size).toBeLessThan(ROUTER_BYTE_LIMIT);
    for (const module of MODULES) {
      expect(text, `${module} in the router tables`).toContain(`\`${module}\``);
    }
  });

  it('the bundled lock pins the 14 modules to one upstream revision with a hash per file', () => {
    const lock = JSON.parse(readFileSync(BUNDLED_LOCK, 'utf8')) as {
      repository: string;
      revision: string;
      skills: string[];
      files: Array<{ path: string; sha256: string }>;
    };
    expect(lock.repository).toBe('https://github.com/figma/mcp-server-guide.git');
    expect(lock.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(lock.skills).toEqual(MODULES);
    for (const file of lock.files) {
      expect(file.sha256, file.path).toMatch(/^[0-9a-f]{64}$/);
      expect(MODULES).toContain(file.path.split('/')[0]);
    }
    for (const module of MODULES) {
      expect(lock.files.some((file) => file.path === `${module}/SKILL.md`), `${module}/SKILL.md`).toBe(true);
    }
  });
});

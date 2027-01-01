import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const PLUGIN_HOOK = join(REPO_ROOT, 'scripts', 'code-simplifier.mjs');
const TEMPLATE_HOOK = join(REPO_ROOT, 'templates', 'hooks', 'code-simplifier.mjs');
const STATE_ROOT_URL = pathToFileURL(join(REPO_ROOT, 'scripts', 'lib', 'state-root.mjs')).href;
const MARKER = 'code-simplifier-triggered.marker';
const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'author@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'author@example.com',
};

interface Sandbox {
  root: string;
  home: string;
  repo: string;
  omcHome: string;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// A repository with one committed file that is modified, and a global config that enables the simplifier.
function sandbox(): Sandbox {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-simplifier-link-')));
  roots.push(root);
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const omcHome = join(root, 'omc-home');
  mkdirSync(home);
  mkdirSync(repo);
  mkdirSync(omcHome);
  writeFileSync(join(omcHome, 'config.json'), JSON.stringify({ codeSimplifier: { enabled: true } }));

  const git = (args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: repo,
      env: { ...process.env, ...GIT_IDENTITY },
      stdio: 'ignore',
    });
  git(['init', '--quiet']);
  writeFileSync(join(repo, 'a.ts'), 'const a = 1;\n');
  git(['add', 'a.ts']);
  git(['commit', '--quiet', '-m', 'init']);
  writeFileSync(join(repo, 'a.ts'), 'const a = 2;\n');
  return { root, home, repo, omcHome };
}

function hookEnv(box: Sandbox): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: box.home,
    USERPROFILE: box.home,
    OMC_HOME: box.omcHome,
  };
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.OMC_STATE_DIR;
  delete env.OMC_STOP_PRIMARY;
  delete env.OMC_STOP_DISPATCH_CHILD;
  return env;
}

// The state directory the hook writes to, resolved by the same module and environment that the hook uses.
function stateDirOf(box: Sandbox): string {
  const script = `const { resolveOmcStateRoot } = await import(${JSON.stringify(STATE_ROOT_URL)});\n`
    + `process.stdout.write(await resolveOmcStateRoot(${JSON.stringify(box.repo)}));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: box.repo,
    env: hookEnv(box),
    encoding: 'utf-8',
  });
  expect(result.status).toBe(0);
  return join(result.stdout, 'state');
}

// The installed layout: the template beside a hooks/lib folder, which the installer fills from scripts/lib.
function stageInstalledHook(box: Sandbox): string {
  const hooksDir = join(box.root, 'hooks');
  mkdirSync(hooksDir);
  cpSync(join(REPO_ROOT, 'scripts', 'lib'), join(hooksDir, 'lib'), { recursive: true });
  cpSync(TEMPLATE_HOOK, join(hooksDir, 'code-simplifier.mjs'));
  return join(hooksDir, 'code-simplifier.mjs');
}

function runHook(box: Sandbox, hookPath: string) {
  return spawnSync(process.execPath, [hookPath], {
    cwd: box.repo,
    input: JSON.stringify({ session_id: 'sess-simplifier', cwd: box.repo, hook_event_name: 'Stop' }),
    encoding: 'utf-8',
    env: hookEnv(box),
  });
}

describe.skipIf(process.platform === 'win32')('code-simplifier marker path that is a link', () => {
  it.each<[string, (box: Sandbox) => string]>([
    ['plugin script', () => PLUGIN_HOOK],
    ['installed template', stageInstalledHook],
  ])('does not write the marker through a dangling link, and the Stop ends without a block (%s)', (_label, hookFor) => {
    const box = sandbox();
    const stateDir = stateDirOf(box);
    mkdirSync(stateDir, { recursive: true });
    const target = join(box.root, 'outside-marker.txt');
    symlinkSync(target, join(stateDir, MARKER));

    const result = runHook(box, hookFor(box));
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ continue: true });
    expect(existsSync(target)).toBe(false);
  });
});

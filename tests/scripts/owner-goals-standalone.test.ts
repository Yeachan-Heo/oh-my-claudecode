import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const INSTALLER = join(REPO, 'src', 'installer', 'index.ts');
const LIB = join(REPO, 'scripts', 'lib');
const SKILL = join(REPO, 'skills', 'owner-goals');
const SCRIPTS = ['export-owner-prompts.mjs', 'request-ledger.mjs', 'save-goals.mjs'];

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'owner-goals-standalone-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// The helpers the installer copies beside a standalone skill into <config>/scripts/lib.
function provisionedHelpers(): string[] {
  const block = readFileSync(INSTALLER, 'utf8').match(/const STANDALONE_SKILL_SCRIPT_LIB_FILES = \[([\s\S]*?)\] as const;/)?.[1];
  expect(block).toBeDefined();
  return [...block!.matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

// The scripts/lib files the owner-goals scripts import, followed through the relative imports of those files.
function requiredHelpers(): Set<string> {
  const pending: string[] = [];
  for (const dir of [join(SKILL, 'scripts'), join(SKILL, 'scripts', 'lib')]) {
    for (const name of readdirSync(dir).filter((file) => file.endsWith('.mjs'))) {
      const source = readFileSync(join(dir, name), 'utf8');
      for (const match of source.matchAll(/from '(?:\.\.\/)+scripts\/lib\/([^']+)'/g)) pending.push(match[1]);
    }
  }
  const required = new Set<string>();
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (required.has(name)) continue;
    required.add(name);
    for (const match of readFileSync(join(LIB, name), 'utf8').matchAll(/from ['"]\.\/([^'"]+)['"]/g)) pending.push(match[1]);
  }
  return required;
}

// A config dir laid out like a standalone install: the skill under skills/, its shared helpers under scripts/lib/.
function standaloneConfig(): string {
  const config = join(root, 'config');
  cpSync(SKILL, join(config, 'skills', 'owner-goals'), { recursive: true });
  mkdirSync(join(config, 'scripts', 'lib'), { recursive: true });
  for (const name of provisionedHelpers()) cpSync(join(LIB, name), join(config, 'scripts', 'lib', name));
  return config;
}

function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CLAUDE_PLUGIN_ROOT;
  return env;
}

describe('owner-goals in a standalone install', () => {
  it('provisions every scripts/lib helper the owner-goals scripts reach', () => {
    const provisioned = new Set(provisionedHelpers());
    const missing = [...requiredHelpers()].filter((name) => !provisioned.has(name));
    expect(missing).toEqual([]);
  });

  it('loads the owner-goals scripts from <config>/skills/owner-goals/scripts', () => {
    const config = standaloneConfig();
    const probe = SCRIPTS.map((name) => `await import(${JSON.stringify(pathToFileURL(join(config, 'skills', 'owner-goals', 'scripts', name)).href)});`).join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', cwd: root, env: childEnv() });
    expect(result.status, result.stderr).toBe(0);
  });

  it('names a project the way the built module does: a git repository with an origin, a workspace marker, and OMC_DISABLE_MULTIREPO', async () => {
    const config = standaloneConfig();
    const stateRoot = pathToFileURL(join(config, 'scripts', 'lib', 'state-root.mjs')).href;
    const built = (await import(pathToFileURL(join(REPO, 'dist', 'lib', 'worktree-paths.js')).href)) as {
      getProjectIdentifier: (worktreeRoot?: string, env?: NodeJS.ProcessEnv) => string;
    };
    const repo = join(root, 'repo-x');
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://example.test/repo-x.git']);
    const workspace = join(root, 'workspace-a');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, '.omc-workspace'), '{"id":"proj-a"}');
    const cases: Array<[string, Record<string, string>]> = [
      [repo, {}],
      [workspace, {}],
      [repo, { OMC_DISABLE_MULTIREPO: '1' }],
    ];
    for (const [dir, env] of cases) {
      const probe = `const { projectIdentifierOf } = await import(${JSON.stringify(stateRoot)});\nconsole.log(await projectIdentifierOf(${JSON.stringify(dir)}, ${JSON.stringify(env)}));`;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', cwd: root, env: childEnv() });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim(), dir).toBe(built.getProjectIdentifier(dir, env));
    }
  });
});

describe('projectIdentifierOf in a plugin checkout without CLAUDE_PLUGIN_ROOT', () => {
  it('takes the built module from the checkout, so a marker with a byte-order mark names the same project', async () => {
    const workspace = join(root, 'workspace-b');
    mkdirSync(workspace, { recursive: true });
    // The built module trims the byte-order mark before it parses the marker; the inline copy could not parse it.
    writeFileSync(join(workspace, '.omc-workspace'), '\uFEFF{"id":"proj-b"}');
    const built = (await import(pathToFileURL(join(REPO, 'dist', 'lib', 'worktree-paths.js')).href)) as {
      getProjectIdentifier: (worktreeRoot?: string, env?: NodeJS.ProcessEnv) => string;
    };
    const probe = `const { projectIdentifierOf } = await import(${JSON.stringify(pathToFileURL(join(LIB, 'state-root.mjs')).href)});\nconsole.log(await projectIdentifierOf(${JSON.stringify(workspace)}));`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', cwd: root, env: childEnv() });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(built.getProjectIdentifier(workspace, childEnv()));
  });
});

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { repoMapTool } from '../tools/repo-map-tools.js';

const SCRIPTS_DIR = fileURLToPath(new URL('../../scripts/', import.meta.url));
const roots: string[] = [];

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const FILES: Record<string, string> = {
  'a.ts': 'export function parse(x: string): number {\n  return x.length;\n}\n',
  'b.ts': 'import { parse } from "./a";\n\nparse("1");\n',
  'c.ts': 'import { parse } from "./a";\n\nparse("2");\n',
};

// Sixty files with fifteen definitions each: a map larger than the context budget leaves room for.
const WIDE_FILES: Record<string, string> = Object.fromEntries(
  Array.from({ length: 60 }, (_, file) => [
    `w${file}.ts`,
    Array.from({ length: 15 }, (_, def) => `export function wide${file}x${def}(v: number): number {\n  return v + ${def};\n}\n`).join('\n'),
  ]),
);

// Six files with six definitions each: far more than a 60-token map holds.
const MANY_FILES: Record<string, string> = Object.fromEntries(
  Array.from({ length: 6 }, (_, file) => [
    `m${file}.ts`,
    Array.from({ length: 6 }, (_, def) => `export function fn${file}x${def}(v: number): number {\n  return v + ${def};\n}\n`).join('\n'),
  ]),
);

interface Fixture {
  root: string;
  workspace: string;
  stateDir: string;
}

async function waitFor(check: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for the background child');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// bridge/repo-map-refresh.cjs is a stub bundle that writes the directory it maps to `marker` and removes its lock argument;
// node_modules holds @ast-grep/napi, which the bundle leaves external, so the refresh starts as it does in an installed plugin.
function installRefreshStub(root: string, marker: string): void {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  mkdirSync(join(root, 'bridge'), { recursive: true });
  writeFileSync(
    join(root, 'bridge', 'repo-map-refresh.cjs'),
    `const fs = require('node:fs');\n`
      + `fs.writeFileSync(${JSON.stringify(marker)}, process.argv[2]);\n`
      + `try { fs.unlinkSync(process.argv[3]); } catch { /* already gone */ }\n`,
  );
  const napi = join(root, 'node_modules', '@ast-grep', 'napi');
  mkdirSync(napi, { recursive: true });
  writeFileSync(join(napi, 'package.json'), JSON.stringify({ name: '@ast-grep/napi', main: 'index.js' }));
  writeFileSync(join(napi, 'index.js'), 'module.exports = {};\n');
}

// The cache is written by repo_map itself, so the hook reads the file the tool writes.
async function fixture(withCache: boolean, files: Record<string, string> = FILES): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'omc-repo-map-start-'));
  roots.push(root);
  const workspace = join(root, 'work');
  const stateDir = join(root, 'omc-state');
  mkdirSync(workspace, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: workspace, stdio: 'ignore' });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(workspace, name), content);
  if (withCache) {
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = stateDir;
    try {
      await repoMapTool.handler({ path: workspace });
    } finally {
      if (previous === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previous;
    }
  }
  return { root, workspace, stateDir };
}

// `omit` names files of the copied scripts/lib that the run must not have: a plugin copy that lacks them.
function runSessionStart(
  source: string,
  fixture: Fixture,
  env: Record<string, string> = {},
  omit: string[] = [],
): string {
  return (sessionStartOutput(source, fixture, env, omit).hookSpecificOutput?.additionalContext ?? '') as string;
}

// The whole hook output: `systemMessage` is the user-visible channel, `hookSpecificOutput` the model's context.
function sessionStartOutput(
  source: string,
  { root, workspace, stateDir }: Fixture,
  env: Record<string, string> = {},
  omit: string[] = [],
): { systemMessage?: string; hookSpecificOutput?: { additionalContext?: string } } {
  const scripts = join(root, 'scripts');
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  cpSync(SCRIPTS_DIR, scripts, { recursive: true });
  for (const name of omit) rmSync(join(scripts, 'lib', name), { force: true });
  const result = spawnSync(process.execPath, [join(scripts, 'session-start.mjs')], {
    cwd: workspace,
    input: JSON.stringify({ hook_event_name: 'SessionStart', source, session_id: 'repo-map-session', cwd: workspace }),
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      XDG_CONFIG_HOME: join(home, '.config'),
      OMC_STATE_DIR: stateDir,
      OMC_DISABLE_MULTIREPO: '1',
      OMC_NOTIFY: '0',
      OMC_HOOK_BACKGROUND_CHILD: '1',
      npm_config_prefix: join(root, 'npm-prefix'),
      ...env,
    },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim());
}

function repoMapBlock(context: string): string | undefined {
  return /<repo-map>[\s\S]*?<\/repo-map>/.exec(context)?.[0];
}

describe('repo map in the SessionStart context', () => {
  it('adds the cached map on startup when OMC_REPO_MAP_START=1', async () => {
    const built = await fixture(true);

    const block = repoMapBlock(runSessionStart('startup', built, { OMC_REPO_MAP_START: '1' }));

    expect(block).toBeDefined();
    expect(block).toContain('a.ts');
    expect(block!.length).toBeLessThanOrEqual(4200);
  }, 20_000);

  it('adds no map on a session without a cache', async () => {
    const bare = await fixture(false);

    const context = runSessionStart('startup', bare, { OMC_REPO_MAP_START: '1' });

    expect(context).not.toContain('<repo-map>');
  }, 20_000);

  it('adds no map when the switch is off', async () => {
    const built = await fixture(true);

    const context = runSessionStart('startup', built);

    expect(context).not.toContain('<repo-map>');
  }, 20_000);

  it('cuts the map to OMC_REPO_MAP_START_TOKENS, at a whole line', async () => {
    const built = await fixture(true, MANY_FILES);

    const full = repoMapBlock(runSessionStart('startup', built, { OMC_REPO_MAP_START: '1' }));
    const cut = repoMapBlock(runSessionStart('startup', built, {
      OMC_REPO_MAP_START: '1',
      OMC_REPO_MAP_START_TOKENS: '60',
    }));

    const defLines = (block: string) => block.split('\n').filter((line) => /^ {2}L\d+ /.test(line)).length;
    expect(full).toBeDefined();
    expect(cut).toBeDefined();
    expect(cut!.length).toBeLessThanOrEqual(60 * 4 + 40);
    expect(defLines(cut!)).toBeGreaterThan(0);
    expect(defLines(cut!)).toBeLessThan(defLines(full!));
    for (const line of cut!.split('\n').slice(1, -1)) expect(line).toMatch(/^(\S.*:| {2}L\d+ .+)$/);
  }, 30_000);

  it('starts with the switch off even when the block modules are missing from the plugin copy', async () => {
    const built = await fixture(true);

    const context = runSessionStart('startup', built, {}, ['repo-map-start.mjs', 'repo-map-core.mjs']);

    expect(context).not.toContain('<repo-map>');
  }, 20_000);

  it('keeps the rest of the start context when the block modules are missing with the switch on', async () => {
    const bare = await fixture(false);
    mkdirSync(join(bare.workspace, '.omc'), { recursive: true });
    writeFileSync(join(bare.workspace, '.omc', 'notepad.md'), '## Priority Context\n\nkeep the release note\n');

    // OMC_STATE_DIR is unset so the notepad sits in the workspace's own .omc folder.
    const context = runSessionStart('startup', bare, { OMC_REPO_MAP_START: '1', OMC_STATE_DIR: '' }, ['repo-map-start.mjs', 'repo-map-core.mjs']);

    expect(context).toContain('keep the release note');
    expect(context).not.toContain('<repo-map>');
  }, 20_000);

  it('tells the user, in the system message with the install command, that the refresh is off, and only once', async () => {
    const built = await fixture(false);

    const first = sessionStartOutput('startup', built, { OMC_REPO_MAP_START: '1' });
    const second = sessionStartOutput('startup', built, { OMC_REPO_MAP_START: '1' });

    const shown = `system message: ${first.systemMessage}`;
    expect(first.systemMessage ?? '', shown).toContain('The repo map refresh is off');
    expect(first.systemMessage ?? '', shown).toContain(`cd "${built.root}" && npm install`);
    expect(first.hookSpecificOutput?.additionalContext ?? '').not.toContain('The repo map refresh is off');
    expect(second.systemMessage ?? '').not.toContain('The repo map refresh is off');
  }, 20_000);

  it('says nothing about the refresh when the plugin resolves its dependencies', async () => {
    const built = await fixture(false);
    installRefreshStub(built.root, join(built.root, 'refreshed.txt'));

    const output = sessionStartOutput('startup', built, { OMC_REPO_MAP_START: '1' });

    expect(output.systemMessage ?? '').not.toContain('The repo map refresh is off');
    expect(output.hookSpecificOutput?.additionalContext ?? '').not.toContain('The repo map refresh is off');
  }, 20_000);

  it('refreshes the cache in a detached child when the switch is on', async () => {
    const built = await fixture(false);
    const marker = join(built.root, 'refreshed.txt');
    installRefreshStub(built.root, marker);

    runSessionStart('startup', built, { OMC_REPO_MAP_START: '1', OMC_HOOK_BACKGROUND_CHILD: '' });

    await waitFor(() => existsSync(marker), 20_000);
    expect(readFileSync(marker, 'utf8')).toBe(built.workspace);
  }, 30_000);

  it('keeps the context within 9800 characters with OMC_REPO_MAP_START_TOKENS=4096 and a large notepad', async () => {
    const built = await fixture(false, WIDE_FILES);
    mkdirSync(join(built.workspace, '.omc'), { recursive: true });
    writeFileSync(
      join(built.workspace, '.omc', 'notepad.md'),
      `## Priority Context\n${'- keep this priority line of the release notes\n'.repeat(90)}`,
    );
    // Without OMC_STATE_DIR the map cache sits in the workspace's .omc folder, where the notepad is read from.
    const previous = process.env.OMC_STATE_DIR;
    delete process.env.OMC_STATE_DIR;
    try {
      await repoMapTool.handler({ path: built.workspace });
    } finally {
      if (previous !== undefined) process.env.OMC_STATE_DIR = previous;
    }

    const context = runSessionStart('startup', built, {
      OMC_REPO_MAP_START: '1',
      OMC_REPO_MAP_START_TOKENS: '4096',
      OMC_STATE_DIR: '',
    });

    expect(context.length).toBeLessThanOrEqual(9800);
    expect(context).toContain('keep this priority line');
    expect(repoMapBlock(context)).toBeDefined();
  }, 60_000);

  it('starts no refresh child when the switch is off', async () => {
    const built = await fixture(false);
    const marker = join(built.root, 'refreshed.txt');
    installRefreshStub(built.root, marker);

    runSessionStart('startup', built, { OMC_HOOK_BACKGROUND_CHILD: '' });
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    expect(existsSync(marker)).toBe(false);
  }, 20_000);
});

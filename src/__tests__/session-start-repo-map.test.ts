import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

interface Fixture {
  root: string;
  workspace: string;
  stateDir: string;
}

// The cache is written by repo_map itself, so the hook reads the file the tool writes.
async function fixture(withCache: boolean): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'omc-repo-map-start-'));
  roots.push(root);
  const workspace = join(root, 'work');
  const stateDir = join(root, 'omc-state');
  mkdirSync(workspace, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: workspace, stdio: 'ignore' });
  for (const [name, content] of Object.entries(FILES)) writeFileSync(join(workspace, name), content);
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

function runSessionStart(source: string, { root, workspace, stateDir }: Fixture, env: Record<string, string> = {}): string {
  const scripts = join(root, 'scripts');
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  cpSync(SCRIPTS_DIR, scripts, { recursive: true });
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
      ...env,
    },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout.trim());
  return (output.hookSpecificOutput?.additionalContext ?? '') as string;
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

  it('cuts the map to OMC_REPO_MAP_START_TOKENS', async () => {
    const built = await fixture(true);

    const block = repoMapBlock(runSessionStart('startup', built, {
      OMC_REPO_MAP_START: '1',
      OMC_REPO_MAP_START_TOKENS: '60',
    }));

    expect(block).toBeDefined();
    expect(block!.length).toBeLessThanOrEqual(60 * 4 + 40);
  }, 20_000);
});

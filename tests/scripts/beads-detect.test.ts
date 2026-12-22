// Tests of scripts/lib/beads-detect.mjs and of its SessionStart wiring in scripts/session-start.mjs. The hint is off unless
// OMC_BEADS_DETECT=1, and it is shown only when the working directory or the git root has a .beads directory. The
// integration cases run the hook in a child process with HOME and the config directory in a temporary directory. Their
// repository is a git repository, so the hook takes its workspace path (a .git marker), as it does in a real repository.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { beadsDetectMessage } from '../../scripts/lib/beads-detect.mjs';
import { compactPluginSkillPayload } from '../../src/installer/index.js';

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const SESSION_START = join(REPO_ROOT, 'scripts', 'session-start.mjs');
const BEADS_HINT_LIMIT_BYTES = 800;
const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `omc-beads-detect-${prefix}-`));
  created.push(dir);
  return dir;
}

function repoWithBeads(prefix: string): string {
  const dir = tempDir(prefix);
  mkdirSync(join(dir, '.beads'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

function repoWithAdvisories(prefix: string): string {
  const dir = repoWithBeads(prefix);
  const omc = join(dir, '.omc');
  const wiki = join(omc, 'wiki');
  mkdirSync(wiki, { recursive: true });
  writeFileSync(join(wiki, 'setup-notes.md'), '---\ntitle: Setup notes\ncategory: setup\n---\n\nBuild with pnpm.\n');
  writeFileSync(join(wiki, 'index.md'), '# Wiki Index\n\n## setup\n\n- [Setup notes](setup-notes.md) - Build with pnpm.\n');
  const now = Date.now();
  writeFileSync(join(omc, 'project-memory.json'), JSON.stringify({
    version: '1.0.0',
    projectRoot: dir,
    lastScanned: now,
    createdAt: now,
    updatedAt: now,
    techStack: {
      languages: [{ name: 'TypeScript', version: '5', confidence: 'high', markers: ['package.json'] }],
      frameworks: [],
      packageManager: 'npm',
      runtime: 'node',
    },
    build: { buildCommand: 'npm run build', testCommand: 'npm test', lintCommand: null, devCommand: null },
    structure: { isMonorepo: false, workspaces: [] },
    conventions: {},
    customNotes: [],
    userDirectives: [],
    hotPaths: [],
    learned: [],
  }, null, 2));
  const statePath = join(omc, 'state', 'ralph-state.json');
  mkdirSync(join(omc, 'state'), { recursive: true });
  writeFileSync(statePath, JSON.stringify({ active: true, iteration: 3 }));
  const old = new Date(now - 9 * 3600_000);
  utimesSync(statePath, old, old);
  return dir;
}

const cleanEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && !/^(OMC_|CLAUDE|ANTHROPIC_|CODEX|DISABLE_OMC)/i.test(entry[0]),
    ),
  );

function runSessionStart(cwd: string, source: string, extraEnv: Record<string, string>) {
  const home = tempDir('home');
  const config = join(home, 'config');
  const plugin = join(home, 'plugin');
  mkdirSync(config, { recursive: true });
  mkdirSync(plugin, { recursive: true });
  const result = spawnSync(process.execPath, [SESSION_START], {
    cwd,
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: `beads-${source}`, cwd, source }),
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...cleanEnv(),
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: config,
      CLAUDE_PLUGIN_ROOT: plugin,
      OMC_STATE_DIR: '',
      OMC_NOTIFY: '0',
      ...extraEnv,
    },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

function additionalContextOf(stdout: string): string {
  return JSON.parse(stdout).hookSpecificOutput.additionalContext as string;
}

describe('beadsDetectMessage', () => {
  it('returns the hint with the start, claim and conflict pointers under 800 bytes when the switch is 1 and .beads/ exists', async () => {
    const dir = repoWithBeads('on');
    const message = await beadsDetectMessage({ cwd: dir, env: { OMC_BEADS_DETECT: '1' } });
    expect(message).not.toBeNull();
    expect(message).toContain('bd prime');
    expect(message).toContain('bd ready');
    expect(message).toContain('--claim');
    expect(message).toContain('DOLT_CONFLICTS_RESOLVE');
    expect(message).toContain("DOLT_CONFLICTS_RESOLVE('--ours', '<table>')");
    expect(message).toContain("'--theirs' instead of '--ours'");
    expect(message).not.toContain("'--ours' or '--theirs'");
    expect(message).not.toContain('resources/dolt-conflicts.md');
    expect(Buffer.byteLength(message as string, 'utf8')).toBeLessThan(BEADS_HINT_LIMIT_BYTES);
  });

  it('returns null without the switch even when .beads/ exists', async () => {
    const dir = repoWithBeads('off');
    expect(await beadsDetectMessage({ cwd: dir, env: {} })).toBeNull();
    expect(await beadsDetectMessage({ cwd: dir, env: { OMC_BEADS_DETECT: '0' } })).toBeNull();
  });

  it('returns null with the switch on when neither the directory nor its git root has .beads/', async () => {
    const dir = tempDir('none');
    expect(await beadsDetectMessage({ cwd: dir, env: { OMC_BEADS_DETECT: '1' } })).toBeNull();
  });

  it('finds .beads/ at the git root when the working directory is a subdirectory of the repository', async () => {
    const repo = repoWithBeads('root');
    const sub = join(repo, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    expect(await beadsDetectMessage({ cwd: sub, env: { OMC_BEADS_DETECT: '1' } })).not.toBeNull();
  });
});

describe('session-start with the beads hint', () => {
  it('adds the hint as the last section of additionalContext on startup when the switch is 1', async () => {
    const dir = repoWithBeads('start-on');
    const hint = await beadsDetectMessage({ cwd: dir, env: { OMC_BEADS_DETECT: '1' } });
    const context = additionalContextOf(runSessionStart(dir, 'startup', { OMC_BEADS_DETECT: '1' }));
    expect(context).toContain('bd prime');
    expect(context.endsWith(hint as string)).toBe(true);
  }, 120_000);

  it('adds the hint as the last section of additionalContext after compaction when the switch is 1', async () => {
    const dir = repoWithBeads('compact-on');
    const hint = await beadsDetectMessage({ cwd: dir, env: { OMC_BEADS_DETECT: '1' } });
    const context = additionalContextOf(runSessionStart(dir, 'compact', { OMC_BEADS_DETECT: '1' }));
    expect(context).toContain('bd prime');
    expect(context.endsWith(hint as string)).toBe(true);
  }, 120_000);

  it('cuts the hint under a small context budget that the default budget does not cut', () => {
    const dir = repoWithBeads('budget');
    const on = { OMC_BEADS_DETECT: '1' };
    expect(additionalContextOf(runSessionStart(dir, 'startup', on))).toContain('bd prime');
    const cut = additionalContextOf(runSessionStart(dir, 'startup', { ...on, OMC_SESSION_START_CONTEXT_BUDGET: '150' }));
    expect(cut).not.toContain('bd prime');
  }, 120_000);

  it('adds the hint on startup in a directory with .beads/ and no workspace marker', async () => {
    const dir = tempDir('no-workspace');
    mkdirSync(join(dir, '.beads'));
    const hint = await beadsDetectMessage({ cwd: dir, env: { OMC_BEADS_DETECT: '1' } });
    const context = additionalContextOf(runSessionStart(dir, 'startup', { OMC_BEADS_DETECT: '1' }));
    expect(context.endsWith(hint as string)).toBe(true);
  }, 120_000);

  it('keeps earlier workspace advisories intact and ordered when the beads hint fits or is cut by the budget', async () => {
    const dir = repoWithAdvisories('advisories');
    const baseEnv = { OMC_BEADS_DETECT: '1', CLAUDE_PLUGIN_ROOT: REPO_ROOT };
    const hint = await beadsDetectMessage({ cwd: dir, env: { OMC_BEADS_DETECT: '1' } });
    expect(hint).not.toBeNull();

    const full = additionalContextOf(runSessionStart(dir, 'startup', {
      ...baseEnv,
      OMC_SESSION_START_CONTEXT_BUDGET: '20000',
    }));
    const earlierMarkers = ['<project-memory-context>', '[PROJECT MEMORY]', '[LLM Wiki:', '[STALE RUN]'];
    const positions = earlierMarkers.map((marker) => full.indexOf(marker));
    expect(positions.every((position) => position >= 0), full).toBe(true);
    const beadsAt = full.indexOf(hint as string);
    expect(beadsAt).toBeGreaterThan(0);
    expect(positions.every((position) => position < beadsAt), full).toBe(true);
    expect(full.endsWith(hint as string)).toBe(true);

    const cutBudget = full.length - 200;
    const cut = additionalContextOf(runSessionStart(dir, 'startup', {
      ...baseEnv,
      OMC_SESSION_START_CONTEXT_BUDGET: String(cutBudget),
    }));
    expect(cut.length).toBeLessThanOrEqual(cutBudget);
    for (const marker of earlierMarkers) expect(cut, cut).toContain(marker);
    expect(cut, cut).toContain('[truncated to preserve SessionStart context budget]');
    expect(cut.endsWith(hint as string)).toBe(false);
  }, 180_000);

  it('adds no hint when the switch is unset', () => {
    const dir = repoWithBeads('start-off');
    expect(runSessionStart(dir, 'startup', {})).not.toContain('bd prime');
  }, 120_000);
});

describe('skills/beads payload', () => {
  it('keeps resources/dolt-conflicts.md in the skill directory and in skill-bodies after compaction', () => {
    const root = tempDir('payload');
    cpSync(join(REPO_ROOT, 'skills', 'beads'), join(root, 'skills', 'beads'), { recursive: true });
    expect(compactPluginSkillPayload(root)).toMatchObject({ compacted: 1, errors: [] });
    expect(existsSync(join(root, 'skills', 'beads', 'resources', 'dolt-conflicts.md'))).toBe(true);
    expect(existsSync(join(root, 'skill-bodies', 'beads', 'resources', 'dolt-conflicts.md'))).toBe(true);
  });
});

import { beforeAll, describe, expect, it, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Runs scripts/keyword-detector.mjs over stdin, as Claude Code does, for the task-size filter (taskSizeDetection.enabled).
// Each case has its own temp HOME, XDG config dir and project; no real user config is read. The classifier is the built
// dist/hooks/task-size-detector/index.js of this checkout, so the built package must exist (npm run build).

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'keyword-detector.mjs');
const CLASSIFIER = join(ROOT, 'dist', 'hooks', 'task-size-detector', 'index.js');
const SLOW = 60_000;

const base = realpathSync(mkdtempSync(join(tmpdir(), 'keyword-task-size-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));

interface Sandbox {
  home: string;
  xdg: string;
  cwd: string;
}

let sandboxCounter = 0;
let sessionCounter = 0;

function sandbox(): Sandbox {
  const root = join(base, `case-${++sandboxCounter}`);
  const sb = { home: join(root, 'home'), xdg: join(root, 'xdg'), cwd: join(root, 'project') };
  mkdirSync(sb.home, { recursive: true });
  mkdirSync(sb.cwd, { recursive: true });
  return sb;
}

function writeProjectConfig(sb: Sandbox, config: unknown): void {
  mkdirSync(join(sb.cwd, '.claude'), { recursive: true });
  writeFileSync(join(sb.cwd, '.claude', 'omc.jsonc'), JSON.stringify(config));
}

function writeUserConfig(sb: Sandbox, config: unknown): void {
  mkdirSync(join(sb.xdg, 'claude-omc'), { recursive: true });
  writeFileSync(join(sb.xdg, 'claude-omc', 'config.jsonc'), JSON.stringify(config));
}

interface RunOptions {
  slashSeedAfterFilters?: boolean;
  pluginRoot?: string;
}

// Returns the hook's stdout with the session id replaced, so two runs with different sessions compare equal.
function runHook(sb: Sandbox, prompt: string, options: RunOptions = {}): { session: string; stdout: string; status: number | null } {
  const session = `sess-${++sessionCounter}`;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('OMC_') && key !== 'CLAUDE_PLUGIN_ROOT') env[key] = value;
  }
  Object.assign(env, {
    HOME: sb.home,
    XDG_CONFIG_HOME: sb.xdg,
    CLAUDE_PLUGIN_ROOT: options.pluginRoot ?? ROOT,
  });
  if (options.slashSeedAfterFilters) env.OMC_SLASH_SEED_AFTER_FILTERS = '1';
  const result = spawnSync(process.execPath, [SCRIPT], {
    input: JSON.stringify({ prompt, cwd: sb.cwd, session_id: session }),
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  return { session, stdout: (result.stdout ?? '').split(session).join('<session>'), status: result.status };
}

// Autopilot state files written for this session under the case's HOME or project.
function autopilotStateFiles(sb: Sandbox, session: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/autopilot/i.test(entry.name) && readFileSync(path, 'utf8').includes(`"${session}"`)) found.push(path);
    }
  };
  walk(sb.home);
  walk(sb.cwd);
  return found;
}

const TASK_SIZE_NOTE = '[TASK-SIZE: SMALL] Heavy orchestration mode(s) suppressed: autopilot.';
const WORDS = (count: number) => Array(count).fill('report').join(' ');

describe('keyword-detector task-size filter (taskSizeDetection.enabled)', () => {
  beforeAll(() => {
    if (!existsSync(CLASSIFIER)) throw new Error(`Missing ${CLASSIFIER}: run npm run build before this test.`);
  });

  it('mutes a small autopilot prompt and gives the reason and the bypass', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, 'autopilot fix the typo in the README');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(TASK_SIZE_NOTE);
    expect(run.stdout).toContain('Reason: Small task signals detected');
    expect(run.stdout).toContain('prefix the prompt with `force:` or `!`');
    expect(autopilotStateFiles(sb, run.session)).toEqual([]);
  });

  it('lets force: and ! prompts past the filter', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    for (const prompt of ['force: autopilot fix the typo in the README', '!autopilot fix the typo in the README']) {
      const run = runHook(sb, prompt);
      expect(run.stdout).not.toContain('[TASK-SIZE');
      expect(autopilotStateFiles(sb, run.session)).toHaveLength(1);
    }
  });

  it('runs autopilot for a long prompt', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, `autopilot ${WORDS(60)}`);
    expect(run.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, run.session)).toHaveLength(1);
  });

  it('mutes autopilot after the quick: escape hatch even for a medium-length prompt', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, `quick: autopilot ${WORDS(60)}`);
    expect(run.stdout).toContain(TASK_SIZE_NOTE);
    expect(run.stdout).toContain('Reason: Escape hatch prefix detected');
    expect(autopilotStateFiles(sb, run.session)).toEqual([]);
  });

  it('keeps the RALPLAN gate redirect for an underspecified ralph prompt and skips the size note', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, 'ralph fix this');
    expect(run.stdout).toContain('[RALPLAN GATE] Redirecting ralph');
    expect(run.stdout).not.toContain('[TASK-SIZE');
  });

  it('keeps the thresholds of the section when enabled is set', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true, smallWordLimit: 5 } });
    const longer = runHook(sb, `autopilot ${WORDS(20)}`);
    expect(longer.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, longer.session)).toHaveLength(1);

    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const defaults = runHook(sb, `autopilot ${WORDS(20)}`);
    expect(defaults.stdout).toContain(TASK_SIZE_NOTE);
    expect(autopilotStateFiles(sb, defaults.session)).toEqual([]);
  });

  it('is off without an explicit enabled: true, and the project file decides over the user file', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeUserConfig(sb, { taskSizeDetection: { enabled: true } });
    writeProjectConfig(sb, { taskSizeDetection: { enabled: false } });
    const projectOff = runHook(sb, 'autopilot fix the typo in the README');
    expect(projectOff.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, projectOff.session)).toHaveLength(1);

    const thresholdsOnly = sandbox();
    writeProjectConfig(thresholdsOnly, { taskSizeDetection: { smallWordLimit: 1 } });
    const noKey = runHook(thresholdsOnly, 'autopilot fix the typo in the README');
    expect(noKey.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(thresholdsOnly, noKey.session)).toHaveLength(1);

    const userOn = sandbox();
    writeUserConfig(userOn, { taskSizeDetection: { enabled: true } });
    const userRun = runHook(userOn, 'autopilot fix the typo in the README');
    expect(userRun.stdout).toContain(TASK_SIZE_NOTE);
  });

  it('gives identical output without the key, whatever the other fields hold', { timeout: SLOW }, () => {
    const sb = sandbox();
    const prompt = 'autopilot fix the typo in the README';
    const none = runHook(sb, prompt);
    writeProjectConfig(sb, { taskSizeDetection: { smallWordLimit: 1, largeWordLimit: 2, suppressHeavyModesForSmallTasks: false } });
    const fields = runHook(sb, prompt);
    expect(fields.stdout).toBe(none.stdout);
    expect(autopilotStateFiles(sb, none.session)).toHaveLength(1);
    expect(autopilotStateFiles(sb, fields.session)).toHaveLength(1);
  });

  it('lets a small prompt through when the built classifier is missing', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, 'autopilot fix the typo in the README', { pluginRoot: join(sb.home, 'no-plugin') });
    expect(run.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, run.session)).toHaveLength(1);
  });

  it('applies the slash rule: a plain /autopilot seeds as before, and OMC_SLASH_SEED_AFTER_FILTERS=1 filters it', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const slashSmall = '/autopilot fix the typo in the README';

    const unset = runHook(sb, slashSmall);
    expect(unset.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, unset.session)).toHaveLength(1);

    const seeded = runHook(sb, slashSmall, { slashSeedAfterFilters: true });
    expect(seeded.stdout).toContain(TASK_SIZE_NOTE);
    expect(autopilotStateFiles(sb, seeded.session)).toEqual([]);

    const seededLong = runHook(sb, `/autopilot ${WORDS(60)}`, { slashSeedAfterFilters: true });
    expect(seededLong.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, seededLong.session)).toHaveLength(1);
  });

  it('does not filter a slash without the config, even with OMC_SLASH_SEED_AFTER_FILTERS=1', { timeout: SLOW }, () => {
    const sb = sandbox();
    const run = runHook(sb, '/autopilot fix the typo in the README', { slashSeedAfterFilters: true });
    expect(run.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, run.session)).toHaveLength(1);
  });

  it('leaves --workflow output unchanged', { timeout: SLOW }, () => {
    const sb = sandbox();
    const prompt = '/autopilot --workflow no-such-flow fix the typo in the README';
    const without = runHook(sb, prompt);
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const withConfig = runHook(sb, prompt);
    expect(withConfig.stdout).toBe(without.stdout);
    expect(withConfig.stdout).not.toContain('[TASK-SIZE');
  });
});

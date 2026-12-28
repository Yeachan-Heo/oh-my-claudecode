import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Runs scripts/keyword-detector.mjs over stdin, as Claude Code does, for the task-size filter (taskSizeDetection.enabled).
// Each case has its own temp HOME, its own config directory (XDG_CONFIG_HOME and APPDATA both point there, so Windows reads the same
// place) and its own project. The child environment drops OMC_*, DISABLE_OMC, CLAUDE_CONFIG_DIR and CLAUDE_PLUGIN_ROOT from the
// parent; the plugin root is set per run. The classifier is the built dist/hooks/task-size-detector/index.js of this checkout, so
// the build must exist (npm run build).

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'keyword-detector.mjs');
const CLASSIFIER = join(ROOT, 'dist', 'hooks', 'task-size-detector', 'index.js');
const SLOW = 60_000;
const ISOLATED_ENV = /^(OMC_|DISABLE_OMC$|CLAUDE_CONFIG_DIR$|CLAUDE_PLUGIN_ROOT$)/;

const base = realpathSync(mkdtempSync(join(tmpdir(), 'keyword-task-size-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const repeat = (word: string, count: number) => Array(count).fill(word).join(' ');
// Medium: over the small limit, no small or large signal. The word after autopilot is one the autopilot grammar accepts.
const MEDIUM = `fix the report ${repeat('figure', 60)}`;
// 22 words: small under the default limit (50), medium under a limit of 5.
const SHORT = `fix ${repeat('figure', 20)}`;
const SPEC = repeat('report', 250);
const TASK_SIZE_NOTE = '[TASK-SIZE: SMALL] Heavy orchestration mode(s) suppressed: autopilot.';
const SLASH_NOTE = '[TASK-SIZE: SMALL] /autopilot runs as a skill, but the hooks did not start the state of autopilot';

interface Sandbox {
  home: string;
  config: string;
  cwd: string;
}

let sandboxCounter = 0;
let sessionCounter = 0;

function sandbox(): Sandbox {
  const root = join(base, `case-${++sandboxCounter}`);
  const sb = { home: join(root, 'home'), config: join(root, 'config'), cwd: join(root, 'project') };
  mkdirSync(sb.home, { recursive: true });
  mkdirSync(sb.cwd, { recursive: true });
  return sb;
}

function writeProjectConfig(sb: Sandbox, config: unknown): void {
  mkdirSync(join(sb.cwd, '.claude'), { recursive: true });
  writeFileSync(join(sb.cwd, '.claude', 'omc.jsonc'), JSON.stringify(config));
}

function writeUserConfig(sb: Sandbox, config: unknown): void {
  mkdirSync(join(sb.config, 'claude-omc'), { recursive: true });
  writeFileSync(join(sb.config, 'claude-omc', 'config.jsonc'), JSON.stringify(config));
}

interface RunOptions {
  session?: string;
  slashSeedAfterFilters?: boolean;
  pluginRoot?: string;
}

function runHook(sb: Sandbox, prompt: string, options: RunOptions = {}): { session: string; stdout: string; status: number | null } {
  const session = options.session ?? `sess-${++sessionCounter}`;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !ISOLATED_ENV.test(key)) env[key] = value;
  }
  Object.assign(env, {
    HOME: sb.home,
    XDG_CONFIG_HOME: sb.config,
    APPDATA: sb.config,
    CLAUDE_PLUGIN_ROOT: options.pluginRoot ?? ROOT,
  });
  if (options.slashSeedAfterFilters) env.OMC_SLASH_SEED_AFTER_FILTERS = '1';
  const result = spawnSync(process.execPath, [SCRIPT], {
    input: JSON.stringify({ prompt, cwd: sb.cwd, session_id: session }),
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  return { session, stdout: result.stdout ?? '', status: result.status };
}

// The hook prints one JSON object, on the last line.
function parseOutput(stdout: string): Record<string, unknown> {
  const lines = stdout.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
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

describe('keyword-detector task-size filter (taskSizeDetection.enabled)', () => {
  beforeAll(() => {
    if (!existsSync(CLASSIFIER)) throw new Error(`Missing ${CLASSIFIER}: run npm run build before this test.`);
  });

  it('mutes a small autopilot prompt, gives the reason and the bypass, and writes no state', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, 'autopilot fix the typo in the README');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(TASK_SIZE_NOTE);
    expect(run.stdout).toContain('Reason: Small task signals detected');
    expect(run.stdout).toContain('prefix the prompt with `force:` or `!`');
    expect(autopilotStateFiles(sb, run.session)).toEqual([]);
  });

  for (const prefix of ['quick:', 'simple:', 'tiny:']) {
    it(`mutes autopilot after ${prefix}, and the same task without the prefix writes its state`, { timeout: SLOW }, () => {
      const sb = sandbox();
      writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
      const muted = runHook(sb, `${prefix} autopilot ${MEDIUM}`);
      expect(muted.stdout).toContain(TASK_SIZE_NOTE);
      expect(muted.stdout).toContain('Escape hatch prefix detected');
      expect(autopilotStateFiles(sb, muted.session)).toEqual([]);

      const control = runHook(sb, `autopilot ${MEDIUM}`);
      expect(control.stdout).not.toContain('[TASK-SIZE');
      expect(autopilotStateFiles(sb, control.session)).toHaveLength(1);
    });
  }

  it('lets a force: or ! prompt past the filter', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    for (const prompt of ['force: autopilot fix the typo in the README', '!autopilot fix the typo in the README']) {
      const run = runHook(sb, prompt);
      expect(run.stdout).not.toContain('[TASK-SIZE');
      expect(autopilotStateFiles(sb, run.session)).toHaveLength(1);
    }
  });

  it('starts autopilot after force: on the first or a later line, but not for a bare autopilot whose prompt mentions docs', { timeout: SLOW }, () => {
    const sb = sandbox();
    const bare = runHook(sb, 'autopilot update the docs typo');
    expect(autopilotStateFiles(sb, bare.session)).toEqual([]);
    for (const prompt of ['force: autopilot update the docs typo', 'Task:\nforce: autopilot update the docs typo']) {
      const run = runHook(sb, prompt);
      expect(autopilotStateFiles(sb, run.session)).toHaveLength(1);
    }
  });

  it('runs autopilot for a prompt above the small limit', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, `autopilot ${MEDIUM}`);
    expect(run.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, run.session)).toHaveLength(1);
  });

  it('classifies the text without code blocks, so a specification in tags keeps the prompt above the small limit', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, `autopilot fix this spec\n<spec>${SPEC}</spec>`);
    expect(run.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, run.session)).toHaveLength(1);
  });

  it('classifies the text without quoted lines, so a quoted specification keeps the prompt above the small limit', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, `autopilot fix this spec\n> ${SPEC}`);
    expect(run.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, run.session)).toHaveLength(1);
  });

  it('does not count a fenced code block toward the size', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, `autopilot fix the typo in the README\n\`\`\`\n${SPEC}\n\`\`\``);
    expect(run.stdout).toContain(TASK_SIZE_NOTE);
    expect(autopilotStateFiles(sb, run.session)).toEqual([]);
  });

  it('does not mute a mode whose state of this session is active, and gives no note', { timeout: SLOW }, () => {
    const sb = sandbox();
    const first = runHook(sb, 'autopilot fix the typo in the README');
    expect(autopilotStateFiles(sb, first.session)).toHaveLength(1);

    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const second = runHook(sb, 'autopilot fix the typo in the README', { session: first.session });
    expect(second.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, first.session)).toHaveLength(1);
  });

  it('mutes a mode whose state of this session is stale (older than 2 hours, as the Stop hook reads it)', { timeout: SLOW }, () => {
    const sb = sandbox();
    const first = runHook(sb, 'autopilot fix the typo in the README');
    const [file] = autopilotStateFiles(sb, first.session);
    expect(file).toBeDefined();
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const stale = JSON.parse(readFileSync(file, 'utf8'));
    Object.assign(stale, { active: true, started_at: old, last_checked_at: old, updated_at: old });
    writeFileSync(file, JSON.stringify(stale, null, 2));
    const before = readFileSync(file, 'utf8');

    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const second = runHook(sb, 'autopilot fix the typo in the README', { session: first.session });
    expect(second.stdout).toContain(TASK_SIZE_NOTE);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('uses the section thresholds, and the defaults where a field is missing', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true, smallWordLimit: 5 } });
    const longer = runHook(sb, `autopilot ${SHORT}`);
    expect(longer.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, longer.session)).toHaveLength(1);

    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const defaults = runHook(sb, `autopilot ${SHORT}`);
    expect(defaults.stdout).toContain(TASK_SIZE_NOTE);
    expect(autopilotStateFiles(sb, defaults.session)).toEqual([]);
  });

  it('acts only on an explicit enabled: true, and the project file decides over the user file', { timeout: SLOW }, () => {
    const prompt = 'autopilot fix the typo in the README';

    const projectOff = sandbox();
    writeUserConfig(projectOff, { taskSizeDetection: { enabled: true } });
    writeProjectConfig(projectOff, { taskSizeDetection: { enabled: false } });
    const off = runHook(projectOff, prompt);
    expect(off.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(projectOff, off.session)).toHaveLength(1);

    const thresholdsOnly = sandbox();
    writeProjectConfig(thresholdsOnly, { taskSizeDetection: { smallWordLimit: 1 } });
    const noKey = runHook(thresholdsOnly, prompt);
    expect(noKey.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(thresholdsOnly, noKey.session)).toHaveLength(1);

    const userOn = sandbox();
    writeUserConfig(userOn, { taskSizeDetection: { enabled: true } });
    const userRun = runHook(userOn, prompt);
    expect(userRun.stdout).toContain(TASK_SIZE_NOTE);
  });

  it('gives identical output without the key, whatever the other fields hold', { timeout: SLOW }, () => {
    const sb = sandbox();
    const prompt = 'autopilot fix the typo in the README';
    const none = runHook(sb, prompt, { session: 'same-session' });
    writeProjectConfig(sb, { taskSizeDetection: { smallWordLimit: 1, largeWordLimit: 2, suppressHeavyModesForSmallTasks: false } });
    const fields = runHook(sb, prompt, { session: 'same-session' });
    expect(fields.stdout).toBe(none.stdout);
  });

  it('lets a small prompt through when the built classifier is missing', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, 'autopilot fix the typo in the README', { pluginRoot: join(sb.home, 'no-plugin') });
    expect(run.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, run.session)).toHaveLength(1);
  });

  it('leaves a slash alone unless OMC_SLASH_SEED_AFTER_FILTERS=1', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, '/autopilot fix the typo in the README');
    expect(run.stdout).not.toContain('[TASK-SIZE');
    expect(autopilotStateFiles(sb, run.session)).toHaveLength(1);
  });

  it('under the flag, a muted /autopilot tells the user by systemMessage and the model by the same note', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const run = runHook(sb, '/autopilot fix the typo in the README', { slashSeedAfterFilters: true });
    const output = parseOutput(run.stdout);
    expect(String(output.systemMessage)).toContain(SLASH_NOTE);
    expect(String(output.systemMessage)).toContain('for example `force: autopilot <task>`');
    expect(run.stdout).toContain(SLASH_NOTE);
    expect(autopilotStateFiles(sb, run.session)).toEqual([]);
  });

  it('under the flag, /omc:autopilot is muted too, and /ultragoal is never filtered', { timeout: SLOW }, () => {
    const sb = sandbox();
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const namespaced = runHook(sb, '/omc:autopilot fix the typo in the README', { slashSeedAfterFilters: true });
    expect(String(parseOutput(namespaced.stdout).systemMessage)).toContain(SLASH_NOTE);
    expect(autopilotStateFiles(sb, namespaced.session)).toEqual([]);

    const ultragoal = runHook(sb, '/ultragoal fix the typo in the README', { slashSeedAfterFilters: true });
    expect(ultragoal.stdout).not.toContain('[TASK-SIZE');
    expect(ultragoal.stdout).not.toContain('systemMessage');
  });

  it('leaves --workflow output unchanged, with the flag too', { timeout: SLOW }, () => {
    const sb = sandbox();
    const prompt = '/autopilot --workflow no-such-flow fix the typo in the README';
    const without = runHook(sb, prompt, { session: 'same-session', slashSeedAfterFilters: true });
    writeProjectConfig(sb, { taskSizeDetection: { enabled: true } });
    const withConfig = runHook(sb, prompt, { session: 'same-session', slashSeedAfterFilters: true });
    expect(withConfig.stdout).toBe(without.stdout);
    expect(withConfig.stdout).not.toContain('[TASK-SIZE');
  });
});

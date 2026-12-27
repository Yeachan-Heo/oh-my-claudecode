// Behaviour of scripts/lib/onboarding.mjs and its SessionStart block: opt-in by OMC_ONBOARDING=1, shown on startup only, last in the
// context so a tight budget drops it first, and removed (with onboarding.done written) once every item is marked.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOnboardingBlock } from '../../scripts/lib/onboarding.mjs';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SESSION_START = join(REPO, 'scripts', 'session-start.mjs');
const BLOCK_BYTE_LIMIT = 1200;
const ON = { OMC_ONBOARDING: '1' };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'onboarding-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const configDir = () => join(dir, '.omc');
const templateFile = () => join(configDir(), 'onboarding.md');
const doneFile = () => join(configDir(), 'onboarding.done');
const openLines = (text: string) => text.split('\n').filter((line) => line.startsWith('- [ ]'));

describe('loadOnboardingBlock', () => {
  it('creates the template on the first call and returns the open items within 1200 bytes', () => {
    const block = loadOnboardingBlock(configDir(), ON) ?? '';
    expect(block.startsWith('[OMC ONBOARDING]')).toBe(true);
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(BLOCK_BYTE_LIMIT);
    expect(openLines(readFileSync(templateFile(), 'utf8'))).toHaveLength(10);
    expect(openLines(block)).toHaveLength(10);
  });

  it('removes the file, writes onboarding.done once every item is marked, and does not recreate the file', () => {
    loadOnboardingBlock(configDir(), ON);
    writeFileSync(templateFile(), readFileSync(templateFile(), 'utf8').replace(/^- \[ \]/gm, '- [x]'));

    expect(loadOnboardingBlock(configDir(), ON)).toBeNull();
    expect(existsSync(templateFile())).toBe(false);
    expect(existsSync(doneFile())).toBe(true);

    expect(loadOnboardingBlock(configDir(), ON)).toBeNull();
    expect(existsSync(templateFile())).toBe(false);
  });

  it('shows only the one item that is still open', () => {
    loadOnboardingBlock(configDir(), ON);
    const lines = readFileSync(templateFile(), 'utf8').split('\n');
    const lastOpen = lines.map((line) => line.startsWith('- [ ]')).lastIndexOf(true);
    const marked = lines.map((line, index) => (line.startsWith('- [ ]') && index !== lastOpen ? line.replace('- [ ]', '- [x]') : line));
    writeFileSync(templateFile(), marked.join('\n'));

    const block = loadOnboardingBlock(configDir(), ON) ?? '';
    expect(openLines(block)).toEqual([lines[lastOpen]]);
    expect(block).not.toContain('- [x]');
  });

  it('does nothing and creates no files without OMC_ONBOARDING=1', () => {
    expect(loadOnboardingBlock(configDir(), {})).toBeNull();
    expect(loadOnboardingBlock(configDir(), { OMC_ONBOARDING: '0' })).toBeNull();
    expect(existsSync(configDir())).toBe(false);
  });
});

// Runs the SessionStart hook in a fresh Claude config dir under `root`; returns the additional context it injects.
function runSessionStart(root: string, source: string, extraEnv: Record<string, string> = {}, notepad?: string, plan?: string): string {
  const home = join(root, 'home');
  const claudeDir = join(home, '.claude');
  const project = join(root, 'project');
  const pluginRoot = join(root, 'plugin');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(pluginRoot, { recursive: true });
  writeFileSync(join(pluginRoot, 'package.json'), JSON.stringify({ version: '0.0.1', type: 'module' }));
  // session-start needs a real workspace anchor for the working directory.
  execFileSync('git', ['init', '--quiet', project], { stdio: 'ignore' });
  if (notepad !== undefined) {
    mkdirSync(join(project, '.omc'), { recursive: true });
    writeFileSync(join(project, '.omc', 'notepad.md'), notepad);
  }
  if (plan !== undefined) {
    mkdirSync(join(project, '.omc', 'plans'), { recursive: true });
    writeFileSync(join(project, '.omc', 'plans', 'plan-a.md'), plan);
  }
  const result = spawnSync(process.execPath, [SESSION_START], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: `onboarding-${source}`, source, cwd: project }),
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      OMC_NOTIFY: '0',
      OMC_ONBOARDING: '1',
      ...extraEnv,
    },
    timeout: 15000,
  });
  expect(result.status).toBe(0);
  // Every run prints one JSON line, even when it has nothing to add: an empty stdout fails the parse here.
  const output = JSON.parse(result.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
  return output.hookSpecificOutput?.additionalContext ?? '';
}

describe('SessionStart onboarding block', () => {
  it('is added on startup and not on compact', () => {
    expect(runSessionStart(join(dir, 'startup'), 'startup')).toContain('[OMC ONBOARDING]');
    expect(runSessionStart(join(dir, 'compact'), 'compact')).not.toContain('[OMC ONBOARDING]');
  });

  it('comes after the notepad Priority Context', () => {
    const notepad = '# Notepad\n\n## Priority Context\nKeep the build green.\n\n## Working Notes\n';
    const context = runSessionStart(join(dir, 'order'), 'startup', {}, notepad);
    const notepadAt = context.indexOf('[NOTEPAD - Priority Context]');
    expect(notepadAt).toBeGreaterThanOrEqual(0);
    expect(context.indexOf('[OMC ONBOARDING]')).toBeGreaterThan(notepadAt);
  });

  it('is the first block the budget drops', () => {
    const notepad = '# Notepad\n\n## Priority Context\nKeep the build green.\n\n## Working Notes\n';
    // The notepad block is exactly this text; a budget of its length plus 50 keeps the notepad and leaves no room for the block.
    const notepadBlock = '<notepad-context>\n[NOTEPAD - Priority Context]\nKeep the build green.\n</notepad-context>';
    const context = runSessionStart(join(dir, 'budget'), 'startup', {
      OMC_SESSION_START_CONTEXT_BUDGET: String(notepadBlock.length + 50),
    }, notepad);
    expect(context).toContain('[NOTEPAD - Priority Context]');
    expect(context).not.toContain('[OMC ONBOARDING]');
  });

  it('is not added to a team worker or a headless run', () => {
    expect(runSessionStart(join(dir, 'worker'), 'startup', { OMC_TEAM_WORKER: 'team-1' })).not.toContain('[OMC ONBOARDING]');
    expect(runSessionStart(join(dir, 'headless'), 'startup', { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).not.toContain('[OMC ONBOARDING]');
  });

  it('does not displace a plan reminder that fits without it', () => {
    const plan = '# Plan A\n\n- [ ] first step\n';
    const alone = runSessionStart(join(dir, 'plan-alone'), 'startup', { OMC_ONBOARDING: '0', OMC_PLAN_REMINDER: '1' }, undefined, plan);
    expect(alone).toContain('first step');
    // The budget is the plan context alone plus 10 characters: the onboarding block (about 900 characters) cannot fit beside it.
    const context = runSessionStart(join(dir, 'plan-budget'), 'startup', {
      OMC_PLAN_REMINDER: '1',
      OMC_SESSION_START_CONTEXT_BUDGET: String(alone.length + 10),
    }, undefined, plan);
    expect(context).toContain('first step');
    expect(context).not.toContain('[OMC ONBOARDING]');
  });
});

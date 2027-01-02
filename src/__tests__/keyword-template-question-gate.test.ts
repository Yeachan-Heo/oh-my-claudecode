import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import { copyHookLibDir } from './helpers/hook-lib.js';

// The template runs the way a standalone install places it: its own hooks/ directory with the shared lib and the bundled
// skills beside it. Nothing is imported from scripts/, so the template must not depend on a file the installer does not copy.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEMPLATE_ROOT = mkdtempSync(join(tmpdir(), 'keyword-template-question-gate-'));
const TEMPLATE_PATH = join(TEMPLATE_ROOT, 'hooks', 'keyword-detector.mjs');

interface HookOutput {
  hookSpecificOutput?: { additionalContext?: string };
}

beforeAll(() => {
  copyHookLibDir(join(TEMPLATE_ROOT, 'hooks', 'lib'));
  cpSync(join(root, 'templates', 'hooks'), join(TEMPLATE_ROOT, 'hooks'), { recursive: true });
  cpSync(join(root, 'skills'), join(TEMPLATE_ROOT, 'skills'), { recursive: true });
  provisionStandaloneStateLockBridge(root, join(TEMPLATE_ROOT, 'hooks', 'lib', 'state-lock.mjs'));
});

afterAll(() => rmSync(TEMPLATE_ROOT, { recursive: true, force: true }));

// Each run gets its own HOME, config dir and project cwd, so the result does not depend on the host or the real HOME.
// `gate` undefined removes OMC_KEYWORD_QUESTION_GATE from the child env, so an inherited value cannot leak in.
function runTemplate(prompt: string, gate: string | undefined) {
  const sessionId = 'session-template-question-gate';
  const home = mkdtempSync(join(tmpdir(), 'keyword-template-question-gate-home-'));
  const cwd = mkdtempSync(join(tmpdir(), 'keyword-template-question-gate-cwd-'));
  try {
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'test',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
      OMC_TEAM_WORKER: '',
      OMC_STATE_DIR: '',
      CLAUDE_PLUGIN_ROOT: '',
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
    };
    delete env.OMC_KEYWORD_QUESTION_GATE;
    if (gate !== undefined) env.OMC_KEYWORD_QUESTION_GATE = gate;

    const raw = execFileSync(process.execPath, [TEMPLATE_PATH], {
      cwd,
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        cwd,
        session_id: sessionId,
        prompt,
      }),
      encoding: 'utf-8',
      env,
      timeout: 15000,
    }).trim();

    const output = JSON.parse(raw) as HookOutput;
    return {
      context: output.hookSpecificOutput?.additionalContext ?? '',
      ralphState: existsSync(join(cwd, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json')),
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe('templates/hooks/keyword-detector.mjs question gate', () => {
  describe('with OMC_KEYWORD_QUESTION_GATE=1', () => {
    it.each([
      ['should I use ralph to fix src/auth.ts?', 'RALPH'],
      ['does ralph handle merge conflicts?', 'RALPH'],
      ['does ralph fix the bug in src/auth, or is that too big?', 'RALPH'],
      ['should I use ralplan for the migration?', 'RALPLAN'],
    ])('does not start a mode for the question %j', (prompt, mode) => {
      const { context, ralphState } = runTemplate(prompt, '1');

      expect(context).not.toContain(`[MAGIC KEYWORD: ${mode}]`);
      expect(ralphState).toBe(false);
    });

    it.each([
      'ralph fix the auth bug in src/auth.ts',
      'use ralph fix the auth bug in src/auth ok?',
    ])('still starts ralph for the command %j', (prompt) => {
      const { context } = runTemplate(prompt, '1');

      expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    });

    it('still stops the modes for an emergency stop that opens a question, and starts no mode', () => {
      const { context } = runTemplate('stopomc it keeps looping, why is it still running?', '1');

      expect(context).toContain('[MAGIC KEYWORD: CANCEL]');
      expect(context).not.toContain('[MAGIC KEYWORD: RALPH]');
    });

    it('does not stop the modes for a question that names the emergency stop mid-sentence', () => {
      const { context } = runTemplate('what does cancelomc do?', '1');

      expect(context).not.toContain('[MAGIC KEYWORD: CANCEL]');
    });
  });

  describe.each([
    ['unset', undefined],
    ['0', '0'],
  ])('with OMC_KEYWORD_QUESTION_GATE %s (dev behavior)', (_label, gate) => {
    it('starts ralph for the question "should I use ralph to fix src/auth.ts?"', () => {
      const { context } = runTemplate('should I use ralph to fix src/auth.ts?', gate);

      expect(context).toContain('[MAGIC KEYWORD: RALPH]');
    });
  });

  describe('Polish quotes', () => {
    it('does not start autopilot for a keyword inside a Polish quote that holds a nested quote pair', () => {
      const { context } = runTemplate('The old ticket said „please “use autopilot” on this task“ and closed.', undefined);

      expect(context).not.toContain('[MAGIC KEYWORD: AUTOPILOT]');
    });

    it('still starts autopilot after a Polish quote that holds a nested quote pair', () => {
      const { context } = runTemplate('Check „see “the FAQ” here“ first, then use autopilot on this task.', undefined);

      expect(context).toContain('[MAGIC KEYWORD: AUTOPILOT]');
    });

    it('still starts autopilot next to a Polish quote without a nested pair', () => {
      const { context } = runTemplate('Check „the FAQ” first, then use autopilot on this task.', undefined);

      expect(context).toContain('[MAGIC KEYWORD: AUTOPILOT]');
    });
  });
});

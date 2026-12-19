import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT_PATH = join(root, 'scripts', 'keyword-detector.mjs');
const fixtures: string[] = [];
afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/** The mode names the hook announces for a prompt, in order. */
function detectedModes(prompt: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'keyword-detector-ru-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
  const raw = execFileSync(process.execPath, [SCRIPT_PATH], {
    cwd: dir,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, session_id: 'ru-keywords', prompt }),
    encoding: 'utf-8',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
      OMC_TEAM_WORKER: '',
      OMC_STATE_DIR: join(dir, 'omc-state'),
      CLAUDE_PLUGIN_ROOT: '',
      HOME: dir,
      USERPROFILE: dir,
      CLAUDE_CONFIG_DIR: join(dir, '.claude'),
    },
    timeout: 15000,
  }).trim();
  const context = (JSON.parse(raw) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? '';
  return [...context.matchAll(/\[MAGIC KEYWORD(?:: |S DETECTED: )([A-Z-]+(?:, [A-Z-]+)*)\]/g)].flatMap((match) => match[1].split(', '));
}

describe('keyword detector: Russian informational guard', () => {
  it.each([
    'что такое ralph?',
    'как работает autopilot?',
    'расскажи про ultragoal',
    'объясни, что делает deep interview',
    'в чём разница между ralplan и ralph?',
    'сравни ralph и autopilot',
    'что лучше, autopilot или ralph?',
    'autopilot сейчас активен?',
    'ralph уже работает?',
    'я хочу понять, как работает ralph',
  ])('does not start a mode from a question about it: %s', (prompt) => {
    expect(detectedModes(prompt)).toEqual([]);
  });

  it.each([
    'ralph: что такое ralph?',
    'ralph: как это работает?',
    'ralph: что ты умеешь?',
    'autopilot: расскажи, как устроен',
    'ralplan: объясни, как он устроен',
    'deep interview: как он работает?',
  ])('treats a mode name followed by a Russian question as a question: %s', (prompt) => {
    expect(detectedModes(prompt)).toEqual([]);
  });

  it('keeps the English trigger for a plain mode request', () => {
    expect(detectedModes('ralph fix the failing test in src/auth.ts')).toEqual(['RALPH']);
  });
});

describe('keyword detector: Russian activation verbs', () => {
  it.each([
    ['запусти ralph и почини логин в src/auth.ts', 'RALPH'],
    ['включи ralph на этой задаче: почини src/auth.ts', 'RALPH'],
    ['давай ralph, почини сборку в scripts/build.mjs', 'RALPH'],
  ])('a Russian activation verb before the mode name starts it: %s', (prompt, mode) => {
    expect(detectedModes(prompt)).toEqual([mode]);
  });

  it('an underspecified Russian activation verb goes through the ralplan gate', () => {
    expect(detectedModes('запусти ralph и почини логин')).toEqual(['RALPLAN']);
  });

  it('a negated activation verb does not start the mode', () => {
    expect(detectedModes('не запускай ralph на этой задаче')).toEqual([]);
  });
});

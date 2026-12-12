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
    expect(detectedModes('ralph fix the failing test')).toEqual(['RALPH']);
  });

  it('handles repeated mentions inside a single long Unicode word', () => {
    expect(detectedModes('ralph: что такое ' + 'яralphя'.repeat(2000) + '?')).toEqual([]);
  }, 10000);

  it.each([
    ['ralph: почини тесты?', 'RALPH'],
    ['можешь запустить ralph на этой задаче?', 'RALPH'],
    ['$ralph review русские строки?', 'RALPH'],
    ['$ultragoal review русские строки?', 'ULTRAGOAL'],
    ['ralph: почини тесты и объясни, что изменилось', 'RALPH'],
    ['autopilot: почини тесты и объясни, что изменилось', 'AUTOPILOT'],
  ])('preserves a command despite question or reporting language: %s', (prompt, mode) => {
    expect(detectedModes(prompt)).toEqual([mode]);
  });
});

describe('keyword detector: Russian activation verbs', () => {
  it.each([
    ['запусти ralph и почини логин', 'RALPH'],
    ['включи ralph на этой задаче', 'RALPH'],
    ['давай ralph, почини сборку', 'RALPH'],
  ])('a Russian activation verb before the mode name starts it: %s', (prompt, mode) => {
    expect(detectedModes(prompt)).toEqual([mode]);
  });

  it.each([
    'не запускай ralph на этой задаче',
    'не надо запускать ralph на этой задаче',
    'не хочу включать ralph на этой задаче',
  ])('a negated activation verb does not start the mode: %s', (prompt) => {
    expect(detectedModes(prompt)).toEqual([]);
  });
});

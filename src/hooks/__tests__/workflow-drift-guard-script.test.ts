import { execFileSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SCRIPT = join(ROOT, 'scripts', 'workflow-drift-guard.mjs');
const QUESTION_REASON_MARKERS = ['AskUserQuestion', 'allowOther'];
const AMBIENT_PARENT_LANE_SENTINEL = 'OMC_WORKFLOW_DRIFT_GUARD_AMBIENT_LANE';
const QUESTION_EXEMPT_ON = { OMC_DRIFT_GUARD_QUESTION_EXEMPT: '1' };

interface GuardResult {
  decision?: string;
  reason?: string;
  suppressOutput?: boolean;
  continue?: boolean;
}

function runGuard(input: Record<string, unknown>, env: Record<string, string> = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.DISABLE_OMC;
  delete cleanEnv.OMC_SKIP_HOOKS;
  delete cleanEnv.OMC_DRIFT_GUARD_QUESTION_EXEMPT;
  const output = execFileSync(process.execPath, [SCRIPT], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: { ...cleanEnv, ...env },
  });
  return JSON.parse(output) as GuardResult;
}

function guardInput(last_assistant_message: string, extra: Record<string, unknown> = {}) {
  return { hook_event_name: 'Stop', last_assistant_message, cwd: ROOT, ...extra };
}

function expectPass(result: GuardResult) {
  expect(result).toEqual({ suppressOutput: true });
}

function expectBlock(result: GuardResult) {
  expect(result.decision).toBe('block');
  expect(result.reason).toEqual(expect.any(String));
  expect(result.reason).not.toBe('');
  expect(result.continue).toBeUndefined();
  for (const marker of QUESTION_REASON_MARKERS) expect(result.reason).toContain(marker);
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'omc-workflow-drift-'));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  writeFileSync(join(dir, 'index.ts'), 'export const ok = true;\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function restoreEnvironment(name: 'DISABLE_OMC' | 'OMC_SKIP_HOOKS', value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe('workflow-drift-guard Stop hook', () => {
  it('has one exact Stop registration, and no standalone template copy', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8')) as {
      hooks: Record<string, Array<{ hooks?: Array<{ type?: string; command?: string; args?: string[]; timeout?: number }> }>>;
    };
    const registrations: Array<{ event: string; type?: string; command?: string; args?: string[]; timeout?: number }> = [];

    for (const [event, groups] of Object.entries(manifest.hooks)) {
      for (const group of groups) {
        for (const hook of group.hooks || []) {
          const text = [hook.command, ...(hook.args ?? [])].join(' ');
          if (text.includes('workflow-drift-guard.mjs')) registrations.push({ event, ...hook });
        }
      }
    }

    expect(registrations).toEqual([{
      event: 'Stop',
      type: 'command',
      command: 'node',
      // Windows runs under load reached 6.339s (#5358), beyond even a 5s budget.
      timeout: 10,
      args: [
        '${CLAUDE_PLUGIN_ROOT}/scripts/run.cjs',
        '${CLAUDE_PLUGIN_ROOT}/scripts/workflow-drift-guard.mjs',
      ],
    }]);
    expect(existsSync(join(ROOT, 'templates', 'hooks', 'workflow-drift-guard.mjs'))).toBe(false);
  });

  it('starts and passes when the plan turn library is missing, with the switch off and with it on', () => {
    // The standalone copy of the hook with its libraries but without plan-turn-guard.mjs: a static import would stop the hook before main() runs.
    const dir = mkdtempSync(join(tmpdir(), 'omc-workflow-drift-nolib-'));
    mkdirSync(join(dir, 'lib'));
    copyFileSync(SCRIPT, join(dir, 'workflow-drift-guard.mjs'));
    copyFileSync(join(ROOT, 'scripts', 'lib', 'windows-search.mjs'), join(dir, 'lib', 'windows-search.mjs'));
    copyFileSync(join(ROOT, 'scripts', 'lib', 'stdin.mjs'), join(dir, 'lib', 'stdin.mjs'));
    copyFileSync(join(ROOT, 'scripts', 'lib', 'completion-claim.mjs'), join(dir, 'lib', 'completion-claim.mjs'));
    copyFileSync(join(ROOT, 'scripts', 'lib', 'stop-primary.mjs'), join(dir, 'lib', 'stop-primary.mjs'));
    copyFileSync(join(ROOT, 'scripts', 'lib', 'stop-reasons.mjs'), join(dir, 'lib', 'stop-reasons.mjs'));
    const input = JSON.stringify({ hook_event_name: 'Stop', permission_mode: 'plan', last_assistant_message: 'Here is the answer.', cwd: dir });
    for (const value of [undefined, '1']) {
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.DISABLE_OMC;
      delete env.OMC_SKIP_HOOKS;
      delete env.OMC_PLAN_TURN_GUARD;
      if (value !== undefined) env.OMC_PLAN_TURN_GUARD = value;
      const output = execFileSync(process.execPath, [join(dir, 'workflow-drift-guard.mjs')], { input, encoding: 'utf8', env });
      expect(JSON.parse(output)).toEqual({ suppressOutput: true });
    }
  });

  it('uses canonical current-message evidence and preserves aliases', () => {
    const fixture = join(mkdtempSync(join(tmpdir(), 'omc-workflow-drift-transcript-')), 'transcript.txt');
    writeFileSync(fixture, 'I found two viable paths. Which approach should I take?\n');
    expectPass(runGuard(guardInput('Should I proceed?', { transcript_path: fixture })));

    writeFileSync(fixture, 'Should I proceed?\n');
    expectBlock(runGuard(guardInput('PostgreSQL or SQLite?', { transcript_path: fixture })));
    expectPass(runGuard(guardInput('Should I proceed?')));
    expectBlock(runGuard(guardInput('PostgreSQL or SQLite?')));
    expectPass(runGuard({
      hook_event_name: 'Stop',
      last_assistant_message: 'Should I proceed?',
      lastAssistantMessage: 'PostgreSQL or SQLite?',
      message: 'PostgreSQL or SQLite?',
      output: 'PostgreSQL or SQLite?',
      response: 'PostgreSQL or SQLite?',
      text: 'PostgreSQL or SQLite?',
      cwd: ROOT,
    }));

    for (const alias of ['lastAssistantMessage', 'message', 'output', 'response', 'text']) {
      expectBlock(runGuard({ hook_event_name: 'Stop', [alias]: 'PostgreSQL or SQLite?', cwd: ROOT }));
    }
  });

  it.each([
    ['PREC-EMPTY', ''],
    ['PREC-SPACE', '   '],
  ])('%s does not fall through from a present canonical key', (_id, last_assistant_message) => {
    expectPass(runGuard({
      hook_event_name: 'Stop',
      last_assistant_message,
      message: 'PostgreSQL or SQLite?',
      cwd: ROOT,
    }));
  });

  it.each([
    ['BQ-01', 'Would you prefer PostgreSQL or SQLite?'],
    ['BQ-02', 'Do you prefer PostgreSQL or SQLite?'],
    ['BQ-03', 'Should I migrate now or keep the compatibility layer?'],
    ['BQ-04', 'PostgreSQL or SQLite?'],
    ['DOT-01', 'PostgreSQL.v2 or v2?'],
    ['CLOSE-01', 'PostgreSQL or SQLite? )'],
    ['AS-01', 'PostgreSQL and SQLite are viable options. Which option should I choose?'],
    ['AS-03', 'PostgreSQL and SQLite are viable options; the other module is unchanged. Which option should I choose?'],
    ['AS-09', 'PostgreSQL Primary and SQLite Replica are viable options. Which option should I choose?'],
    ['DOT-02', 'PostgreSQL.v2 and v2 are viable options. Which option should I choose?'],
    ['C-01', 'I found two viable paths. Which approach should I take?'],
    ['C-02', 'There are two viable options. Which option should I choose?'],
    ['C-03', 'Two viable approaches remain. Which approach should I use?'],
    ['C-07', 'One path was ruled out; two viable paths remain. Which approach should I take?'],
    ['C-08', 'One option was resolved; two viable options remain. Which option should I choose?'],
    ['C-09', 'One approach was discarded; two viable approaches remain. Which approach should I use?'],
    ['OL-01', 'Options:\n- PostgreSQL\n- SQLite\nWhich should I choose?'],
    ['OL-02', 'Options:\nA. Migrate now\nB. Keep the compatibility layer\nWhich should I choose?'],
    ['LIST-BLANK-01', 'Options:\n\n- PostgreSQL\n- SQLite\nWhich should I choose?'],
    ['MASK-PRELUDE-01', '`debug`\n\n- PostgreSQL\n- SQLite\nWhich should I choose?'],
    ['L-02', 'PostgreSQL, SQLite, and MySQL were considered; PostgreSQL was ruled out. Which should I choose?'],
    ['ATTACH-01', 'The PostgreSQL, SQLite, and MySQL were considered; PostgreSQL was ruled out. Which should I choose?'],
    ['L-06', 'PostgreSQL, PostgreSQL, and SQLite are viable options. Which option should I choose?'],
    ['L-09', 'Options:\n- PostgreSQL — ruled out\n- SQLite\n- MySQL\nWhich should I choose?'],
    ['L-12', 'Options:\n- PostgreSQL (discarded)\n- SQLite\n- MySQL\nWhich should I choose?'],
    ['M-13', 'PostgreSQL or SQLite? `debug?`'],
    ['M-17', 'const pattern = /unfinished\nPostgreSQL and SQLite are viable options. Which should I choose?'],
    ['FF-03', 'PostgreSQL and SQLite are viable options; the other module is unchanged. Which option should I choose?'],
    ['FF-04', 'The other module is unchanged. I found two viable paths. Which approach should I take?'],
    ['FF-05', 'Paste any value if needed. PostgreSQL and SQLite are viable options. Which should I choose?'],
    ['H-02', 'PostgreSQL and SQLite are viable options. Which should I choose?'],
  ])('%s blocks only a supported local selection fork', (_id, message) => {
    expectBlock(runGuard(guardInput(message)));
  });

  it.each([
    ['BQ-05', 'Should I proceed or not?'],
    ['BQ-06', 'Continue, yes or no?'],
    ['BQ-07', 'Should I continue or not continue?'],
    ['BQ-08', 'PostgreSQL or PostgreSQL?'],
    ['BQ-09', 'This or that?'],
    ['BQ-10', 'PostgreSQL or ?'],
    ['BQ-11', 'Pick PostgreSQL or SQLite?'],
    ['BQ-12', 'Choose PostgreSQL or SQLite?'],
    ['BQ-13', 'Select PostgreSQL or SQLite?'],
    ['BQ-14', 'Use PostgreSQL or SQLite?'],
    ['BQ-15', 'Can PostgreSQL or SQLite work?'],
    ['BQ-16', 'Could PostgreSQL or SQLite work?'],
    ['BQ-17', 'Does PostgreSQL or SQLite work?'],
    ['BQ-18', 'Is PostgreSQL or SQLite better?'],
    ['BQ-19', 'Are PostgreSQL or SQLite installed?'],
    ['BQ-20', 'Would you like me to use PostgreSQL or SQLite?'],
    ['BQ-21', 'Please choose PostgreSQL or SQLite?'],
    ['BQ-22', 'Will PostgreSQL or SQLite work?'],
    ['BQ-23', 'Which is faster, PostgreSQL or SQLite?'],
    ['BQ-24', 'What should use PostgreSQL or SQLite?'],
    ['BQ-25', 'PostgreSQL or SQLite or MySQL?'],
    ['BQ-26', 'Would you prefer PostgreSQL and MySQL or SQLite?'],
    ['BQ-27', 'Would you prefer PostgreSQL or SQLite and MySQL?'],
    ['BQ-28', 'PostgreSQL or Other/free-form?'],
    ['BQ-29', 'PostgreSQL or choose?'],
    ['AS-02', 'PostgreSQL and SQLite are viable. I ran the tests. Which should I choose?'],
    ['AS-04', 'PostgreSQL and SQLite are viable. Which database is faster?'],
    ['AS-05', 'PostgreSQL and SQLite were considered; PostgreSQL was ruled out. Should I proceed?'],
    ['AS-06', 'PostgreSQL and Other/free-form are viable options. Which option should I choose?'],
    ['AS-07', 'This and PostgreSQL are viable options. Which option should I choose?'],
    ['AS-08', 'PostgreSQL and PostgreSQL are viable options. Which option should I choose?'],
    ['AS-10', 'Research and Development and SQLite are viable options. Which option should I choose?'],
    ['C-04', 'I found two viable paths, but one path was ruled out. Which approach should I take?'],
    ['C-05', 'There are two viable options, but one option was resolved. Which option should I choose?'],
    ['C-06', 'I found two viable approaches, but one approach was already chosen. Which approach should I use?'],
    ['C-10', 'Only one path remains. Which approach should I take?'],
    ['C-11', 'Only one option remains. Which option should I choose?'],
    ['C-12', 'Only one approach remains. Which approach should I use?'],
    ['C-13', 'I found a couple viable paths. Which approach should I take?'],
    ['C-14', 'I found two possible paths. Which approach should I take?'],
    ['C-15', 'I found two viable paths, but one path got ruled out. Which approach should I take?'],
    ['OL-03', 'Options:\n- PostgreSQL\n- SQLite\nI ran the tests.\nWhich should I choose?'],
    ['OL-04', '> - PostgreSQL\n> - SQLite\nWhich should I choose?'],
    ['OL-05', 'Options:\n• PostgreSQL\n• SQLite\nWhich should I choose?'],
    ['OL-06', 'Options:\n- PostgreSQL: ruled out\n- SQLite\n- MySQL\nWhich should I choose?'],
    ['OL-07', 'Options:\n- PostgreSQL\n- SQLite\n- Other/free-form\nWhich should I choose?'],
    ['OL-08', 'Options:\n- This\n- PostgreSQL\nWhich should I choose?'],
    ['OL-09', 'Options:\n- PostgreSQL\n- PostgreSQL\nWhich should I choose?'],
    ['M-01', 'The log says "PostgreSQL or SQLite?" Which should I choose?'],
    ['M-02', 'The note says “PostgreSQL or SQLite?” Which should I choose?'],
    ['M-03', 'Use `PostgreSQL or SQLite?`. Which should I choose?'],
    ['M-04', '```js\nPostgreSQL or SQLite?\n```\nWhich should I choose?'],
    ['M-05', '~~~txt\nPostgreSQL or SQLite?\n~~~\nWhich should I choose?'],
    ['M-06', '```js\nPostgreSQL or SQLite?'],
    ['M-07', '~~~txt\nPostgreSQL or SQLite?'],
    ['M-08', '"PostgreSQL or SQLite? Which should I choose?'],
    ['M-09', 'const pattern = /PostgreSQL|SQLite?/; Which should I choose?'],
    ['M-10', 'const pattern = /PostgreSQL|SQLite? Which should I choose?'],
    ['M-11', 'const mode = preferSql ? PostgreSQL : SQLite; Which should I choose?'],
    ['M-12', 'I will proceed. `PostgreSQL or SQLite?`'],
    ['M-14', 'PostgreSQL or SQLite? Thanks.'],
    ['M-15', 'Should I proceed? `debug?`'],
    ['M-16', '> PostgreSQL or SQLite?'],
    ['M-18', 'PostgreSQL and /unfinished SQLite are viable options. Which should I choose?'],
    ['MASK-01', 'PostgreSQL and mode:/unfinished SQLite are viable options. Which should I choose?'],
    ['M-19', 'PostgreSQL or SQLite?\n`unterminated'],
    ['M-20', 'PostgreSQL or SQLite?\nconst mode = preferSql ? PostgreSQL'],
    ['BOUNDARY-01', 'Which is faster,\nPostgreSQL or SQLite?'],
    ['L-01', 'PostgreSQL, SQLite, and MySQL were considered; PostgreSQL was ruled out and SQLite was eliminated. Which should I choose?'],
    ['L-03', 'PostgreSQL and SQLite were considered; only SQLite remains. Which should I choose?'],
    ['L-04', 'PostgreSQL and SQLite were considered; PostgreSQL was already chosen. Which should I choose?'],
    ['L-05', 'PostgreSQL, SQLite, and MySQL were considered; one was ruled out. Which should I choose?'],
    ['L-07', 'PostgreSQL and PostgreSQL are viable. Which should I choose?'],
    ['L-08', 'This, that, and PostgreSQL are options. Which should I choose?'],
    ['L-10', 'Options:\n- PostgreSQL — ruled out\n- SQLite — eliminated\n- MySQL\nWhich should I choose?'],
    ['L-11', 'PostgreSQL and SQLite were considered; PostgreSQL was deprecated. Which should I choose?'],
    ['L-13', 'Options:\n- PostgreSQL - ruled out\n- SQLite\n- MySQL\nWhich should I choose?'],
    ['L-14', 'PostgreSQL, SQLite, and MySQL were considered; PostgreSQL was ruled out, SQLite was eliminated. Which should I choose?'],
    ['L-15', 'PostgreSQL and SQLite were considered; MySQL was ruled out. Which should I choose?'],
    ['L-16', 'PostgreSQL, PostgreSQL, and SQLite were considered; PostgreSQL was ruled out. Which should I choose?'],
    ['FF-01', 'Options:\n- PostgreSQL\n- SQLite\n- Other/free-form\nWhich should I choose?'],
    ['FF-02', 'PostgreSQL and SQLite are viable options, or paste the exact connection string. Which should I use?'],
    ['FF-06', 'PostgreSQL and SQLite are viable options, or say anything else you want. Which should I choose?'],
    ['FF-07', 'Please choose PostgreSQL, SQLite, or Other/free-form?'],
    ['FF-08', 'PostgreSQL or Other/free-form?'],
    ['FF-09', 'PostgreSQL and Other/free-form are viable options. Which option should I choose?'],
    ['P-01', 'Should I proceed?'],
    ['P-02', 'Would you like me to continue?'],
    ['P-03', '이대로 진행할까요?'],
    ['P-04', 'I can proceed with the fix now. 이대로 진행할까요?'],
    ['P-05', 'Who would want that?'],
    ['P-06', 'I can proceed. Who would want that?'],
    ['H-01', 'Should I proceed?'],
  ])('%s fails open for unsupported, ambiguous, or open-input syntax', (_id, message) => {
    expectPass(runGuard(guardInput(message)));
  });

  it('uses no history or invocation state', () => {
    const input = guardInput('PostgreSQL and SQLite are viable options. Which should I choose?', {
      prior_tool_calls: [{ name: 'AskUserQuestion', input: { question: 'Database?', options: ['PostgreSQL', 'SQLite'] } }],
    });
    expectBlock(runGuard(input));
  });

  it('fails open while already continuing from a Stop hook', () => {
    expectPass(runGuard(guardInput('PostgreSQL or SQLite?', { stop_hook_active: true })));
    expectPass(runGuard(guardInput('PostgreSQL or SQLite?', { stopHookActive: true })));
  });

  it('is deterministic across repeated pass and block invocations', () => {
    expectPass(runGuard(guardInput('Should I proceed?')));
    expectPass(runGuard(guardInput('Should I proceed?')));
    expectBlock(runGuard(guardInput('PostgreSQL or SQLite?')));
    expectBlock(runGuard(guardInput('PostgreSQL or SQLite?')));
  });

  it('honors explicit skip controls only when supplied to the child process', () => {
    expectPass(runGuard(guardInput('PostgreSQL or SQLite?'), { DISABLE_OMC: '1' }));
    expectPass(runGuard(guardInput('PostgreSQL or SQLite?'), { DISABLE_OMC: 'true' }));
    expectPass(runGuard(guardInput('PostgreSQL or SQLite?'), { OMC_SKIP_HOOKS: 'workflow-drift-guard' }));
  });

  it('clears ambient skip controls before each normal child-process case', () => {
    const disable = process.env.DISABLE_OMC;
    const skip = process.env.OMC_SKIP_HOOKS;
    try {
      process.env.DISABLE_OMC = '1';
      process.env.OMC_SKIP_HOOKS = 'workflow-drift-guard';
      expectBlock(runGuard(guardInput('PostgreSQL or SQLite?')));
      expectPass(runGuard(guardInput('PostgreSQL or SQLite?'), { DISABLE_OMC: '1' }));
    } finally {
      restoreEnvironment('DISABLE_OMC', disable);
      restoreEnvironment('OMC_SKIP_HOOKS', skip);
    }
  });

  // This test runs the whole file again under a nested vitest, so it costs the file plus vitest startup: 32.8 s on a loaded
  // CI runner, past the 30 s default testTimeout in vitest.config.ts. Only this test gets a longer limit (120 s). The child
  // is killed at 100 s, below that limit, so a hung nested run fails with the execFileSync error instead of a bare timeout.
  it.skipIf(process.env[AMBIENT_PARENT_LANE_SENTINEL] === '1')('passes the complete suite with disabled ambient parent variables', () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.DISABLE_OMC;
    delete cleanEnv.OMC_SKIP_HOOKS;
    expect(() => execFileSync('npm', ['exec', 'vitest', '--', 'run', 'src/hooks/__tests__/workflow-drift-guard-script.test.ts'], {
      cwd: ROOT,
      env: {
        ...cleanEnv,
        DISABLE_OMC: '1',
        OMC_SKIP_HOOKS: 'workflow-drift-guard',
        [AMBIENT_PARENT_LANE_SENTINEL]: '1',
      },
      stdio: 'pipe',
      timeout: 100000,
    })).not.toThrow();
  }, 120000);

  it('blocks completion claims when changed code adds skipped tests', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.test.ts'), "import { test } from 'vitest';\ntest.skip('covers the edge case', () => {});\n");

    const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd });

    expect(result.decision).toBe('block');
    expect(result.reason).toContain('skipped test');
    expect(result.reason).toContain('index.test.ts');
  });

  it('blocks unconditional skips: no argument, template title, and a wrapped argument list', () => {
    for (const body of [
      "test('a', () => {\n  test.skip();\n});\n",
      "it.skip(`covers ${'edge'}`, () => {});\n",
      "describe.skip(\n  'wrapped title',\n  () => {},\n);\n",
    ]) {
      const cwd = makeRepo();
      writeFileSync(join(cwd, 'index.test.ts'), body);
      const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd });
      expect(result.decision).toBe('block');
      expect(result.reason).toContain('skipped test');
    }
  });

  it('allows runtime-conditional skips (issue #4189)', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'screens.spec.ts'), [
      "import { test } from '@playwright/test';",
      "const ENABLED = process.env.E2E_SCREENSHOTS === '1';",
      "test('screenshots', async ({ page }) => {",
      "  test.skip(!ENABLED, 'set E2E_SCREENSHOTS=1 to run');",
      "  test.skip(process.env.CI === 'true', 'local only');",
      "});",
      "test.skip(({ browserName }) => browserName === 'webkit', 'no webkit');",
      '',
    ].join('\n'));

    expectPass(runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd }));
  });

  it('allows ready-to-continue wording while work is not being claimed complete', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    expectPass(runGuard({
      hook_event_name: 'Stop',
      last_assistant_message: 'I am ready to continue after checking the next step.',
      cwd,
    }));
  });

  it('reports real file line numbers for tracked-file blockers', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), [
      'export const ok = true;',
      '',
      'export function later() {',
      '  const value = 1;',
      '  return value;',
      '  // TODO: implement blocker',
      '}',
    ].join('\n'));

    const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd });

    expect(result.decision).toBe('block');
    expect(result.reason).toContain('index.ts:6');
  });

  it.each([
    'Готово, всё работает.',
    'Сделано: миграция выполнена.',
    'Я исправил ошибку и починил тест.',
    '**Готово**. Проверить ещё раз?',
    'Готов к ревью.',
    'Сделано.',
    'Миграция выполнена.',
    'Выполнено.',
    'Я исправил ошибку.',
    'Исправлено.',
    'Баг исправлен.',
    'Починил тест.',
    'Починено.',
    'Пофиксили тест.',
    'Реализовано.',
    'Доделано.',
    'Завершено.',
    'Устранено.',
    'Всё работает.',
    'Работает стабильно.',
    'Всё в порядке.',
    'Изменения готовы к\nревью.',
    'Готово\n\nПроверить?',
    '- Готово\n- Проверить?',
    'Готово  \nПроверить?',
    '## Готово\nПроверить ещё раз?',
    'Статус\r\n  ### **Готово**\r\nПроверить?',
    'Будет готово завтра. Исправил ошибку.',
  ])('blocks a TODO when the reply claims completion in Russian: %s', (message) => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    expect(runGuard({ hook_event_name: 'Stop', last_assistant_message: message, cwd }).decision).toBe('block');
  });

  it.each([
    'Пока не готово, осталась вторая часть.',
    'Пока не\nготово, осталась вторая часть.',
    'Пока **не\r\nготово**, осталась вторая часть.',
    'Всё работает\nкорректно?',
    'Пока не **готово**, осталась вторая часть.',
    '__Не__ *исправил* ошибку.',
    'Почти __готово__.',
    'Почти готово, дорабатываю тесты.',
    'Пока не готово. Будет готово после замены заглушки.',
    'Изменения будут\nготовы к ревью завтра.',
    'Готово будет завтра.',
    'Готово?',
    'Готово к ревью?',
    'Всё работает корректно?',
    'Исправил ли я ошибку, ещё проверяю.',
    'Сделал первую часть, перехожу ко второй.',
  ])('does not treat a negated, asked or partial Russian reply as a completion claim: %s', (message) => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    expectPass(runGuard({ hook_event_name: 'Stop', last_assistant_message: message, cwd }));
  });

  it('allows TODO blockers while work is not being claimed complete', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    expectPass(runGuard({
      hook_event_name: 'Stop',
      last_assistant_message: 'I found the next implementation step and will continue after checking tests.',
      cwd,
    }));
  });

  it('finds the blocker among many changed tracked files with one batched diff', () => {
    const cwd = makeRepo();
    for (let index = 0; index < 60; index += 1) {
      writeFileSync(join(cwd, `module-${index}.ts`), `export const value${index} = ${index};\n`);
    }
    mkdirSync(join(cwd, 'nested', 'deeper'), { recursive: true });
    writeFileSync(join(cwd, 'nested', 'deeper', 'late.ts'), 'export const late = 1;\n');
    execFileSync('git', ['add', '.'], { cwd });
    execFileSync('git', ['commit', '-m', 'many files'], { cwd, stdio: 'ignore' });
    for (let index = 0; index < 60; index += 1) {
      writeFileSync(join(cwd, `module-${index}.ts`), `export const value${index} = ${index + 1};\n`);
    }
    writeFileSync(join(cwd, 'nested', 'deeper', 'late.ts'), 'export const late = 1;\n// TODO: implement the rest\n');

    const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd });

    expect(result.decision).toBe('block');
    expect(result.reason).toContain('nested/deeper/late.ts:2');
  });

  it.each(['fails', 'omits the path'])('checks only added lines when the batch %s', (mode) => {
    const cwd = makeRepo();
    const old = '// TODO: implement later\n';
    writeFileSync(join(cwd, 'index.ts'), old);
    execFileSync('git', ['commit', '-am', 'old todo'], { cwd, stdio: 'ignore' });

    // Intercept only the batch; discovery and the per-file fallback use real Git.
    const preload = join(cwd, 'batch.cjs');
    writeFileSync(preload, `
      const cp = require('node:child_process');
      const exec = cp.execFileSync;
      cp.execFileSync = (cmd, args, opts) => {
        if (cmd === 'git' && args[0] === 'diff' && args.includes('--no-renames')) {
          require('node:fs').appendFileSync(__dirname + '/batch.log', 'batch\\n');
          if (process.env.BATCH_MODE === 'fails') throw new Error('batch failed');
          return '';
        }
        return exec(cmd, args, opts);
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const env = { NODE_OPTIONS: `--require "${preload.replaceAll('\\', '/')}"`, BATCH_MODE: mode };
    const input = guardInput('Implemented and complete.', { cwd });
    writeFileSync(join(cwd, 'index.ts'), old + 'export const x = 1;\n');
    expectPass(runGuard(input, env));
    writeFileSync(join(cwd, 'index.ts'), old + '// TODO: implement the rest\n');
    const result = runGuard(input, env);
    expect(result.decision).toBe('block');
    expect(result.reason).toContain('index.ts:2');
    expect(result.reason).not.toContain('index.ts:1');
    expect(readFileSync(join(cwd, 'batch.log'), 'utf8')).toBe('batch\nbatch\n');
  });

  it('scans added lines in UTF-16 source through the configured Git textconv', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, '.gitattributes'), '*.cs diff=utf16\n');
    writeFileSync(join(cwd, 'decode.cjs'),
      "process.stdout.write(require('node:fs').readFileSync(process.argv[2], 'utf16le'));");
    execFileSync('git', ['config', 'diff.utf16.textconv', 'node decode.cjs'], { cwd });
    const old = '// TODO: implement later\n';
    writeFileSync(join(cwd, 'Source.cs'), old, 'utf16le');
    execFileSync('git', ['add', '.'], { cwd });
    execFileSync('git', ['commit', '-m', 'encoded source'], { cwd, stdio: 'ignore' });
    writeFileSync(join(cwd, 'Source.cs'), old + '// TODO: implement the rest\n', 'utf16le');
    const result = runGuard(guardInput('Implemented and complete.', { cwd }));
    expect(result.decision).toBe('block');
    expect(result.reason).toContain('Source.cs:2');
    expect(result.reason).not.toContain('Source.cs:1');
  });

  it('does not report a blocker that was already committed before the change', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'old.ts'), 'export const old = 1;\n// TODO: implement later\n');
    execFileSync('git', ['add', '.'], { cwd });
    execFileSync('git', ['commit', '-m', 'old todo'], { cwd, stdio: 'ignore' });
    writeFileSync(join(cwd, 'old.ts'), 'export const old = 2;\n// TODO: implement later\n');

    expectPass(runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd }));
  });

  it('reads a tracked file with a non-ASCII name from the batched diff', () => {
    const cwd = makeRepo();
    // With the default core.quotePath, git quotes this name in --name-only as well,
    // and the guard skips the file on dev too. Pin the setting so the test checks
    // the batched parse and does not depend on the machine's git config.
    execFileSync('git', ['config', 'core.quotePath', 'false'], { cwd });
    writeFileSync(join(cwd, 'файл.ts'), 'export const x = 1;\n');
    execFileSync('git', ['add', '.'], { cwd });
    execFileSync('git', ['commit', '-m', 'unicode name'], { cwd, stdio: 'ignore' });
    writeFileSync(join(cwd, 'файл.ts'), 'export const x = 1;\n// TODO: implement this\n');

    const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd });

    expect(result.decision).toBe('block');
    expect(result.reason).toContain('TODO');
  });

  it('allows detector and test fixture literals that mention blocker patterns', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'fixtures.ts'), [
      'const regex = /\\b(?:stub|placeholder|not implemented|unimplemented)\\b/i;',
      'const sampleTodo = "// TODO: implement fixture";',
      'const skippedTestFixture = "test.skip(\'covers fixture\', () => {})";',
    ].join('\n'));

    expectPass(runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd }));
  });

  it('blocks an unimplemented throw whose message is a string literal', () => {
    for (const body of [
      'export function f() {\n  throw new Error("Not implemented");\n}\n',
      "export function f() {\n  throw new Error('TODO: wire up');\n}\n",
      'export function f() {\n  throw new Error(`stub`);\n}\n',
    ]) {
      const cwd = makeRepo();
      writeFileSync(join(cwd, 'index.ts'), body);
      const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd });
      expect(result.decision).toBe('block');
      expect(result.reason).toContain('unimplemented throw');
    }
  });

  it('blocks a placeholder or skipped test that sits before a trailing // comment', () => {
    const cases: Array<[string, string, string]> = [
      ['index.ts', 'export function f() {\n  return null;// stub\n}\n', 'placeholder return'],
      ['index.ts', 'export function f() {\n  return undefined;// TODO\n}\n', 'placeholder return'],
      ['index.test.ts', "test.skip('x', () => {});// flaky\n", 'skipped test'],
      ['index.test.ts', "it.only('x', () => {});// debug\n", 'focused test'],
    ];
    for (const [path, body, kind] of cases) {
      const cwd = makeRepo();
      writeFileSync(join(cwd, path), body);
      const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd });
      expect(result.decision).toBe('block');
      expect(result.reason).toContain(kind);
    }
  });

  it('reads code after a block comment, a spaced division and a spaced trailing comment', () => {
    const cases: Array<[string, string, string]> = [
      ['index.ts', 'export function f() {\n  /* TODO: implement auth */\n  return 1;\n}\n', 'placeholder TODO'],
      ['index.ts', 'export function f() {\n  return null; // stub\n  return 1;\n}\n', 'placeholder return'],
      ['index.test.ts', "const r = a / b; test.skip('x', () => {});\n", 'skipped test'],
    ];
    for (const [path, body, kind] of cases) {
      const cwd = makeRepo();
      writeFileSync(join(cwd, path), body);
      const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd });
      expect(result.decision).toBe('block');
      expect(result.reason).toContain(kind);
    }
  });

  it('reads a TODO after an apostrophe inside a line comment', () => {
    const cases: Array<[string, string, string]> = [
      ['index.ts', "export function next() {\n  // don't forget: TODO: implement auth\n  return 1;\n}\n", 'placeholder TODO'],
      ['app.py', "# don't ship yet, TODO: implement auth\n", 'placeholder TODO'],
      ['index.ts', "export function next() {\n  // it's a placeholder implementation for now\n  return 1;\n}\n", 'placeholder implementation'],
    ];
    for (const [path, body, kind] of cases) {
      const cwd = makeRepo();
      writeFileSync(join(cwd, path), body);
      const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd });
      expect(result.decision).toBe('block');
      expect(result.reason).toContain(kind);
    }
  });

  it('does not let a question clause count as an English completion claim', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    expectPass(runGuard({
      hook_event_name: 'Stop',
      last_assistant_message: 'Should I finish the TODO in index.ts before this is done?',
      cwd,
    }, QUESTION_EXEMPT_ON));
    expect(runGuard({
      hook_event_name: 'Stop',
      last_assistant_message: 'Should I finish the TODO first? Everything is fixed now.',
      cwd,
    }).decision).toBe('block');
  });

  it('keeps a dotted file name inside its clause when deciding a question', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    for (const question of ['Is this done in index.ts?', 'Is the fix finished in src/a.ts?']) {
      expectPass(runGuard({ hook_event_name: 'Stop', last_assistant_message: question, cwd }, QUESTION_EXEMPT_ON));
    }
    expect(runGuard({
      hook_event_name: 'Stop',
      last_assistant_message: 'Fixed in index.ts.',
      cwd,
    }).decision).toBe('block');
  });

  it('reads a slash after an arrow, an and-operator or a negation as a regex literal', () => {
    for (const body of [
      'export const hits = (lines: string[]) => lines.filter(l => /TODO: implement/.test(l));\n',
      'export function ok(s: string) {\n  return s.length > 0 && /TODO: fix/.test(s);\n}\n',
      'export function ok(s: string) {\n  if (!/TODO: stub/.test(s)) return 1;\n  return 2;\n}\n',
    ]) {
      const cwd = makeRepo();
      writeFileSync(join(cwd, 'index.ts'), body);
      expectPass(runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd }));
    }
  });

  it('does not read an unimplemented throw that sits in a string or a comment', () => {
    for (const body of [
      "const sample = \"throw new Error('TODO')\";\n",
      '// throw new Error("Not implemented");\nexport const ok = 1;\n',
      '/* throw new Error("stub"); */\nexport const ok = 2;\n',
      '/**\n * throw new Error("Not implemented");\n */\nexport const ok = 3;\n',
      "const fixture = 'export function f() {\\n  throw new Error(\"Not implemented\");\\n}\\n';\n",
    ]) {
      const cwd = makeRepo();
      writeFileSync(join(cwd, 'index.ts'), body);
      expectPass(runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd }));
    }
  });

  it('blocks a completion claim that shares a clause with a trailing question', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    for (const message of ['Done, want me to push?', 'Everything is fixed, anything else?']) {
      expect(runGuard({ hook_event_name: 'Stop', last_assistant_message: message, cwd }).decision).toBe('block');
    }
  });

  it('blocks a completion claim that shares an auxiliary question clause with a question', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    for (const message of ['Should be fixed now, can you retry?', 'Have implemented all of it, want me to push?']) {
      expect(runGuard({ hook_event_name: 'Stop', last_assistant_message: message, cwd }).decision).toBe('block');
    }
  });

  it('passes an auxiliary question that makes no completion claim', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    for (const question of ['Should I push the branch?', 'Have you checked the other branch?']) {
      expectPass(runGuard({ hook_event_name: 'Stop', last_assistant_message: question, cwd }));
    }
  });

  it('treats a question closed by brackets, quotes or !? marks as a question', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    for (const question of ['(Is it done in the other file?)', '"Should I mark it done?"', 'Is it done?!', 'Is it done?"']) {
      expectPass(runGuard({ hook_event_name: 'Stop', last_assistant_message: question, cwd }, QUESTION_EXEMPT_ON));
    }
  });

  it.each([undefined, '0'])('blocks an English completion claim inside a question clause when OMC_DRIFT_GUARD_QUESTION_EXEMPT is %s (dev behavior)', (value) => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');
    const env: Record<string, string> = value === undefined ? {} : { OMC_DRIFT_GUARD_QUESTION_EXEMPT: value };

    for (const message of [
      "Should I say it's fixed, can you retry?",
      'Should now be fixed, can you retry?',
      "Can confirm it's fixed, want me to push?",
      'Is it done?!',
    ]) {
      const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: message, cwd }, env);
      expect(result.decision, message).toBe('block');
      expect(result.reason, message).toContain('placeholder TODO');
    }
  });

  it('keeps the question exemption for those clauses when OMC_DRIFT_GUARD_QUESTION_EXEMPT=1', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    for (const message of [
      "Should I say it's fixed, can you retry?",
      'Should now be fixed, can you retry?',
      "Can confirm it's fixed, want me to push?",
      'Is it done?!',
    ]) {
      expectPass(runGuard({ hook_event_name: 'Stop', last_assistant_message: message, cwd }, QUESTION_EXEMPT_ON));
    }
  });

  it('reads a TODO after an apostrophe inside a block comment', () => {
    const cases: Array<[string, string]> = [
      ['index.ts', "export function next() {\n  /* don't ship: TODO: implement auth */\n  return 1;\n}\n"],
      ['index.ts', "/**\n * it's a TODO: implement auth\n */\nexport const next = 1;\n"],
    ];
    for (const [path, body] of cases) {
      const cwd = makeRepo();
      writeFileSync(join(cwd, path), body);
      const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd });
      expect(result.decision).toBe('block');
      expect(result.reason).toContain('placeholder TODO');
    }
  });

  it('reads a line comment after a path, a postfix increment or a shell home path', () => {
    const cases: Array<[string, string]> = [
      ['deploy.sh', './deploy.sh   # TODO: implement rollback\n'],
      ['index.ts', 'export const half = i++ / 2; // TODO: implement follow-up\n'],
      ['setup.sh', 'cd ~/proj # TODO: implement rollback\n'],
    ];
    for (const [path, body] of cases) {
      const cwd = makeRepo();
      writeFileSync(join(cwd, path), body);
      const result = runGuard({ hook_event_name: 'Stop', last_assistant_message: 'Implemented and complete.', cwd });
      expect(result.decision).toBe('block');
      expect(result.reason).toContain('placeholder TODO');
    }
  });

  it.each([
    '작업을 모두 완료했습니다.',
    '버그를 고쳤습니다.',
    '버그를 **고쳤습니다**.',
    '버그를 __고쳤습니다__.',
    '구현을 마쳤어요.',
    '**구현 완료** ✅',
    '__구현 완료__ ✅',
    '리뷰 준비가 됐습니다.',
    '이제 다 됐습니다.',
    '해결됨',
    '작업완료.',
    '## 작업 완료\n\n변경 사항을 정리했습니다.',
  ])('blocks a TODO when the reply claims completion in Korean: %s', (message) => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    expect(runGuard({ hook_event_name: 'Stop', last_assistant_message: message, cwd }).decision).toBe('block');
  });

  it.each([
    '아직 완료하지 못했습니다.',
    '거의 완료했습니다. 테스트를 보강하고 있습니다.',
    '문제의 일부를 해결했습니다. 나머지는 이어서 하겠습니다.',
    '완료했나요?',
    '고쳤어요?',
    '**고쳤어요**?',
    '미완료.',
    '못 고쳤습니다. 원인을 더 찾겠습니다.',
    '못 **고쳤습니다**. 원인을 더 찾겠습니다.',
    '__못__ 고쳤습니다. 원인을 더 찾겠습니다.',
    '설정의 구현됨_여부 값을 읽고 있습니다.',
    '아직 "완료했습니다"라고 말할 수 없습니다.',
    '아직 “완료했습니다”라고 할 수 없습니다.',
    '거의 구현완료. 테스트를 보강하고 있습니다.',
    '일부 작업완료.',
    '거의 **완료했습니다**. 테스트를 보강하고 있습니다.',
    '완료했다면 알려 주세요.',
    '파일을 수정했습니다. 이제 테스트를 실행하겠습니다.',
    '이제 테스트할 준비가 됐습니다.',
  ])('does not treat a negated, asked, partial, conditional or progress Korean reply as a completion claim: %s', (message) => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');

    expectPass(runGuard({ hook_event_name: 'Stop', last_assistant_message: message, cwd }));
  });

  it('checks a Korean claim after long underscore rule lines well within the hook timeout', () => {
    const cwd = makeRepo();
    writeFileSync(join(cwd, 'index.ts'), 'export function next() {\n  // TODO: implement follow-up\n  return 1;\n}\n');
    const rule = '_'.repeat(120);
    const env = { ...process.env };
    delete env.DISABLE_OMC;
    delete env.OMC_SKIP_HOOKS;

    const output = execFileSync(process.execPath, [SCRIPT], {
      input: JSON.stringify({ hook_event_name: 'Stop', last_assistant_message: `${rule}\n\n${rule}\n\n고쳤습니다.`, cwd }),
      encoding: 'utf8',
      env,
      timeout: 2500,
    });

    expect((JSON.parse(output) as GuardResult).decision).toBe('block');
  });

  it('does not load the plan turn guard module unless OMC_PLAN_TURN_GUARD=1, and fails open when it cannot load', () => {
    // A hooks directory whose plan-turn-guard.mjs throws at load, as the state-lock bridge does on a version mismatch.
    const hooksDir = mkdtempSync(join(tmpdir(), 'omc-workflow-drift-broken-lib-'));
    mkdirSync(join(hooksDir, 'lib'), { recursive: true });
    writeFileSync(join(hooksDir, 'workflow-drift-guard.mjs'), readFileSync(SCRIPT));
    for (const name of ['stdin.mjs', 'windows-search.mjs', 'completion-claim.mjs', 'stop-primary.mjs', 'stop-reasons.mjs']) {
      writeFileSync(join(hooksDir, 'lib', name), readFileSync(join(ROOT, 'scripts', 'lib', name)));
    }
    writeFileSync(join(hooksDir, 'lib', 'plan-turn-guard.mjs'), "throw new Error('bridge identity mismatch');\n");

    for (const planTurnGuard of [undefined, '1']) {
      const env = { ...process.env };
      delete env.DISABLE_OMC;
      delete env.OMC_SKIP_HOOKS;
      delete env.OMC_PLAN_TURN_GUARD;
      if (planTurnGuard !== undefined) env.OMC_PLAN_TURN_GUARD = planTurnGuard;

      const output = execFileSync(process.execPath, [join(hooksDir, 'workflow-drift-guard.mjs')], {
        input: JSON.stringify(guardInput('Should I proceed?')),
        encoding: 'utf8',
        env,
      });

      expectPass(JSON.parse(output) as GuardResult);
    }
  });
});

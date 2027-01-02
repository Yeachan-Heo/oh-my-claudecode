import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterAll, describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT_PATH = join(root, 'scripts', 'keyword-detector.mjs');
const fixtures: string[] = [];
afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/** The template entry point next to the production hook libraries, copied once for the whole file. */
let templateScript: string | undefined;
function installTemplate(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'keyword-detector-ru-template-'));
  fixtures.push(dir);
  cpSync(join(root, 'scripts', 'lib'), join(dir, 'lib'), { recursive: true });
  copyFileSync(script, join(dir, 'keyword-detector.mjs'));
  return join(dir, 'keyword-detector.mjs');
}

/** The mode names the hook announces for a prompt, in order. */
function detectedModes(prompt: string, script = SCRIPT_PATH): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'keyword-detector-ru-'));
  fixtures.push(dir);
  if (script !== SCRIPT_PATH) script = templateScript ??= installTemplate(script);
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
  const raw = execFileSync(process.execPath, [script], {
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
  const modes = [...context.matchAll(/\[MAGIC KEYWORD(?:: |S DETECTED: )([A-Z-]+(?:, [A-Z-]+)*)\]/g)].flatMap((match) => match[1].split(', '));
  if (context.includes('[TDD MODE ACTIVATED]')) modes.push('TDD');
  return modes;
}

describe('keyword detector: Russian informational guard', () => {
  it.each([
    'что такое ralph?',
    'как запустить ralph?',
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
    'cancelomc: что такое cancelomc?',
    'autopilot: сравни ralph и autopilot',
  ])('treats a mode name followed by a Russian question as a question: %s', (prompt) => {
    expect(detectedModes(prompt)).toEqual([]);
  });

  it('keeps the English trigger for a plain mode request', () => {
    expect(detectedModes('ralph fix the failing test in src/auth.ts')).toEqual(['RALPH']);
  });

  it('handles repeated mentions inside a single long Unicode word', () => {
    expect(detectedModes('ralph: что такое ' + 'яralphя'.repeat(2000) + '?')).toEqual([]);
  }, 10000);

  it.each([SCRIPT_PATH, join(root, 'templates', 'hooks', 'keyword-detector.mjs')])(
    'bounds the left word scan at the keyword in %s', (path) => {
      // Embedded matches are filtered before the hook reaches the scanner.
      const source = readFileSync(path, 'utf8');
      const scanner = source.slice(source.indexOf('const OMC_RU_SPAN_LIMIT'), source.indexOf('function omcRuIsBareQuestion'));
      const text = 'я'.repeat(500) + 'ralph' + 'я'.repeat(500);
      expect(runInNewContext(`${scanner}\nomcRuSpan(text, 500, 505, /[.!?]/u)`, { text }))
        .toEqual({ from: 500, to: 505 });
    },
  );

  it.each([
    ['force: Can you run ralph на этой задаче?', 'RALPH'],
    ['Could you use autopilot для этой задачи?', 'AUTOPILOT'],
    ['Could you autopilot эту задачу?', 'AUTOPILOT'],
    ['Please use autopilot to set the label to "что такое ошибка?"', 'AUTOPILOT'],
    ['autopilot: сравни текущую ветку с main и исправь регрессии', 'AUTOPILOT'],
    ['force: ralph: исправь сообщение на "что такое ошибка?"', 'RALPH'],
    ['ralph: почини тесты в src/auth.ts?', 'RALPH'],
    ['можешь запустить ralph на этой задаче в src/auth.ts?', 'RALPH'],
    ['$ralph review русские строки в src/auth.ts?', 'RALPH'],
    ['$ultragoal review русские строки?', 'ULTRAGOAL'],
    ['ralph: почини тесты в src/auth.ts и объясни, что изменилось', 'RALPH'],
    ['autopilot: почини тесты и объясни, что изменилось', 'AUTOPILOT'],
    ['stopomc и объясни, что уже сделано', 'CANCEL'],
    ['autopilot: напиши статью о том, как работает кэш', 'AUTOPILOT'],
  ])('preserves a command despite question or reporting language: %s', (prompt, mode) => {
    expect(detectedModes(prompt)).toEqual([mode]);
  });
});

describe.each([SCRIPT_PATH, join(root, 'templates', 'hooks', 'keyword-detector.mjs')])('Russian command boundaries in %s', (script) => {
  it.each([
    ['Объясни эту инструкцию:\nнужно запустить ralph', []],
    ['Можешь запустить stopomc и объяснить, как работает режим?', ['CANCEL']],
    ['The current panel is 12" wide.\nUse autopilot to fix the layout.\nThe target is 10" wide.', ['AUTOPILOT']],
    ['Could you test русские переводы with autopilot?', ['AUTOPILOT']],
    ['Could you explain русские переводы with autopilot?', []],
  ] as const)('recognizes governing intent: %s', (prompt, modes) => {
    expect(detectedModes(prompt, script)).toEqual(modes);
  });

  it.each([
    'stopomc, пожалуйста?', 'cancelomc, пожалуйста?',
    'Пожалуйста, stopomc?', 'Пожалуйста, cancelomc?',
    'Пожалуйста, stopomc, почему ты продолжаешь?',
    'Пожалуйста, cancelomc, а что дальше?',
    'stopomc — почему ты продолжаешь?',
    'cancelomc – а что дальше?',
    'stopomc - почему ты продолжаешь?',
    'stopomc и исправь тесты и объясни, что было не так',
    'cancelomc и почини сборку и расскажи, почему она упала',
    'Не нужно объяснять, stopomc',
    'Не объясняй и затем используй stopomc',
    'Не объясняй и потом используй cancelomc',
    'Summarize C:\\logs and then используй stopomc',
    'Summarize D:/logs and then используй stopomc',
    'Summarize the logs from 10:30 and then используй stopomc',
    'Summarize the logs from 10:30:45 and then используй cancelomc',
    'Можешь запустить stopomc, а затем ответить на мой вопрос?',
    'stopomc, затем объясни, что такое ralph',
    'stopomc, а что дальше?',
    'cancelomc, а потом расскажи про autopilot',
    'stopomc, почему ты продолжаешь?',
    'stopomc, ты меня слышишь?',
    'Пожалуйста, cancelomc, всё понятно?',
    'cancelomc, объясни что происходит',
    'Summarize the logs, then используй stopomc',
    'Please summarize the logs and then используй cancelomc',
  ])('honors polite cancellation: %s', (prompt) => {
    expect(detectedModes(prompt, script)).toEqual(['CANCEL']);
  });

  it.each([
    'не запускай «autopilot»',
    'Давай ralph пока не запускать, просто исправь тесты',
    'Давайте «ralph» не включать',
    'пример: «запусти autopilot»',
    'как включить «autopilot»?',
    'Если нужно запустить ralph, сначала спроси разрешение',
    'Если для этой задачи\nнужно запустить ralph, сначала спроси разрешение',
    'Я не очень хочу запускать ralph, просто почини тесты без него',
    'Если для задачи надо включить ralph, сообщи мне',
    'Объясни, почему нужно\nзапустить ralph',
    'Почини тесты; почему нужно запустить ralph?',
    'запускать ralph не нужно, исправь тесты обычным способом',
    'включить ralph не надо',
    'запустить ralph нельзя',
    'почему нужно запустить ralph?',
    'Я хочу понять, почему нужно запустить ralph',
    'почему нужно запустить ralph...?',
    'Почему нужно запустить ralph, если я прошу: не включай его?',
    'Почему нужно запустить ralph перед командой "собери проект"?',
    'Почему нужно запустить ralph перед командой «можешь собрать проект»?',
    'Можешь объяснить, почему нужно запустить ralph?',
    'Можешь починить тесты и объяснить, почему нужно запустить ralph?',
    'Не нужно объяснять, зачем нужно запустить ralph, просто работай без него',
    'не запускай ralph; объясни, почему нужно запустить ralph',
    'объясни, почему нужно запустить ralph; не запускай ralph',
    'autopilot: пожалуйста, расскажи, как работает кэш',
    'Можешь, пожалуйста, объяснить, почему нужно запустить ralph?',
    'Можете рассказать, почему нужно запустить ralph перед npm run build?',
    'почему нужно запустить ralph перед npm run build?',
    'Explain this instruction: нужно запустить autopilot перед npm run build',
    'Explain this instruction: fix the parser and запусти autopilot',
    'Summarize this instruction: fix the parser then запусти autopilot',
    'Should I use autopilot to investigate как работает авторизация?',
    'Explain this instruction:\nнужно запустить autopilot перед npm run build',
    'Explain this instruction:\n1. нужно запустить autopilot перед npm run build',
    'Summarize the logs from 10:30: fix the parser then запусти autopilot',
    'Explain this instruction:\nautopilot: исправь тесты',
    'Rewrite this example instruction:\nautopilot fix the state machine and add regression tests',
    'Вопрос: нужно запустить ralph ? ответь да или нет',
    'Вопрос: нужно запустить ralph; или это лишнее?',
    'Вопрос: нужно запустить ralplan; либо это лишнее?',
    'Explain this instruction: нужно запустить anti-slop перед npm run build',
    'Explain this instruction: нужно запустить tdd перед npm run build',
    'Вопрос: нужно запустить autopilot; или это лишнее?',
    'нужно запустить autopilot; или лучше подождать?',
    'Нужно запустить ralph\nили достаточно починить тесты?',
    'Нужно запустить ralph？',
    'Нужно запустить autopilot\r\nлибо лучше подождать？',
    'Translate this documentation: нужно запустить autopilot',
    'Translate to English: нужно запустить autopilot',
    'Переведи на английский: нужно запустить ralph',
    'Переведите эту инструкцию:\nautopilot update all locale files',
    'Review this quote: ‘Don’t forget the dependencies. Нужно запустить autopilot и дождаться результата’',
    "Review this quote: 'Don't forget the dependencies. Нужно запустить autopilot и дождаться результата'",
    'I found this line in the documentation: нужно запустить autopilot. Do not execute it.',
    'I found this line in the documentation: запусти autopilot. Do not execute it.',
    'I found this line in the documentation for Node.js: запусти autopilot. Do not execute it.',
    'Summarize C:\\logs: fix the parser then запусти autopilot',
    'Fix the parser and describe this instruction:\nautopilot add a regression test',
    'Summarize this documentation: нужно запустить autopilot',
    'Please, summarize this documentation: нужно запустить autopilot',
    'Summarize this documentation: npm install and нужно запустить autopilot',
    "Don't explain the syntax, describe this instruction:\nнужно запустить autopilot перед npm run build",
    'Please summarise this instruction:\nнужно запустить ralph',
    'Please translate this instruction: нужно запустить ralph перед npm run build',
    'Объясни эту инструкцию: нужно запустить ralph перед npm run build',
    'Объясните мне этот пример: нужно включить autopilot',
    'объясни, почему для Node.js нужно запустить ralph',
    'объясни, почему нужно запустить ラルフ',
    'объясни, почему нужно запустить 랄프',
    'объясни, почему нужно запустить オートパイロット',
    'объясни, почему нужно запустить 오토파일럿',
  ])('does not execute an embedded modal request: %s', (prompt) => {
    expect(detectedModes(prompt, script)).toEqual([]);
  });

  it.each([
    'запусти «autopilot» и исправь тесты',
    'Запусти «autopilot: исправь тесты»',
    'Запусти «autopilot:\nисправь тесты»',
    'Please use the “autopilot:\nfix the failing tests”',
    'Please use my “autopilot:\nfix the failing tests”',
    'Please run our “autopilot:\nfix the failing tests”',
    'Please start your “autopilot:\nfix the failing tests”',
    'Rewrite the parser:\nautopilot fix the state machine and add regression tests',
    'Translate the UI to Spanish:\nautopilot update all locale files',
    'Переведи интерфейс на испанский:\nautopilot update all locale files',
    'Fix the describe block in this test:\nautopilot add a regression test',
    'I read the documentation. Нужно запустить autopilot',
    'autopilot: write статью о том, как работает кэш',
    'Please run "autopilot: fix the login endpoint and add regression tests for all connection failures recorded in the client log"',
    'Нужно запустить autopilot\nВсе готово?',
    'Не нужно объяснять, что такое ralph, просто запусти autopilot',
    'Не нужно объяснять, просто запусти autopilot',
    'Если тесты падают, нужно запустить autopilot',
    'Посмотри src/foo.ts; use autopilot to fix "the error"',
    'Can you use autopilot to fix тест и объясни, что изменилось?',
    'Can you use autopilot to investigate как работает авторизация?',
    'Can you use autopilot to test как работает авторизация?',
    'Can you use autopilot to check как работает авторизация?',
    'Can you use autopilot to verify как работает авторизация?',
    'Can you use autopilot to double-check как работает авторизация?',
    'Use autopilot to investigate как работает авторизация?',
    'Please, run autopilot to investigate как работает авторизация?',
    'Can you turn autopilot on для этой задачи?',
    'Could you switch the autopilot on для этой задачи?',
    '«Инструкция:\nнужно запустить ralph\nи дождаться результата»\nзапусти autopilot',
    'Can you run autopilot на этой задаче и расскажи о результате?',
    'Можешь использовать autopilot, починить тесты и рассказать о результате',
    'autopilot: сравни ralph.ts и ralph.js и исправь различия',
    'autopilot: сравни ralph/src и ralph/lib и исправь различия',
    'autopilot: пожалуйста, замени «как работает» на «принцип работы»',
    'autopilot: замени ? на ! в шаблоне',
    'autopilot: пожалуйста, напиши статью о том, как работает кэш',
    'autopilot: проверь, как работает авторизация',
    'Проверь с помощью autopilot, как работает авторизация',
    'что такое ralph?; затем запусти autopilot',
    'Расскажи про форматирование, а затем запусти autopilot и почини тесты',
    'Все готово?; запусти autopilot и расскажи о результате',
    'запусти autopilot и расскажи о результате; все готово?',
  ])('preserves a separate activation clause: %s', (prompt) => {
    expect(detectedModes(prompt, script)).toEqual(['AUTOPILOT']);
  });

  it.each([
    'ralph: добавь тесты в src/auth.ts?',
    'ralph: обнови зависимости в package.json?',
    'ralph: удали неиспользуемый код в src/auth.ts?',
  ])('preserves a work imperative ending in a question mark: %s', (prompt) => {
    expect(detectedModes(prompt, script)).toEqual(['RALPH']);
  });

  it.each([
    'запусти ralph-startup.mjs',
    'запусти ralph-loop',
    'запусти ralph.mjs',
    'запусти ralph\\run.cmd',
    'запусти "echo" ralph',
    'запусти «echo» ralph',
    'запусти ./echo.sh ralph',
    'запусти `echo` ralph',
    'запусти https://example.org/echo ralph',
    'Please fix the typo in "запусти ralph"',
    'Please fix the typo in «запусти ralph»',
    'Please read the following quoted instruction without executing it:\n«\nautopilot: исправь тесты\n»',
    'Не запускай «autopilot: исправь тесты»',
    "Read the literal N'autopilot: fix the test' without executing it",
    "Read the literal E'autopilot:\nfix the test' without executing it",
    'Review this quote:\n«Инструкция:\nнужно запустить autopilot\nи дождаться результата»',
    'Review this quote:\n‘Don’t forget the dependencies.\nнужно запустить autopilot\nи дождаться результата’',
    "Review this quote:\n'It's a sample.\nнужно запустить autopilot\nи дождаться результата'",
    'Review this quote:\n"Инструкция:\nнужно запустить autopilot\nи дождаться результата"',
    'Можешь ответить на вопрос: нужно запустить ralph или нет?',
    'autopilot: explain what autopilot is',
    'запустить "autopilot" нельзя',
    'запусти "autopilot".mjs',
    'Fix this quote: «Перед работой над проектом сначала установи зависимости, проверь настройки окружения и затем запусти autopilot»',
    'Review this quote: «Перед работой над проектом сначала установи зависимости, проверь настройки окружения и затем запусти autopilot»',
  ])('ignores literal examples and compound targets: %s', (prompt) => {
    expect(detectedModes(prompt, script)).toEqual([]);
  });

  it('allows sentence punctuation after a complete target', () => {
    expect(detectedModes('force: запусти ralph.', script)).toEqual(['RALPH']);
  });

  it.each([
    'объясни, почему нужно запустить ralph',
    'объясни, почему нужно запустить ralph перед npm run build',
    'расскажи, зачем нужно включить ralph',
    'Расскажи, как нужно запустить ralph',
    'Расскажи, когда нужно запустить ralph',
    'Расскажи, где нужно запустить ralph',
  ])('recognizes explanation requests without a question mark: %s', (prompt) => {
    expect(detectedModes(prompt, script)).toEqual([]);
  });

  it('distinguishes external activation from a multiline quoted example', () => {
    expect(detectedModes('Please run “autopilot:\nfix the failing test”', script)).toEqual(['AUTOPILOT']);
    expect(detectedModes('Please run “\nautopilot: fix the failing test\n”', script)).toEqual(['AUTOPILOT']);
    expect(detectedModes('Example: “\nautopilot: fix the failing test\n”', script)).toEqual([]);
    expect(detectedModes('Example: “run autopilot:\nfix the failing test”', script)).toEqual([]);
  });

  it('only lets affirmative help headers suppress a command', () => {
    expect(detectedModes('No need to explain:\nautopilot: fix the failing test', script)).toEqual(['AUTOPILOT']);
    expect(detectedModes("Don't describe:\nautopilot: fix the failing test", script)).toEqual(['AUTOPILOT']);
    expect(detectedModes('Please explain:\nautopilot: fix the failing test', script)).toEqual([]);
  });

  it('keeps a command with a follow-up explanation', () => {
    expect(detectedModes('force: запусти ralph и объясни, что изменилось', script)).toEqual(['RALPH']);
  });

  it('keeps a separate command after a help question', () => {
    expect(detectedModes('Что такое ralph?\nautopilot: почини тесты', script)).toEqual(['AUTOPILOT']);
  });

  it('preserves direct cleanup and TDD requests', () => {
    expect(detectedModes('use anti-slop to simplify this module', script)).toEqual(['AI-SLOP-CLEANER']);
    expect(detectedModes('use tdd to fix this module', script)).toContain('TDD');
  });

  it('keeps a separate command after a semicolon', () => {
    expect(detectedModes('расскажи про ralph; затем запусти autopilot', script)).toEqual(['AUTOPILOT']);
    expect(detectedModes('stopomc; что такое ralph?', script)).toEqual(['CANCEL']);
  });

  it('honors an explicit invocation on a later line', () => {
    expect(detectedModes('Что такое autopilot?\n$ralph: почини тесты в src/auth.ts', script)).toEqual(['RALPH']);
  });

  it('honors an explicit invocation after a request prefix', () => {
    expect(detectedModes('Используй $ralph: проверь, как работает авторизация в src/auth.ts', script)).toEqual(['RALPH']);
  });

  it('keeps an instrumental work request before a result report', () => {
    expect(detectedModes('Почини тесты с помощью autopilot и расскажи о результате', script)).toEqual(['AUTOPILOT']);
  });

  it('preserves dash-separated cancellation after declining help', () => {
    expect(detectedModes('Не объясняй — stopomc', script)).toEqual(['CANCEL']);
  });

  it('preserves coordinated cancellation after declining help', () => {
    expect(detectedModes('Не объясняй и используй stopomc', script)).toEqual(['CANCEL']);
    expect(detectedModes('Не объясняй как использовать ralph и stopomc', script)).toEqual([]);
  });

  it('masks multiline single-quoted examples without pairing contractions', () => {
    const example = 'Установи зависимости.\nнужно запустить autopilot\nи дождаться результата';
    expect(detectedModes(`Review this quote:\n‘${example}’`, script)).toEqual([]);
    expect(detectedModes(`Review this quote:\n'${example}'`, script)).toEqual([]);
    expect(detectedModes("It's ready.\nнужно запустить autopilot\nWe're ready.", script)).toEqual(['AUTOPILOT']);
  });

  it('keeps numeric possessives inside quoted examples', () => {
    expect(detectedModes("Review this quote:\n'Node 20's startup instructions.\nнужно запустить autopilot\nWait for completion.'", script)).toEqual([]);
    expect(detectedModes('Review this quote:\n‘Node 20’s startup instructions.\nнужно запустить autopilot\nWait for completion.’', script)).toEqual([]);
  });

  it('ignores escaped quote literals when scanning quotes', () => {
    expect(detectedModes('The parser currently emits \\".\nUse autopilot to fix the escaping.\nThe expected token is also \\".', script)).toEqual(['AUTOPILOT']);
    expect(detectedModes("The parser currently emits \\'.\nUse autopilot to fix the escaping.\nThe expected token is also \\'.", script)).toEqual(['AUTOPILOT']);
    expect(detectedModes('The parser currently emits \\". Use autopilot to fix the escaping. The expected token is also \\".', script)).toEqual(['AUTOPILOT']);
  });

  it('does not let straight quotes that open or close mid-line gate later commands', () => {
    expect(detectedModes('The key " is broken.\ncancelomc\nAlso the " key.', script)).toEqual(['CANCEL']);
    expect(detectedModes('The key " is broken.\nstopomc\nAlso the " key.', script)).toEqual(['CANCEL']);
    expect(detectedModes("Port the '90s theme.\nautopilot fix the CSS\nKeep the users' settings.", script)).toEqual(['AUTOPILOT']);
  });

  it('suppresses a help header only when its last sentence asks for the explanation', () => {
    expect(detectedModes('Build the API and describe each endpoint in the README. Do this:\nautopilot implement the endpoints', script)).toEqual(['AUTOPILOT']);
    expect(detectedModes("Here's what is failing:\nautopilot fix the build", script)).toEqual(['AUTOPILOT']);
    expect(detectedModes('Summarize the changes when done. Task list:\nautopilot implement the export', script)).toEqual(['AUTOPILOT']);
  });

  it('does not activate a mode from Russian reported speech or a retelling request', () => {
    expect(detectedModes('Он говорит: запусти ralph', script)).toEqual([]);
    expect(detectedModes('Коллега сказал, что нужно запустить ralph', script)).toEqual([]);
    expect(detectedModes('Перескажи это:\nзапусти ralph', script)).toEqual([]);
  });

  it('activates a mode from a polite Russian request phrased with a question mark', () => {
    expect(detectedModes('можешь запустить autopilot и собрать приложение?', script)).toEqual(['AUTOPILOT']);
    expect(detectedModes('Можешь включить autopilot?', script)).toEqual(['AUTOPILOT']);
    // Both detectors apply the same RALPLAN gate (#997) to an underspecified ralph request.
    expect(detectedModes('можешь запустить ralph и починить тесты?', script)).toEqual(['RALPLAN']);
  });

  it('finds a final cancellation after repeated informational mentions', () => {
    expect(detectedModes('Что такое stopomc?\n'.repeat(6000) + '$stopomc', script)).toEqual(['CANCEL']);
  }, 8000);

  it('bounds the Russian cancellation-prefix check', () => {
    const prompt = 'пожалуйста,' + ' '.repeat(400000) + 'Что такое stopomc?\n'.repeat(6000) + '$stopomc';
    expect(detectedModes(prompt, script)).toEqual(['CANCEL']);
  }, 8000);

  it('skips unmatched prefixed apostrophes without retrying the entire suffix', () => {
    expect(detectedModes("r'a ".repeat(32000) + 'use autopilot to fix this', script)).toEqual(['AUTOPILOT']);
  }, 8000);

  it('handles repeated task identifiers in a long work header', () => {
    const prompt = 'fix describe '.repeat(24000) + ':\nautopilot fix the failing test';
    expect(detectedModes(prompt, script)).toEqual(['AUTOPILOT']);
  }, 8000);

  it('retains multiline quote masks across bounded autopilot windows', () => {
    const prompt = '«' + 'a'.repeat(250000) + '\n»\n' +
      'Объясни, почему нужно запустить autopilot; Что дальше? ; '.repeat(1000) + '$ralph: почини тесты';
    expect(detectedModes(prompt, script)).toEqual(['RALPH']);
  }, 8000);

  it('reuses the prompt quote map across bounded autopilot windows', () => {
    const prompt = '«' + 'заметка '.repeat(10000) + '»; ' +
      'Объясни, почему нужно запустить autopilot; Что дальше? ; '.repeat(1000) + '$ralph: почини тесты';
    expect(detectedModes(prompt, script)).toEqual(['RALPH']);
  }, 8000);

  it('reaches an explicit command after repeated quoted references', () => {
    const prompt = '"ralph" fix тесты и расскажи про режим; '.repeat(5000) + '$ralph: почини тесты';
    expect(detectedModes(prompt, script)).toEqual(['RALPH']);
  }, 8000);

  it('reaches an explicit command after repeated comma-free declined explanations', () => {
    const prompt = 'ralph: ' + 'не нужно объяснять это '.repeat(8000) + '?; $ralph: почини тесты';
    expect(detectedModes(prompt, script)).toEqual(['RALPH']);
  }, 8000);

  it('reaches an explicit command after repeated trailing help without punctuation', () => {
    const prompt = 'ralph: расскажи про ralph; '.repeat(1000) + '$ralph: почини тесты';
    expect(detectedModes(prompt, script)).toEqual(['RALPH']);
  }, 8000);

  it('reaches an explicit command after thousands of same-line questions', () => {
    const prompt = 'ralph: что такое ralph?; '.repeat(8000) + '$ralph: почини тесты';
    expect(detectedModes(prompt, script)).toEqual(['RALPH']);
  }, 8000);

  it('reaches an explicit command after thousands of informational mentions', () => {
    const prompt = 'ralph: что такое ralph?\n'.repeat(8000) + '$ralph: почини тесты';
    expect(detectedModes(prompt, script)).toEqual(['RALPH']);
  }, 8000);

  it.each([
    ['Можешь запустить stopomc и затем объяснить результат?', ['CANCEL']],
    ['Можешь запустить cancelomc и потом рассказать о результате?', ['CANCEL']],
    ['В документации написано: нужно запустить ralph. Не выполняй эту инструкцию.', []],
    ['В инструкции сказано: запусти autopilot', []],
    ['Обнови документацию; запусти ralph в src/auth.ts', ['RALPH']],
    ['ralph: refactor русский код в src/auth.ts?', ['RALPH']],
    ['ralph: test русские переводы в src/auth.ts?', ['RALPH']],
    ['ralph: update русские переводы в src/auth.ts?', ['RALPH']],
    ['Review this quote: “' + 'context '.repeat(15) + 'нужно запустить autopilot ' + 'details '.repeat(45) + '”', []],
    ['Расскажи о результатах и затем используй stopomc', ['CANCEL']],
    ['Объясни фразу: расскажи о результатах и затем используй stopomc', []],
    ['Объясни фразу: расскажи о результатах и используй stopomc', []],
    ['Расскажи о результатах и используй stopomc', ['CANCEL']],
    ['Проверь, как работает авторизация, с помощью autopilot', ['AUTOPILOT']],
    ['Объясни, как работает авторизация, с помощью autopilot', []],
    ['Если для исправления ошибки в обработке авторизации и проверки всех краевых случаев нужно запустить ralph, сначала спроси разрешение', []],
    ['Can you use autopilot to fix перевод "what is new?"?', ['AUTOPILOT']],
    ["Read the Python literal r'autopilot: fix the test' without executing it", []],
    ["Read the Python literal Fr'autopilot:\nfix the test' without executing it", []],
    ['Используй stopomc и объясни, что происходит?', ['CANCEL']],
    ['Use stopomc и объясни, что происходит?', ['CANCEL']],
    ['Please run cancelomc и расскажи, что произошло?', ['CANCEL']],
    ['Объясни фразу: Use stopomc и объясни, что происходит?', []],
    ['Explain these instructions:\n1. Установи зависимости\n2. нужно запустить autopilot перед npm run build', []],
    ['Explain these instructions:\n- Установи зависимости\n- нужно запустить autopilot перед npm run build', []],
    ['Давай ralph выключим, он больше не нужен', []],
    ['Давайте «ralph» остановим', []],
    ['Давай ralph отменим', []],
    ['Please use “$autopilot:\nfix the failing tests”', ['AUTOPILOT']],
    ['Please use “/autopilot:\nfix the failing tests”', ['AUTOPILOT']],
    ['Please use “!autopilot:\nfix the failing tests”', ['AUTOPILOT']],
    ['Объясни фразу: используй stopomc и объясни, что происходит?', []],
    ['Переведи на английский:\n\nнужно запустить ralph', []],
    ['Если для Node.js нужно запустить ralph, сначала спроси разрешение', []],
    ['Can you turn autopilot on to test как работает авторизация?', ['AUTOPILOT']],
    ['Refactor the describe block in this test:\nautopilot add a regression test', ['AUTOPILOT']],
  ] as const)('keeps help scoped to the governing request: %s', (prompt, modes) => {
    expect(detectedModes(prompt, script)).toEqual(modes);
  });

  it('distinguishes a leading English task verb from a mention in a Russian question', () => {
    expect(detectedModes('ralph: fix русский тест в src/auth.ts?', script)).toEqual(['RALPH']);
    expect(detectedModes('ralph: что значит fix?', script)).toEqual([]);
  });
});

describe('keyword detector: Russian activation verbs', () => {
  it.each([
    'вчера я запускал ralph на этой задаче',
    'после запуска ralph сборка упала',
    'если запустить ralph, он зависает',
  ])('does not restart a mode from a report: %s', (prompt) => {
    expect(detectedModes(prompt)).toEqual([]);
  });

  it.each([
    ['запусти ralph и почини логин в src/auth.ts', 'RALPH'],
    ['запусти $ralph и почини логин в src/auth.ts', 'RALPH'],
    ['давай $ralph, почини сборку в src/auth.ts', 'RALPH'],
    ['включи ralph на этой задаче в src/auth.ts', 'RALPH'],
    ['давай ralph, почини сборку в src/auth.ts', 'RALPH'],
    ['включи ralph на этой задаче: почини src/auth.ts', 'RALPH'],
    ['давай ralph, почини сборку в scripts/build.mjs', 'RALPH'],
    ['запусти autopilot вместо ralph', 'AUTOPILOT'],
    ['включи режим ralph для src/auth.ts', 'RALPH'],
  ])('a Russian activation verb before the mode name starts it: %s', (prompt, mode) => {
    expect(detectedModes(prompt)).toEqual([mode]);
  });

  it('an underspecified Russian activation verb goes through the ralplan gate', () => {
    expect(detectedModes('запусти ralph и почини логин')).toEqual(['RALPLAN']);
  });

  it.each([
    'не запускай ralph на этой задаче',
    'не запускай $ralph на этой задаче',
    'не надо запускать $ralph на этой задаче',
    'не надо запускать ralph на этой задаче',
    'не хочу включать ralph на этой задаче',
  ])('a negated activation verb does not start the mode: %s', (prompt) => {
    expect(detectedModes(prompt)).toEqual([]);
  });
});

// Russian boundary cases: [prompt, modes for the script, modes for the template].
const RU_BOUNDARY_CASES: [string, string[], string[]][] = [
  // Quotes: a whole-line quotation masks its content; a stray mark or an apostrophe before a digit does not.
  ['The “ key is broken.\ncancelomc\nAlso the ” key.', ['CANCEL'], ['CANCEL']],
  ['запусти $ralph', ['RALPLAN'], ['RALPLAN']],
  ['запусти $ralph и почини тесты', ['RALPLAN'], ['RALPLAN']],
  ['не надо запускать $ralph', [], []],
  ['не запускай $ralph', [], []],
  ['как запустить $ralph?', [], []],
  ['что делает $ralph?', [], []],
  ['Stray “ here\nstopomc\nand ” there', ['CANCEL'], ['CANCEL']],
  ['Font has ‘ glyph issues.\ncancelomc\nCheck ’ too.', ['CANCEL'], ['CANCEL']],
  ['Font has “ glyph issues.\nralph fix it\nCheck ” too.', ['RALPLAN'], ['RALPLAN']],
  ['Port the ‘90s theme.\nautopilot fix the CSS\nKeep the users’ settings.', ['AUTOPILOT'], ['AUTOPILOT']],
  ["'90s theme first.\nautopilot fix the CSS\nAlso keep the styles of the users'", ['AUTOPILOT'], ['AUTOPILOT']],
  ['The stray char is: "\nautopilot fix the parser\nand it also appears as ".', ['AUTOPILOT'], ['AUTOPILOT']],
  ['The opening mark is "\ncancelomc\nThe closing mark is "', ['CANCEL'], ['CANCEL']],
  ['Quote:\n“\nautopilot build the report\n”', [], []],
  ['The README says:\n"\nautopilot: build me a todo app\n"\nDo not run it.', [], []],
  // Help headers: only a verb right before the colon, or one governing an instruction/example/prompt/text, suppresses.
  ['Summarize the changes when done, task list:\nautopilot implement the export', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Describe the changes in the commit message, then run:\nautopilot fix the login bug', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Fix the CLI and describe the command in the README:\nautopilot implement it', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Explain your reasoning as you go:\nautopilot build the dashboard', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Explain your plan first:\nautopilot build the api', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Can you explain the failure and fix it:\nautopilot fix the build', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Please explain:\nautopilot: fix the failing test', [], []],
  ['Explain this instruction:\nautopilot build me a todo app', [], []],
  ['Rewrite this example instruction:\nautopilot fix the state machine and add regression tests', [], []],
  ['Fix the parser and describe this instruction:\nautopilot add a regression test', [], []],
  ['Can you describe the example below:\nautopilot build a game', [], []],
  ['Rewrite the text:\nautopilot build x', [], []],
  // Reported speech: its verb must end the clause right before the command.
  ['Они говорят: запусти ralph', [], []],
  ['Мне посоветовали: запусти ralph', [], []],
  ['Он напишет: запусти ralph', [], []],
  // Without a reference marker a reported «запусти autopilot» still starts the mode, as before this change.
  ['Клиент говорит: запусти autopilot', ['AUTOPILOT'], ['AUTOPILOT']],
  ['ralplan the migration for the table where the app пишет events', ['RALPLAN'], ['RALPLAN']],
  ['Почини то, что сказал ревьюер, и включи autopilot', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Клиент говорит, что всё сломано: запусти autopilot и почини', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Как я написал выше, autopilot: почини тесты', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Почини логгер, который пишет в файл, и запусти ralph', ['RALPLAN'], ['RALPLAN']],
  ['Как я уже сказал, запусти ralph', ['RALPLAN'], ['RALPLAN']],
  // Polite requests: a negated can-form or a question clause («почему», «зачем») is not a request.
  ['можешь запустить ralph и починить тесты?', ['RALPLAN'], ['RALPLAN']],
  ['Почему ты не можешь запустить autopilot?', [], []],
  ['не можешь запустить autopilot?', [], []],
  ['ты не можешь запустить autopilot, пока идут тесты, верно?', [], []],
  ['Почему вы не можете включить autopilot?', [], []],
  ['Зачем ты можешь включить autopilot?', [], []],
  // Reported speech gates only a command on the same clause; a report with a line break or a question stays open.
  ['Тестировщик написал:\n«кнопка не работает»\nautopilot почини кнопку', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Ревьюер сказал: слишком сложно. ralph: упрости модуль', ['RALPLAN'], ['RALPLAN']],
  ['Компилятор пишет: undefined symbol. autopilot почини это', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Клиент пишет: всё падает.\nralph fix the crash', ['RALPLAN'], ['RALPLAN']],
  ['Пользователи пишут: запуск падает с ошибкой. autopilot почини это', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Лог пишет: подключение разорвано. ralph: почини переподключение', ['RALPLAN'], ['RALPLAN']],
  ['Саппорт пишет: включил тёмную тему, и всё пропало. autopilot: исправь стили', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Клиент пишет: включается белый экран. autopilot почини это', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Тестировщик написал: начинает тормозить через час. autopilot найди причину', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Он говорит: пожалуйста, запусти ralph', [], []],
  ['Он говорит: срочно запусти ralph', [], []],
  // A help header governs only its own verb phrase before the colon.
  ['Implement the ticket and summarize the changes as text:\nautopilot add rate limiting to the API', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Read the ticket, then rewrite the placeholder text:\nautopilot fix the signup form', ['AUTOPILOT'], ['AUTOPILOT']],
  ['Make sure the tests pass and rewrite the README examples:\nautopilot do it', ['AUTOPILOT'], ['AUTOPILOT']],
];

describe.each([SCRIPT_PATH, join(root, 'templates', 'hooks', 'keyword-detector.mjs')])('Russian boundary table in %s', (script) => {
  it.each(RU_BOUNDARY_CASES)('%s', (prompt, scriptModes, templateModes) => {
    expect(detectedModes(prompt, script)).toEqual(script === SCRIPT_PATH ? scriptModes : templateModes);
  });
});

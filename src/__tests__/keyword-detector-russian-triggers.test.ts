import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import { copyHookLibDir } from './helpers/hook-lib.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT_PATH = join(root, 'scripts', 'keyword-detector.mjs');
// The standalone template runs only after the installer replaces its state-lock
// stub with a bridge, so it runs from a provisioned copy of templates/hooks.
const TEMPLATE_ROOT = mkdtempSync(join(tmpdir(), 'keyword-detector-ru-template-'));
cpSync(join(root, 'templates', 'hooks'), join(TEMPLATE_ROOT, 'hooks'), { recursive: true });
copyHookLibDir(join(TEMPLATE_ROOT, 'hooks', 'lib'));
provisionStandaloneStateLockBridge(root, join(TEMPLATE_ROOT, 'hooks', 'lib', 'state-lock.mjs'));
const TEMPLATE_PATH = join(TEMPLATE_ROOT, 'hooks', 'keyword-detector.mjs');
const fixtures: string[] = [TEMPLATE_ROOT];
afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

/** The mode names the hook announces for a prompt, in order. */
function detectedModes(prompt: string, detectorPath = SCRIPT_PATH): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'keyword-detector-ru-'));
  fixtures.push(dir);
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'pipe' });
  const raw = execFileSync(process.execPath, [detectorPath], {
    cwd: dir,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, session_id: 'ru-triggers', prompt }),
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

// Command forms addressed to the agent start the mode.
const COMMANDS: Array<[prompt: string, mode: string]> = [
  ['доведи до конца', 'RALPLAN'],
  ['доведи это до конца', 'RALPLAN'],
  ['доводи до финала', 'RALPLAN'],
  ['не останавливайся, пока не заработает', 'RALPLAN'],
  ['до победного', 'RALPLAN'],
  ['работай до победного, пока все тесты не станут зелёными', 'RALPLAN'],
  ['запусти ralph и почини src/auth.ts', 'RALPH'],
  ['ральф: почини тесты в src/auth.test.ts', 'RALPH'],
  ['autopilot: сделай лендинг', 'AUTOPILOT'],
  ['autopilot: собери бота для заявок', 'AUTOPILOT'],
  ['сделай под ключ', 'AUTOPILOT'],
  ['нужен лендинг под ключ', 'AUTOPILOT'],
  ['сделай целиком сам', 'AUTOPILOT'],
  ['сделай всё сам', 'AUTOPILOT'],
  ['разбери задачу со мной', 'DEEP-INTERVIEW'],
  ['разбери со мной задачу', 'DEEP-INTERVIEW'],
  ['давай вместе разберём задачу', 'DEEP-INTERVIEW'],
  ['уточняющее интервью', 'DEEP-INTERVIEW'],
  ['проведи уточняющее интервью по новой фиче', 'DEEP-INTERVIEW'],
  ['проведи со мной интервью по требованиям', 'DEEP-INTERVIEW'],
  ['план втроём', 'RALPLAN'],
  ['консенсус-план', 'RALPLAN'],
  ['составь план втроём', 'RALPLAN'],
  ['спланируй втроём миграцию', 'RALPLAN'],
  ['консенсусный план по рефакторингу', 'RALPLAN'],
  ['сделай консенсус план для переезда на новый сервер', 'RALPLAN'],
  ['большая цель: перевести бота на aiogram 3', 'ULTRAGOAL'],
  ['цель на несколько дней — переписать сайт на Astro', 'ULTRAGOAL'],
  ['поставь большую цель: миграция всех ботов', 'ULTRAGOAL'],
  ['Большая цель — довести конверсию лендинга до 5 %', 'ULTRAGOAL'],
  ['заведи большую цель на неделю', 'ULTRAGOAL'],
  ['цель на пару дней: настроить мониторинг', 'ULTRAGOAL'],
  ['стоп режим', 'CANCEL'],
  ['отмени режим', 'CANCEL'],
  ['останови режим', 'CANCEL'],
  ['выключи режим', 'CANCEL'],
  ['стоп ральф', 'CANCEL'],
  ['отмени ральфа', 'CANCEL'],
];

// Neighbouring Russian: continuation words, "до конца" as a deadline or a place,
// "под ключ" as a key, negations, and content requests start nothing.
const NOT_COMMANDS = [
  'продолжи',
  'продолжай',
  'продолжаем',
  'дальше',
  'что дальше?',
  'работай дальше',
  'доделай',
  'доделай тесты',
  'добей',
  'закончи',
  'заверши задачу',
  'поехали',
  'го',
  'ок, давай',
  'ок, делай',
  'жми',
  'что такое ральф?',
  'как работает автопилот',
  'расскажи про ultragoal',
  'что такое ralph?',
  'как работает autopilot?',
  'объясни, что делает deep interview',
  'ralph: что такое ralph?',
  'ralph: как это работает?',
  'ralph: что ты умеешь?',
  'ralph: в чём разница с autopilot?',
  'ralph: ты уже работаешь?',
  'ralph: объясни, что ты делаешь',
  'добавь строку в конец файла',
  'сделай это до конца недели',
  'прочитай лог до конца',
  'прокрути до конца страницы',
  'в конце концов, это не важно',
  'конец строки должен быть LF',
  'сделай это до конца дня',
  'до конца недели сделай отчёт',
  'ключи лежат под ключом в сейфе',
  'держи токен под ключом',
  'запиши значение под ключ user_id',
  'сохрани под ключевым словом',
  'не останавливай сервер',
  'не доводи до конца, сделай только прототип',
  'я не смог довести до конца миграцию',
  'не надо доводить до конца',
  'сервис должен работать без остановки',
  'под ключ не надо, только макет',
  'план втроём не нужен',
  'я сам полностью переписал конфиг, проверь',
  'подготовь меня к интервью с HR',
  'расшифруй интервью с заказчиком',
  'разбери задачу',
  'составь план',
  'план на день',
  'у нас нет консенсуса по архитектуре',
  'ты не понял',
  'откати',
  'объясни проще',
  'что это значит',
  'продолжи с того места',
  'дальше по плану',
  'го дальше',
  'окей, доделай',
  'напиши КП на ремонт квартир под ключ',
  'сделай текст лендинга для студии: сайты под ключ за 7 дней',
  'проанализируй конкурентов, кто продаёт сайты под ключ',
  'добавь в прайс строку: настройка бота под ключ — 30 000 ₽',
  'напиши пост:\nбольшая цель — 1000 клиентов к лету',
  'напиши текст баннера: сделай сайт под ключ за 7 дней!',
  'нужна смета на ремонт под ключ',
  'сделай КП на сайты под ключ',
  'сделай описание услуги: ремонт под ключ',
  'напиши отзыв про ремонт под ключ',
  'сделай расчёт стоимости сайта под ключ',
  'сайты под ключ — наше основное направление',
];

describe.each([SCRIPT_PATH, TEMPLATE_PATH])('Russian routing in %s', (path) => {
  it.each([
    'explain стоп режим',
    'Translate this Russian instruction to English: стоп режим',
    'Translate this Russian instruction to English: доведи до конца',
    'сейчас мы доводим до конца миграцию',
    'завтра мы доведём до конца миграцию',
    'выход из режима, похоже, не работает',
    'под ключ не сделай сайт',
    'напиши сообщение: под ключ сделай сайт',
    'можешь не сделать сайт под ключ?',
    'переведи: можешь сделать сайт под ключ?',
    'сделай это до конца следующей рабочей недели',
    'доведи до конца текущего файла',
    'не запускай автопилот и запусти тесты',
    'запусти тесты без ralph',
    'включи не ralph, а логирование',
    'сделай это до конца следующей недели',
    'сделай это до конца текущего месяца',
    'не доделай всё',
    'переведи: доделай всё',
    'не работай пока тесты не пройдут',
    'переведи: работай пока тесты не пройдут',
    'Explain what сделай целиком сам means',
    'переведи на английский: запусти ralph',
    'не хочу довести до конца',
    'составь пост:\nконсенсус-план',
    'оформи заголовок:\nбольшая цель — 1000 клиентов',
    'не выйди из режима',
    'не до конца доведи',
    'не работай на автопилоте',
    'не запусти ралплан',
    'не запусти ультрацель',
    'не делай целиком сам',
    'не работай без остановки',
    'переведи на английский: стоп режим',
    'переведи на английский: сохрани файл; стоп режим',
    'автопилот: объясни, как использовать этот режим',
    'ральф: расскажи, как он работает',
    'как запустить ralph',
    'я запустил ralph вчера',
    'после запуска ralph тесты сломались',
    'он интервьюировал меня вчера',
    'она хочет проинтервьюировать меня',
    'интервьюировать меня',
    'напиши сообщение: не останавливайся',
    'напиши сообщение:\nделай целиком сам',
    'после запуска автопилота тесты сломались',
    'я запустил автопилот вчера',
    'не запускай автопилот',
    'не запускай режим автопилота',
    'я работал в режиме ральфа',
    'не делай это через автопилот',
    "В README есть пример 'сделай целиком сам'.",
    'В README есть пример ‘сделай целиком сам’.',
    'autopilot: напиши инструкцию, как использовать этот режим',
    'ralph: напиши, как он работает',
    'напиши сообщение: сделай целиком сам',
    'autopilot: сравни ralph и autopilot',
    'сделай это не через автопилот',
    'сделай это не в режиме автопилота',
    'сделай это не через режим автопилота',
    'работай над API; тесты пока не запускай',
    'отмена ральфа прошла успешно',
    'отмена режима прошла успешно',
    'произошла отмена',
    'не довести до конца',
    'переведи: довести до конца',
    'переведи: можешь целиком сам?',
    'не го до победного',
    'переведи: го до победного',
  ])('ignores non-commands: %s', (prompt) => {
    expect(detectedModes(prompt, path)).toEqual([]);
  });

  it.each([
    ['хочу довести до конца миграцию в src/db.ts', 'RALPH'],
    ['доводи до конца миграцию в src/db.ts', 'RALPH'],
    ['доведи до конца обработку файла src/parser.ts', 'RALPH'],
    ['доведи до конца миграцию таблицы в src/db.ts', 'RALPH'],
    ['выходи из режима', 'CANCEL'],
    ['под ключ сделай сайт', 'AUTOPILOT'],
    ['можешь сделать сайт под ключ?', 'AUTOPILOT'],
    ['explain the failure; стоп режим', 'CANCEL'],
    ['доделай всё в src/app.ts', 'RALPH'],
    ['работай пока тесты не пройдут в src/app.test.ts', 'RALPH'],
    ['запусти режим ralph для src/auth.ts', 'RALPH'],
    ['составь консенсус-план', 'RALPLAN'],
    ['оформи большую цель', 'ULTRAGOAL'],
    ['выйди из режима', 'CANCEL'],
    ['до конца доведи миграцию в src/db.ts', 'RALPH'],
    ['работай на автопилоте', 'AUTOPILOT'],
    ['запусти ралплан', 'RALPLAN'],
    ['запусти ультрацель', 'ULTRAGOAL'],
    ['запусти автопилот', 'AUTOPILOT'],
    ['запусти ralph для src/auth.ts', 'RALPH'],
    ['включите ralph для src/auth.ts', 'RALPH'],
    ['автопилот: напиши пример, как использовать API', 'AUTOPILOT'],
    ['ральф: почини тесты в src/auth.test.ts', 'RALPH'],
    ['интервьюируй меня', 'DEEP-INTERVIEW'],
    ['проинтервьюируйте меня', 'DEEP-INTERVIEW'],
    ['сделай это в режиме ральфа: почини src/auth.ts', 'RALPH'],
    ['запусти режим автопилота', 'AUTOPILOT'],
    ['напиши тесты; стоп режим', 'CANCEL'],
    ['напиши приложение целиком сам', 'AUTOPILOT'],
    ['включите ральфа для src/auth.ts', 'RALPH'],
    ['autopilot: сравни два конфига и исправь различия', 'AUTOPILOT'],
    ['autopilot: напиши пример, как использовать API', 'AUTOPILOT'],
    ['доведи, пожалуйста, до конца миграцию src/db.ts', 'RALPH'],
    ['доведи, плиз до конца миграцию src/db.ts', 'RALPH'],
    ['В функции translate() ошибка, стоп режим', 'CANCEL'],
    ['сделай это через автопилот', 'AUTOPILOT'],
    ['отмена', 'CANCEL'],
    ['отмена, пожалуйста', 'CANCEL'],
    ['довести до конца миграцию src/db.ts', 'RALPH'],
    ['можешь целиком сам?', 'AUTOPILOT'],
    ['го до победного: почини src/auth.ts', 'RALPH'],
  ])('preserves explicit tasks: %s', (prompt, mode) => {
    expect(detectedModes(prompt, path)).toEqual([mode]);
  });

  it('still routes TDD after a long failed polite gap', () => {
    expect(detectedModes(`доведи, пожалуйста${' '.repeat(100_000)}x\ntdd`, path)).toEqual(['TDD']);
  });
});

describe('keyword detector: Russian mode triggers', () => {
  it.each(COMMANDS)('starts the mode for a Russian command: %s', (prompt, mode) => {
    expect(detectedModes(prompt)).toEqual([mode]);
  });

  it.each(NOT_COMMANDS)('starts nothing for: %s', (prompt) => {
    expect(detectedModes(prompt)).toEqual([]);
  });

  it('keeps the installer template aligned with the plugin script', () => {
    for (const [prompt, mode] of [
      ['доведи до конца миграцию в src/db.ts', 'RALPH'],
      ['сделай под ключ', 'AUTOPILOT'],
    ]) {
      expect(detectedModes(prompt, TEMPLATE_PATH)).toEqual([mode]);
      expect(detectedModes(prompt)).toEqual([mode]);
    }
  });
});

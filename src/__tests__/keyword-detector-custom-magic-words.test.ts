import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import { copyHookLibDir } from './helpers/hook-lib.js';

// Custom magicKeywords words (search, analyze, ultrathink) must reach both keyword detectors: the plugin script and the
// standalone copy in templates/hooks. Each case runs the real script over stdin, in a fresh HOME and project.

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT_PATH = join(root, 'scripts', 'keyword-detector.mjs');
const TEMPLATE_ROOT = mkdtempSync(join(tmpdir(), 'keyword-custom-words-template-'));
const TEMPLATE_PATH = join(TEMPLATE_ROOT, 'hooks', 'keyword-detector.mjs');
copyHookLibDir(join(TEMPLATE_ROOT, 'hooks', 'lib'));
cpSync(join(root, 'templates', 'hooks'), join(TEMPLATE_ROOT, 'hooks'), { recursive: true });
provisionStandaloneStateLockBridge(root, join(TEMPLATE_ROOT, 'hooks', 'lib', 'state-lock.mjs'));
afterAll(() => rmSync(TEMPLATE_ROOT, { recursive: true, force: true }));

interface Layers {
  /** Object written as .claude/omc.jsonc, or a string written verbatim (for unreadable JSON). */
  project?: Record<string, unknown> | string;
  /** Object written as the user config claude-omc/config.jsonc. */
  user?: Record<string, unknown>;
}

interface HookOutput {
  continue: boolean;
  suppressOutput?: boolean;
  hookSpecificOutput?: { additionalContext?: string };
}

const QUIET: HookOutput = { continue: true, suppressOutput: true };

function contextOf(output: HookOutput): string {
  return output.hookSpecificOutput?.additionalContext ?? '';
}

function runDetector(detectorPath: string, prompt: string, layers: Layers = {}): HookOutput {
  const base = mkdtempSync(join(tmpdir(), 'keyword-custom-words-'));
  try {
    const home = join(base, 'home');
    const project = join(base, 'project');
    const userDir = join(home, 'config', 'claude-omc');
    mkdirSync(join(project, '.claude'), { recursive: true });
    mkdirSync(userDir, { recursive: true });
    if (layers.project !== undefined) {
      const content = typeof layers.project === 'string' ? layers.project : JSON.stringify(layers.project);
      writeFileSync(join(project, '.claude', 'omc.jsonc'), content);
    }
    if (layers.user !== undefined) {
      writeFileSync(join(userDir, 'config.jsonc'), JSON.stringify(layers.user));
    }

    const stdout = execFileSync(process.execPath, [detectorPath], {
      cwd: project,
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        cwd: project,
        session_id: 'custom-magic-words',
        prompt,
      }),
      encoding: 'utf-8',
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'test',
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, 'AppData', 'Roaming'),
        XDG_CONFIG_HOME: join(home, 'config'),
        CLAUDE_CONFIG_DIR: join(home, 'claude'),
        OMC_STATE_DIR: join(home, 'omc-state'),
      },
      timeout: 15000,
    });
    const line = stdout.trim().split('\n').pop() ?? '';
    return JSON.parse(line) as HookOutput;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

describe.each([
  ['scripts/keyword-detector.mjs', SCRIPT_PATH],
  ['templates/hooks/keyword-detector.mjs', TEMPLATE_PATH],
])('%s custom magicKeywords', (_name, detectorPath) => {
  const run = (prompt: string, layers?: Layers) => runDetector(detectorPath, prompt, layers);

  it('starts search mode for a configured Polish word', () => {
    const output = run('Znajdź błąd w module parsera', { project: { magicKeywords: { search: ['znajdź'] } } });
    expect(contextOf(output)).toContain('<search-mode>');
  });

  it('changes nothing for the same word when the key is not set', () => {
    expect(run('Znajdź błąd w module parsera')).toEqual(QUIET);
  });

  it('matches a configured word only as a whole word', () => {
    const output = run('Znajdźmy błąd w module parsera', { project: { magicKeywords: { search: ['znajdź'] } } });
    expect(output).toEqual(QUIET);
  });

  it('ignores a configured word inside a fenced code block or inline code', () => {
    const layers: Layers = { project: { magicKeywords: { search: ['znajdź'] } } };
    expect(run('Popraw to:\n```\nznajdź\n```', layers)).toEqual(QUIET);
    expect(run('Popraw `znajdź` w pliku', layers)).toEqual(QUIET);
  });

  it('adds nothing for the documentation example, which repeats the loader defaults', () => {
    const layers: Layers = {
      project: {
        magicKeywords: {
          search: ['search', 'find', 'locate'],
          analyze: ['analyze', 'investigate', 'examine'],
        },
      },
    };
    expect(run('find the parser bug', layers)).toEqual(QUIET);
    expect(run('investigate the cache layer', layers)).toEqual(QUIET);
  });

  it('starts analyze mode for a configured analyze word', () => {
    const output = run('Przeanalizuj logi sesji', { project: { magicKeywords: { analyze: ['przeanalizuj'] } } });
    expect(contextOf(output)).toContain('<analyze-mode>');
  });

  it('adds the ultrathink instructions for a configured ultrathink word', () => {
    const output = run('pomyśl o migracji bazy', { project: { magicKeywords: { ultrathink: ['pomyśl'] } } });
    expect(contextOf(output)).toContain('<ultrathink-mode>');
    expect(contextOf(output)).toContain('[ULTRATHINK MODE - EXTENDED REASONING ACTIVATED]');
  });

  it('changes nothing for a wrong value type', () => {
    expect(run('Znajdź błąd', { project: { magicKeywords: { search: 'znajdź' } } })).toEqual(QUIET);
    expect(run('Znajdź błąd', { project: { magicKeywords: { search: [5, null, {}] } } })).toEqual(QUIET);
    expect(run('Znajdź błąd', { project: { magicKeywords: 'znajdź' } })).toEqual(QUIET);
  });

  it('passes through when the project config cannot be parsed', () => {
    expect(run('Znajdź błąd', { project: '{ "magicKeywords": ' })).toEqual(QUIET);
  });

  it('lets the project value replace the user value', () => {
    const layers: Layers = {
      user: { magicKeywords: { search: ['znajdź'] } },
      project: { magicKeywords: { search: ['szukaj'] } },
    };
    expect(run('Znajdź błąd', layers)).toEqual(QUIET);
    expect(contextOf(run('Szukaj błędu', layers))).toContain('<search-mode>');
  });

  it('uses the user value when the project has no such key', () => {
    const layers: Layers = {
      user: { magicKeywords: { search: ['znajdź'] } },
      project: {},
    };
    expect(contextOf(run('Znajdź błąd', layers))).toContain('<search-mode>');
  });

  it('keeps a mode off when keywordDetector.disabled names it', () => {
    const layers: Layers = {
      project: {
        magicKeywords: { search: ['znajdź'] },
        keywordDetector: { disabled: ['deepsearch'] },
      },
    };
    expect(run('Znajdź błąd', layers)).toEqual(QUIET);
  });

  it('does not start a mode from a pasted transcript, with LF or CRLF line endings', () => {
    const transcript = [
      'Look at the output I pasted earlier:',
      '',
      '[MAGIC KEYWORD: RALPH]',
      'Skill: oh-my-claudecode:ralph',
      'User request:',
      'ralph fix parser',
      'ralph fix the cache too',
      '',
      'Summarize the failure mode only.',
    ].join('\n');
    for (const text of [transcript, transcript.replace(/\n/g, '\r\n')]) {
      expect(contextOf(run(text))).not.toContain('[MAGIC KEYWORD');
    }
  });

  it('starts a mode from a typed command with CRLF line endings', () => {
    expect(contextOf(run('run ralph fix the bug in src/auth.ts\r\nkeep the tests green'))).toContain('[MAGIC KEYWORD: RALPH]');
  });

  it('keeps the built-in trigger working when custom words are set', () => {
    const output = run('find in codebase the auth bug', { project: { magicKeywords: { search: ['znajdź'] } } });
    expect(contextOf(output)).toContain('<search-mode>');
  });
});

describe('templates/hooks/keyword-detector.mjs Polish paths and quotes', () => {
  const run = (prompt: string) => runDetector(TEMPLATE_PATH, prompt);

  it('strips a path with Polish letters in its directories and file name, so a mode word in the name starts nothing', () => {
    expect(contextOf(run('Otwórz docs/zażółć/deepanalyze.md'))).not.toContain('<analyze-mode>');
  });

  it('does not start a mode for a command quoted with the Polish low-high quotation marks', () => {
    expect(contextOf(run('Please fix the typo in „запусти ralph”'))).not.toContain('[MAGIC KEYWORD');
  });
});

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { detectWorkContext, stageHintNoteFor, suggestStageSkill, writeWorkContextMode } from '../../scripts/lib/work-context.mjs';

const REPORT_PROMPT = 'Napisz raport badawczy z podsumowaniem literatury';
const STACK_PROMPT = 'TypeError: x is undefined\n    at foo (src/a.ts:3:5) why?';

describe('suggestStageSkill', () => {
  const cases: Array<[string, 'dev' | 'knowledge', string | null]> = [
    [STACK_PROMPT, 'dev', 'debug'],
    ['Błąd: brak pliku konfiguracji', 'dev', 'debug'],
    ['przygotuj wydanie 5.11', 'dev', 'release'],
    ['ship it', 'dev', 'release'],
    ['zaplanuj migrację', 'dev', 'plan'],
    ['ideas for the onboarding flow', 'dev', 'brainstorm'],
    ['zbadaj źródła o rynku', 'knowledge', 'research'],
    ['zbadaj źródła o rynku', 'dev', null],
    ['opisz proces wdrożenia', 'knowledge', 'technical-writing'],
    ['dokumentacja biblioteki', 'knowledge', 'external-context'],
    ['napraw literówkę w pliku', 'knowledge', null],
  ];

  it.each(cases)('maps %j in %s context to %s', (prompt, context, skill) => {
    const suggestion = suggestStageSkill({ prompt, context });
    expect(suggestion?.skill ?? null).toBe(skill);
    if (suggestion) {
      expect(Buffer.byteLength(suggestion.note, 'utf8')).toBeLessThanOrEqual(160);
      expect(suggestion.note).toContain(`/oh-my-claudecode:${suggestion.skill}`);
      expect(existsSync(join(ROOT, 'skills', suggestion.skill, 'SKILL.md'))).toBe(true);
    }
  });
});

describe('stageHintNoteFor', () => {
  it('gives the hint once per state file and nothing when the state is unreadable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stage-hint-state-'));
    cwds.push(dir);
    const path = join(dir, 'stage-hints-state.json');
    expect(stageHintNoteFor(path, { prompt: STACK_PROMPT, context: 'dev' })).toContain('oh-my-claudecode:debug');
    expect(stageHintNoteFor(path, { prompt: STACK_PROMPT, context: 'dev' })).toBe('');

    writeFileSync(path, '{not json');
    expect(stageHintNoteFor(path, { prompt: STACK_PROMPT, context: 'dev' })).toBe('');
  });
});

describe('detectWorkContext', () => {
  it('reads a Polish knowledge prompt with document files as knowledge with high confidence', () => {
    const result = detectWorkContext({ prompt: REPORT_PROMPT, files: ['docs/a.md', 'docs/b.pdf'], state: 'auto' });

    expect(result.context).toBe('knowledge');
    expect(result.confidence).toBe('high');
    expect(result.signals.knowledge_terms).toEqual(expect.arrayContaining(['raport', 'literatury']));
    expect(result.signals.dev_terms).toEqual([]);
    expect(result.signals.explicit_override).toBe(false);
  });

  it('lets an explicit dev state win over the prompt and the files', () => {
    const result = detectWorkContext({ prompt: REPORT_PROMPT, files: ['package.json'], state: 'dev' });

    expect(result.context).toBe('dev');
    expect(result.signals.explicit_override).toBe(true);
  });

  it('takes the override argument before the stored state', () => {
    const result = detectWorkContext({ prompt: 'fix the failing test', files: ['package.json'], state: 'dev', override: 'knowledge' });

    expect(result.context).toBe('knowledge');
    expect(result.confidence).toBe('high');
    expect(result.signals.explicit_override).toBe(true);
  });

  it('reads two knowledge terms in the prompt as knowledge with medium confidence', () => {
    const result = detectWorkContext({ prompt: 'summarize the interviews', files: [], state: 'auto' });

    expect(result.context).toBe('knowledge');
    expect(result.confidence).toBe('medium');
    expect(result.signals.knowledge_terms).toEqual(expect.arrayContaining(['summarize', 'interviews']));
  });

  it('reads three dev terms in the prompt as dev with high confidence', () => {
    const result = detectWorkContext({ prompt: 'fix the failing test in the api endpoint', files: [], state: 'auto' });

    expect(result.context).toBe('dev');
    expect(result.confidence).toBe('high');
    expect(result.signals.dev_terms).toEqual(expect.arrayContaining(['test', 'api', 'endpoint']));
  });

  it('matches whole words only, so "latest" and "capital" are not dev or knowledge terms', () => {
    const result = detectWorkContext({ prompt: 'the latest capital report', files: [], state: 'auto' });

    expect(result.signals.dev_terms).toEqual([]);
    expect(result.signals.knowledge_terms).toEqual(['report']);
  });

  it('uses the project files when the prompt does not decide', () => {
    const result = detectWorkContext({ prompt: '', files: ['notes/a.md', 'notes/b.md', 'notes/c.docx'], state: 'auto' });

    expect(result.context).toBe('knowledge');
    expect(result.confidence).toBe('medium');
    expect(result.signals.doc_files).toBe(3);
    expect(result.signals.code_files).toBe(0);
  });

  it('lets a root package manifest keep the context at dev even with markdown files', () => {
    const result = detectWorkContext({ prompt: '', files: ['package.json', 'docs/a.md'], state: 'auto' });

    expect(result.context).toBe('dev');
    expect(result.confidence).toBe('low');
    expect(result.signals.manifests).toEqual(['package.json']);
  });

  it('defaults to dev with low confidence when nothing points either way', () => {
    const result = detectWorkContext({});

    expect(result).toEqual({
      context: 'dev',
      confidence: 'low',
      signals: {
        explicit_override: false,
        knowledge_terms: [],
        dev_terms: [],
        manifests: [],
        doc_files: 0,
        code_files: 0,
      },
    });
  });
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const KEYWORD_DETECTOR = join(ROOT, 'scripts', 'keyword-detector.mjs');
const NOTE_START = '[OMC WORK CONTEXT: knowledge]';
const cwds: string[] = [];

afterAll(() => {
  for (const cwd of cwds) rmSync(cwd, { recursive: true, force: true });
});

/** A git project for the hook: its state root is <project>/.omc, as in the other keyword detector tests. */
function fixtureProject(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'work-context-project-'));
  cwds.push(cwd);
  execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
  return cwd;
}

function runKeywordHook(cwd: string, prompt: string, sessionId: string, env: NodeJS.ProcessEnv = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'work-context-home-'));
  try {
    const raw = execFileSync(process.execPath, [KEYWORD_DETECTOR], {
      cwd,
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd, session_id: sessionId, prompt }),
      encoding: 'utf-8',
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_TEAM_WORKER: '',
        OMC_STATE_DIR: '',
        OMC_KNOWLEDGE_MODE: '',
        OMC_STAGE_HINTS: '',
        CLAUDE_PLUGIN_ROOT: '',
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ...env,
      },
      timeout: 15000,
    }).trim();
    const output = JSON.parse(raw) as { hookSpecificOutput?: { additionalContext?: string } };
    return output.hookSpecificOutput?.additionalContext ?? '';
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe('keyword detector work context note (OMC_KNOWLEDGE_MODE=1)', () => {
  const ON = { OMC_KNOWLEDGE_MODE: '1' };

  it('gives the note once per session, as a block of at most 520 bytes', () => {
    const cwd = fixtureProject();
    const first = runKeywordHook(cwd, 'summarize the interviews', 'session-knowledge', ON);
    expect(first).toContain(NOTE_START);
    const block = first.slice(first.indexOf(NOTE_START), first.indexOf('\n\n', first.indexOf(NOTE_START)));
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(520);

    const second = runKeywordHook(cwd, 'summarize the interviews', 'session-knowledge', ON);
    expect(second).not.toContain(NOTE_START);
  });

  it('gives no note without the switch', () => {
    const cwd = fixtureProject();
    expect(runKeywordHook(cwd, 'summarize the interviews', 'session-off')).not.toContain(NOTE_START);
  });

  it('gives the note again after a dev reading in the same session', () => {
    const cwd = fixtureProject();
    expect(runKeywordHook(cwd, 'summarize the interviews', 'session-flip', ON)).toContain(NOTE_START);
    expect(runKeywordHook(cwd, 'fix the failing test in the api endpoint', 'session-flip', ON)).not.toContain(NOTE_START);
    expect(runKeywordHook(cwd, 'summarize the interviews', 'session-flip', ON)).toContain(NOTE_START);
  });

  it('takes a knowledge mode stored in the state file over the prompt', () => {
    const cwd = fixtureProject();
    writeWorkContextMode(join(cwd, '.omc'), 'knowledge');
    expect(runKeywordHook(cwd, 'hello there', 'session-stored', ON)).toContain(NOTE_START);
  });
});

describe('keyword detector stage hints (OMC_STAGE_HINTS=1)', () => {
  const ON = { OMC_STAGE_HINTS: '1' };
  const HINT_END = 'Off: unset OMC_STAGE_HINTS.';

  it('adds a debug hint of at most 160 bytes to a plain code prompt, once per session', () => {
    const cwd = fixtureProject();
    writeFileSync(join(cwd, 'package.json'), '{}\n');
    const first = runKeywordHook(cwd, STACK_PROMPT, 'session-stage-debug', ON);
    const line = first.split('\n').find((text) => text.includes('oh-my-claudecode:debug'));
    expect(line).toBeDefined();
    expect(Buffer.byteLength(line ?? '', 'utf8')).toBeLessThanOrEqual(160);
    expect(line).toContain(HINT_END);

    expect(runKeywordHook(cwd, 'TypeError: y is undefined\n    at bar (src/b.ts:4:1) why?', 'session-stage-debug', ON)).toBe('');
  });

  it('gives no hint when a workflow keyword is recognized', () => {
    const cwd = fixtureProject();
    writeFileSync(join(cwd, 'package.json'), '{}\n');
    expect(runKeywordHook(cwd, 'ralph fix the failing test', 'session-stage-ralph', ON)).not.toContain(HINT_END);
  });

  it('suggests release for a Polish release prompt', () => {
    const cwd = fixtureProject();
    const output = runKeywordHook(cwd, 'przygotuj wydanie 5.11', 'session-stage-release', ON);
    expect(output).toContain('oh-my-claudecode:release');
  });

  it('suggests research, not debug or release, for knowledge work without code', () => {
    const cwd = fixtureProject();
    const output = runKeywordHook(cwd, 'zbadaj źródła o rynku', 'session-stage-research', ON);
    expect(output).toContain('oh-my-claudecode:research');
    expect(output).not.toContain('oh-my-claudecode:debug');
    expect(output).not.toContain('oh-my-claudecode:release');
  });

  it('gives no hint without the switch', () => {
    const cwd = fixtureProject();
    writeFileSync(join(cwd, 'package.json'), '{}\n');
    expect(runKeywordHook(cwd, STACK_PROMPT, 'session-stage-off')).toBe('');
  });

  it('gives no hint when keyword-detector is skipped', () => {
    const cwd = fixtureProject();
    writeFileSync(join(cwd, 'package.json'), '{}\n');
    expect(runKeywordHook(cwd, STACK_PROMPT, 'session-stage-skip', { ...ON, OMC_SKIP_HOOKS: 'keyword-detector' })).toBe('');
  });
});

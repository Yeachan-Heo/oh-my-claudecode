import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEV_TERMS,
  KNOWLEDGE_TERMS,
  detectWorkContext,
  projectScanDirectory,
  scanProjectFiles,
  stageHintNoteFor,
  suggestStageSkill,
  workContextNoteFor,
  writeWorkContextMode,
} from '../../scripts/lib/work-context.mjs';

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
  it('counts a term stem once, however many of its inflections the prompt uses', () => {
    const result = detectWorkContext({ prompt: 'test testy testów raport', files: [], state: 'auto' });
    expect(result.context).toBe('dev');
    expect(result.confidence).toBe('low');
    expect(result.signals.dev_terms).toEqual(['test', 'testy', 'testów']);
  });

  it('handles a prompt with many repeated term matches without spreading them into a call', () => {
    const prompt = 'api '.repeat(100000);
    let result: ReturnType<typeof detectWorkContext> | undefined;
    expect(() => { result = detectWorkContext({ prompt, files: [], state: 'dev' }); }).not.toThrow();
    expect(result?.context).toBe('dev');
    expect(result?.signals.dev_terms).toContain('api');
  });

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

  it('counts an overlapping stem match once, so one word is not medium confidence', () => {
    const result = detectWorkContext({ prompt: 'literature', files: [], state: 'auto' });

    expect(result.context).toBe('knowledge');
    expect(result.confidence).toBe('low');
    expect(result.signals.knowledge_terms).toEqual(['literature']);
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
        files_scanned: true,
        manifests: [],
        doc_files: 0,
        code_files: 0,
      },
    });
  });

  it('lists the project files only when they can decide: the prompt terms tie and no mode is explicit', () => {
    const files = vi.fn(() => ['package.json']);
    detectWorkContext({ prompt: 'summarize the interviews', files, state: 'auto' });
    detectWorkContext({ prompt: 'fix the failing test', files, state: 'knowledge' });
    expect(files).not.toHaveBeenCalled();

    const tied = detectWorkContext({ prompt: '', files, state: 'auto' });
    expect(files).toHaveBeenCalledTimes(1);
    expect(tied.signals.files_scanned).toBe(true);
    expect(tied.signals.manifests).toEqual(['package.json']);
  });
});

describe('scanProjectFiles', () => {
  const scanRoots: string[] = [];
  const tree = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'work-context-scan-'));
    scanRoots.push(root);
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    return root;
  };
  afterAll(() => {
    for (const root of scanRoots) rmSync(root, { recursive: true, force: true });
  });

  it('lists the root files before a large subdirectory can use up the limit', () => {
    const many: Record<string, string> = { 'package.json': '{}' };
    for (let index = 0; index < 510; index += 1) many[`docs/note-${index}.md`] = '';
    const files = scanProjectFiles(tree(many));
    expect(files).toContain('package.json');
    expect(files).toHaveLength(500);
  });

  it('caps scheduled directories as well as directory reads', () => {
    const root = tree({});
    for (let index = 0; index < 260; index += 1) mkdirSync(join(root, `dir-${index}`));
    const originalPush = Array.prototype.push;
    let scheduled = 0;
    // Count queue entries { dir, prefix, depth } pushed by the scan; the files array only receives strings.
    Array.prototype.push = function push(this: unknown[], ...items: unknown[]): number {
      for (const item of items) {
        if (item && typeof item === 'object' && 'depth' in item && 'prefix' in item && 'dir' in item) scheduled += 1;
      }
      return originalPush.apply(this, items);
    } as typeof Array.prototype.push;
    try {
      scanProjectFiles(root);
    } finally {
      Array.prototype.push = originalPush;
    }
    expect(scheduled).toBeLessThanOrEqual(199);
  });

  it('skips dot directories and node_modules, and goes two directory levels down', () => {
    const files = scanProjectFiles(
      tree({
        'top.md': '',
        '.git/config': '',
        'node_modules/pkg/index.js': '',
        'a/b/shallow.md': '',
        'a/b/c/deep.md': '',
      }),
    );
    expect(files.sort()).toEqual(['a/b/shallow.md', 'top.md']);
  });
});

describe('workContextNoteFor', () => {
  const noteRoots: string[] = [];
  const omcRoot = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'work-context-note-'));
    noteRoots.push(root);
    return root;
  };
  afterAll(() => {
    for (const root of noteRoots) rmSync(root, { recursive: true, force: true });
  });

  const knowledge = (): ReturnType<typeof detectWorkContext> =>
    detectWorkContext({ prompt: 'summarize the interviews', files: [], state: 'auto' });
  const devHigh = (): ReturnType<typeof detectWorkContext> =>
    detectWorkContext({ prompt: 'fix the failing test in the api endpoint', files: [], state: 'auto' });
  const lowConfidence = (): ReturnType<typeof detectWorkContext> => detectWorkContext({ files: [], state: 'auto' });
  const seenPaths = (root: string, sessionId: string) => {
    const path = join(root, 'state', 'sessions', sessionId, 'work-context-seen.json');
    return { readPath: path, writePath: path };
  };
  const emittedNoteFor = (paths: ReturnType<typeof seenPaths> | null, result: ReturnType<typeof detectWorkContext>): string => {
    const notes = workContextNoteFor(paths, result);
    notes.commit();
    return notes.text;
  };

  it('does not persist the knowledge sentinel until the note is committed', () => {
    const root = omcRoot();
    const paths = seenPaths(root, 'session-pending');
    const pending = workContextNoteFor(paths, knowledge());
    expect(pending.text).toContain(NOTE_START);
    expect(existsSync(paths.writePath)).toBe(false);
    expect(workContextNoteFor(paths, knowledge()).text).toContain(NOTE_START);
    pending.commit();
    expect(existsSync(paths.writePath)).toBe(true);
    expect(workContextNoteFor(paths, knowledge()).text).toBe('');
  });

  it('gives no note for a single word that matches overlapping stems', () => {
    const root = omcRoot();
    const single = detectWorkContext({ prompt: 'literature', files: [], state: 'auto' });
    expect(emittedNoteFor(seenPaths(root, 'session-overlap'), single)).toBe('');
  });

  it('does not repeat the note after a low-confidence prompt between two knowledge prompts', () => {
    const root = omcRoot();
    expect(emittedNoteFor(seenPaths(root, 'session-a'), knowledge())).toContain(NOTE_START);
    expect(emittedNoteFor(seenPaths(root, 'session-a'), lowConfidence())).toBe('');
    expect(emittedNoteFor(seenPaths(root, 'session-a'), knowledge())).toBe('');
  });

  it('gives the note again after a confident dev reading in the same session', () => {
    const root = omcRoot();
    expect(emittedNoteFor(seenPaths(root, 'session-b'), knowledge())).toContain(NOTE_START);
    expect(emittedNoteFor(seenPaths(root, 'session-b'), devHigh())).toBe('');
    expect(emittedNoteFor(seenPaths(root, 'session-b'), knowledge())).toContain(NOTE_START);
  });

  it('gives the note on every due prompt without session paths, and records nothing', () => {
    const root = omcRoot();
    expect(emittedNoteFor(null, knowledge())).toContain(NOTE_START);
    expect(emittedNoteFor(null, knowledge())).toContain(NOTE_START);
    expect(existsSync(join(root, 'state'))).toBe(false);
  });
});

describe('term lists', () => {
  it('keeps every stem distinct, with no stem a prefix of another in either list', () => {
    const stems = [...KNOWLEDGE_TERMS, ...DEV_TERMS];
    expect(new Set(stems).size).toBe(stems.length);
    for (const stem of stems) {
      for (const other of stems) {
        if (other !== stem) expect(other.startsWith(stem), `${stem} is a prefix of ${other}`).toBe(false);
      }
    }
  });
});

describe('projectScanDirectory', () => {
  const roots: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const tempRoot = (prefix: string): string => {
    const root = mkdtempSync(join(tmpdir(), prefix));
    roots.push(root);
    return root;
  };
  // A workspace marker with a git repo (repoA) inside it, and a directory without git (notes) in the workspace.
  const workspace = (): { ws: string; repoA: string; notes: string } => {
    const ws = tempRoot('work-context-ws-');
    writeFileSync(join(ws, '.omc-workspace'), '{}\n');
    const repoA = join(ws, 'repoA');
    mkdirSync(join(repoA, 'src', 'deep'), { recursive: true });
    execFileSync('git', ['init', '--quiet', repoA], { stdio: 'pipe' });
    writeFileSync(join(repoA, 'package.json'), '{}');
    writeFileSync(join(repoA, 'README.md'), '');
    writeFileSync(join(repoA, 'spec.pdf'), '');
    writeFileSync(join(repoA, 'src', 'deep', 'app.ts'), '');
    const notes = join(ws, 'notes');
    mkdirSync(notes);
    return { ws, repoA, notes };
  };
  const contextFor = (directory: string): string =>
    detectWorkContext({ files: scanProjectFiles(projectScanDirectory(directory)), state: 'auto' }).context;

  it('starts the scan at the nearest git root in a workspace, not at the workspace marker', () => {
    const { repoA } = workspace();
    expect(projectScanDirectory(repoA)).toBe(repoA);
    expect(projectScanDirectory(join(repoA, 'src', 'deep'))).toBe(repoA);
    expect(contextFor(repoA)).toBe('dev');
    expect(contextFor(join(repoA, 'src', 'deep'))).toBe('dev');
  });

  it('scans the workspace when the session is in it and in no git repo', () => {
    const { ws, notes } = workspace();
    expect(projectScanDirectory(ws)).toBe(ws);
    expect(projectScanDirectory(notes)).toBe(ws);
    expect(scanProjectFiles(ws)).toContain('repoA/package.json');
  });

  it('ignores the workspace marker when OMC_DISABLE_MULTIREPO is 1, and keeps the git root', () => {
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    const { ws, repoA, notes } = workspace();
    expect(projectScanDirectory(notes)).toBe(notes);
    expect(projectScanDirectory(ws)).toBe(ws);
    expect(projectScanDirectory(join(repoA, 'src', 'deep'))).toBe(repoA);
  });

  it('uses the workspace marker when OMC_DISABLE_MULTIREPO is 0', () => {
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '0');
    const { ws, notes } = workspace();
    expect(projectScanDirectory(notes)).toBe(ws);
  });

  it('does not use a home directory that is a git repo as the root of a session in its subdirectory', () => {
    const home = tempRoot('work-context-home-');
    execFileSync('git', ['init', '--quiet', home], { stdio: 'pipe' });
    const inne = join(home, 'inne');
    mkdirSync(inne);
    const proj = join(home, 'proj');
    mkdirSync(join(proj, 'src'), { recursive: true });
    execFileSync('git', ['init', '--quiet', proj], { stdio: 'pipe' });
    vi.stubEnv('HOME', home);
    expect(projectScanDirectory(inne)).toBe(inne);
    expect(projectScanDirectory(home)).toBe(home);
    expect(projectScanDirectory(join(proj, 'src'))).toBe(proj);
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
  return runDetectorHook(KEYWORD_DETECTOR, cwd, prompt, sessionId, env);
}

/** Runs the callback with a copy of the standalone keyword-detector template and its lib directory. */
function withStandaloneTemplate(run: (detectorPath: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), 'work-context-standalone-'));
  try {
    mkdirSync(join(root, 'lib'), { recursive: true });
    cpSync(join(ROOT, 'scripts', 'lib'), join(root, 'lib'), { recursive: true });
    copyFileSync(join(ROOT, 'templates', 'hooks', 'keyword-detector.mjs'), join(root, 'keyword-detector.mjs'));
    run(join(root, 'keyword-detector.mjs'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runDetectorHook(detectorPath: string, cwd: string, prompt: string, sessionId: string, env: NodeJS.ProcessEnv = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'work-context-home-'));
  try {
    const raw = execFileSync(process.execPath, [detectorPath], {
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

  it('gives the note on an explicit /ralplan prompt', () => {
    const cwd = fixtureProject();
    writeWorkContextMode(join(cwd, '.omc'), 'knowledge');
    expect(runKeywordHook(cwd, '/ralplan summarize the research report', 'session-ralplan', ON)).toContain(NOTE_START);
  });

  it('keeps the note for a later prompt when a cancel prompt drops it', () => {
    const cwd = fixtureProject();
    writeWorkContextMode(join(cwd, '.omc'), 'knowledge');
    expect(runKeywordHook(cwd, 'cancelomc', 'session-cancel', ON)).not.toContain(NOTE_START);
    expect(runKeywordHook(cwd, 'hello there', 'session-cancel', ON)).toContain(NOTE_START);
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

  it('reads a project of document files only as knowledge when the prompt does not decide', () => {
    const cwd = projectWith({ 'notes/a.md': '', 'notes/b.docx': '' });
    expect(runKeywordHook(cwd, 'hello there', 'session-docs-only', ON)).toContain(NOTE_START);
  });

  it('reads a project with a package manifest as dev, even with markdown files', () => {
    const cwd = projectWith({ 'package.json': '{}', 'docs/a.md': '', 'docs/b.md': '' });
    expect(runKeywordHook(cwd, 'hello there', 'session-manifest', ON)).not.toContain(NOTE_START);
  });

  it('scans the project root when the hook runs in a subdirectory', () => {
    const cwd = projectWith({ 'package.json': '{}', 'docs/guide.md': '', 'docs/spec.pdf': '' });
    expect(runKeywordHook(cwd, 'hello there', 'session-root-scan', ON)).not.toContain(NOTE_START);
    expect(runKeywordHook(join(cwd, 'docs'), 'hello there', 'session-subdir-scan', ON)).not.toContain(NOTE_START);
  });

  it('scans the project root from a subdirectory in the standalone keyword-detector template', () => {
    const cwd = projectWith({ 'package.json': '{}', 'docs/guide.md': '', 'docs/spec.pdf': '' });
    withStandaloneTemplate((detectorPath) => {
      expect(runDetectorHook(detectorPath, join(cwd, 'docs'), 'hello there', 'session-standalone-subdir', ON)).not.toContain(NOTE_START);
    });
  });

  it('leaves the session record alone for a /ask or retired prompt, so the note is neither repeated nor dropped', () => {
    const cwd = fixtureProject();
    const seen = join(cwd, '.omc', 'state', 'sessions', 'session-ask', 'work-context-seen.json');
    expect(runKeywordHook(cwd, 'summarize the interviews', 'session-ask', ON)).toContain(NOTE_START);
    const recorded = readFileSync(seen, 'utf-8');
    for (const prompt of ['/ask claude fix the failing test in the api endpoint', '/ultrawork fix the failing test in the api endpoint']) {
      expect(runKeywordHook(cwd, prompt, 'session-ask', ON)).not.toContain(NOTE_START);
      expect(readFileSync(seen, 'utf-8')).toBe(recorded);
    }
    expect(runKeywordHook(cwd, 'summarize the interviews', 'session-ask', ON)).not.toContain(NOTE_START);
  });

  it('scans a document-only project in the standalone keyword-detector template when the prompt does not decide', () => {
    const cwd = projectWith({ 'notes/a.md': '', 'notes/b.docx': '' });
    const root = mkdtempSync(join(tmpdir(), 'work-context-standalone-scan-'));
    try {
      mkdirSync(join(root, 'lib'), { recursive: true });
      cpSync(join(ROOT, 'scripts', 'lib'), join(root, 'lib'), { recursive: true });
      copyFileSync(join(ROOT, 'templates', 'hooks', 'keyword-detector.mjs'), join(root, 'keyword-detector.mjs'));
      expect(runDetectorHook(join(root, 'keyword-detector.mjs'), cwd, 'hello there', 'session-standalone-scan', ON)).toContain(NOTE_START);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('gives no note for a document project while the switch is off', () => {
    const cwd = projectWith({ 'notes/a.md': '', 'notes/b.docx': '' });
    expect(runKeywordHook(cwd, 'hello there', 'session-docs-off')).not.toContain(NOTE_START);
  });

  it('gives the stored knowledge note in a plugin session launched from a subdirectory', () => {
    const cwd = fixtureProject();
    const subdir = join(cwd, 'docs');
    mkdirSync(subdir);
    writeWorkContextMode(join(cwd, '.omc'), 'knowledge');
    const pluginRoot = mkdtempSync(join(tmpdir(), 'work-context-plugin-'));
    try {
      mkdirSync(join(pluginRoot, 'dist', 'lib'), { recursive: true });
      writeFileSync(
        join(pluginRoot, 'dist', 'lib', 'worktree-paths.js'),
        `import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
export function getGitTopLevel(cwd) { return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim() || null; }
export function getWorktreeRoot(cwd) { return getGitTopLevel(cwd); }
export function getOmcRoot(root) { return join(root, '.omc'); }
export function resolveSessionStatePaths(stateName, sessionId, root, options) {
  const base = join(root, '.omc', 'state');
  const normalized = stateName.endsWith('-state') ? stateName : \`\${stateName}-state\`;
  const file = options?.fileName ?? \`\${normalized}.json\`;
  const legacy = join(base, file);
  if (!sessionId) return { sessionScoped: '', legacy, effectiveRead: legacy, effectiveWrite: legacy };
  const scoped = join(base, 'sessions', sessionId, file);
  return { sessionScoped: scoped, legacy, effectiveRead: scoped, effectiveWrite: scoped };
}
`,
      );
      expect(
        runDetectorHook(KEYWORD_DETECTOR, subdir, 'hello there', 'session-plugin-subdir', { ...ON, CLAUDE_PLUGIN_ROOT: pluginRoot }),
      ).toContain(NOTE_START);
      expect(existsSync(join(cwd, '.omc', 'state', 'sessions', 'session-plugin-subdir', 'work-context-seen.json'))).toBe(true);
      expect(existsSync(join(subdir, '.omc'))).toBe(false);
    } finally {
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });

  it('gives the stored knowledge note in the standalone keyword-detector template', () => {
    const cwd = fixtureProject();
    writeWorkContextMode(join(cwd, '.omc'), 'knowledge');
    const root = mkdtempSync(join(tmpdir(), 'work-context-standalone-'));
    try {
      mkdirSync(join(root, 'lib'), { recursive: true });
      cpSync(join(ROOT, 'scripts', 'lib'), join(root, 'lib'), { recursive: true });
      copyFileSync(join(ROOT, 'templates', 'hooks', 'keyword-detector.mjs'), join(root, 'keyword-detector.mjs'));
      expect(runDetectorHook(join(root, 'keyword-detector.mjs'), cwd, 'hello there', 'session-standalone', ON)).toContain(NOTE_START);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** A git project with the given files (relative paths) written into it. */
function projectWith(files: Record<string, string>): string {
  const cwd = fixtureProject();
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), content);
  }
  return cwd;
}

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

  it('resolves the stage state path only for a prompt that a stage rule can match', () => {
    const cwd = fixtureProject();
    writeFileSync(join(cwd, 'package.json'), '{}\n');
    const plugin = mkdtempSync(join(tmpdir(), 'work-context-plugin-'));
    cwds.push(plugin);
    const log = join(plugin, 'stage-path-calls.log');
    mkdirSync(join(plugin, 'dist', 'lib'), { recursive: true });
    writeFileSync(join(plugin, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(plugin, 'dist', 'lib', 'worktree-paths.js'), [
      "import { appendFileSync, mkdirSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'export function getOmcRoot(directory) {',
      "  return join(directory, '.omc');",
      '}',
      'export function resolveSessionStatePaths(stateName, sessionId, directory) {',
      "  const path = join(directory, '.omc', 'state', 'sessions', sessionId, stateName + '.json');",
      "  if (stateName === 'stage-hints') {",
      `    appendFileSync(${JSON.stringify(log)}, 'call\\n');`,
      '    mkdirSync(join(directory, \'.omc\', \'state\', \'sessions\', sessionId), { recursive: true });',
      '  }',
      '  return { effectiveRead: path, effectiveWrite: path, sessionScoped: path, legacy: path };',
      '}',
      '',
    ].join('\n'));
    const env = { ...ON, CLAUDE_PLUGIN_ROOT: plugin };
    expect(runKeywordHook(cwd, 'thanks, continue', 'session-stage-plain', env)).toBe('');
    expect(existsSync(log)).toBe(false);
    expect(runKeywordHook(cwd, STACK_PROMPT, 'session-stage-path', env)).toContain('oh-my-claudecode:debug');
    expect(existsSync(log)).toBe(true);
  });

  it('reads the project root for the hint when the session runs in a subdirectory', () => {
    const root = fixtureProject();
    writeFileSync(join(root, 'package.json'), '{}\n');
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'notes.md'), '# Notes\n');
    expect(runKeywordHook(join(root, 'docs'), STACK_PROMPT, 'session-stage-subdir', ON)).toContain('oh-my-claudecode:debug');
  });
});

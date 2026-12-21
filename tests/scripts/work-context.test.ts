import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  detectWorkContext,
  recordWorkContextSeen,
  scanProjectFiles,
  workContextNoteFor,
  writeWorkContextMode,
} from '../../scripts/lib/work-context.mjs';
import { resolveSessionStatePathsForHook } from '../../scripts/lib/state-root.mjs';

const REPORT_PROMPT = 'Napisz raport badawczy z podsumowaniem literatury';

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

  it('counts a word matched by overlapping stems only once', () => {
    const single = detectWorkContext({ prompt: 'literature', files: [], state: 'auto' });
    expect(single.signals.knowledge_terms).toEqual(['literature']);
    expect(single.confidence).toBe('low');

    const mixed = detectWorkContext({ prompt: 'test literature research', files: [], state: 'auto' });
    expect(mixed.signals.knowledge_terms).toEqual(['research', 'literature']);
    expect(mixed.confidence).toBe('low');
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
  const gitRoot = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'work-context-note-'));
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'pipe' });
    noteRoots.push(root);
    return root;
  };
  afterAll(() => {
    for (const root of noteRoots) rmSync(root, { recursive: true, force: true });
  });

  const pathsFor = (directory: string, sessionId: string) =>
    resolveSessionStatePathsForHook(directory, 'work-context-seen', sessionId, {
      fileName: 'work-context-seen.json',
    });
  const knowledge = (): ReturnType<typeof detectWorkContext> =>
    detectWorkContext({ prompt: 'summarize the interviews', files: [], state: 'auto' });
  const devHigh = (): ReturnType<typeof detectWorkContext> =>
    detectWorkContext({ prompt: 'fix the failing test in the api endpoint', files: [], state: 'auto' });
  const lowConfidence = (): ReturnType<typeof detectWorkContext> => detectWorkContext({ files: [], state: 'auto' });

  it('does not repeat the note after a low-confidence prompt between two knowledge prompts', async () => {
    const root = gitRoot();
    const first = await pathsFor(root, 'session-a');
    expect(workContextNoteFor(first, knowledge())).toContain(NOTE_START);
    recordWorkContextSeen(first);
    const paths = await pathsFor(root, 'session-a');
    expect(workContextNoteFor(paths, lowConfidence())).toBe('');
    expect(workContextNoteFor(paths, knowledge())).toBe('');
  });

  it('gives the note again after a confident dev reading in the same session', async () => {
    const root = gitRoot();
    const first = await pathsFor(root, 'session-b');
    expect(workContextNoteFor(first, knowledge())).toContain(NOTE_START);
    recordWorkContextSeen(first);
    const paths = await pathsFor(root, 'session-b');
    expect(workContextNoteFor(paths, devHigh())).toBe('');
    expect(workContextNoteFor(paths, knowledge())).toContain(NOTE_START);
  });

  it('keeps the note due until recordWorkContextSeen is called after emission', async () => {
    const root = gitRoot();
    const paths = await pathsFor(root, 'session-deferred');
    expect(workContextNoteFor(paths, knowledge())).toContain(NOTE_START);
    expect(existsSync(paths.writePath)).toBe(false);
    expect(workContextNoteFor(paths, knowledge())).toContain(NOTE_START);
    recordWorkContextSeen(paths);
    expect(existsSync(paths.writePath)).toBe(true);
    const recorded = await pathsFor(root, 'session-deferred');
    expect(workContextNoteFor(recorded, knowledge())).toBe('');
  });

  it('does not throw and keeps the note due when a dev seen-marker write fails', async () => {
    const root = gitRoot();
    const paths = await pathsFor(root, 'session-dev-write-fail');
    const sessionDir = dirname(paths.writePath);
    mkdirSync(dirname(sessionDir), { recursive: true });
    writeFileSync(sessionDir, 'blocked');

    expect(workContextNoteFor(paths, devHigh())).toBe('');
    expect(workContextNoteFor(paths, knowledge())).toContain(NOTE_START);
  });

  it('reads a legacy seen marker through the canonical session paths', async () => {
    const root = gitRoot();
    const paths = await pathsFor(root, 'session-legacy');
    mkdirSync(dirname(paths.legacyPath), { recursive: true });
    writeFileSync(paths.legacyPath, `${JSON.stringify({ context: 'knowledge' })}\n`);
    const readPaths = await pathsFor(root, 'session-legacy');
    expect(workContextNoteFor(readPaths, knowledge())).toBe('');
  });

  it('gives the note on every due prompt without session paths, and records nothing', () => {
    const root = gitRoot();
    expect(workContextNoteFor(null, knowledge())).toContain(NOTE_START);
    expect(workContextNoteFor(undefined, knowledge())).toContain(NOTE_START);
    expect(existsSync(join(root, '.omc'))).toBe(false);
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

  it('does not mark the note seen when an early return drops it', () => {
    const cwd = fixtureProject();
    writeWorkContextMode(join(cwd, '.omc'), 'knowledge');
    expect(runKeywordHook(cwd, 'cancelomc', 'session-cancel', ON)).not.toContain(NOTE_START);
    expect(runKeywordHook(cwd, 'hello there', 'session-cancel', ON)).toContain(NOTE_START);
  });

  it('gives the note on every due prompt without a valid session id, and records nothing', () => {
    const cwd = fixtureProject();
    expect(runKeywordHook(cwd, 'summarize the interviews', '', ON)).toContain(NOTE_START);
    expect(runKeywordHook(cwd, 'summarize the interviews', '../escape', ON)).toContain(NOTE_START);
    expect(existsSync(join(cwd, '.omc', 'state'))).toBe(false);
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

  it('scans project files from the git root when launched from a subdirectory', () => {
    const cwd = fixtureProject();
    writeFileSync(join(cwd, 'package.json'), '{}');
    writeFileSync(join(cwd, 'app.ts'), '');
    mkdirSync(join(cwd, 'docs'), { recursive: true });
    writeFileSync(join(cwd, 'docs', 'guide.md'), '');
    writeFileSync(join(cwd, 'docs', 'guide.pdf'), '');
    expect(runKeywordHook(join(cwd, 'docs'), 'hello there', 'session-subdir-scan', ON)).not.toContain(NOTE_START);
  });

  it('ignores an ancestor workspace marker when multi-repo resolution is disabled', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'work-context-marker-off-'));
    cwds.push(workspace);
    const repo = join(workspace, 'repo');
    const docs = join(repo, 'docs');
    mkdirSync(docs, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
    writeFileSync(join(workspace, '.omc-workspace'), '{}');
    writeFileSync(join(workspace, 'notes.md'), '');
    writeFileSync(join(workspace, 'report.pdf'), '');
    writeFileSync(join(repo, 'package.json'), '{}');
    writeFileSync(join(repo, 'app.ts'), '');

    expect(runKeywordHook(docs, 'hello there', 'session-multirepo-on', ON)).toContain(NOTE_START);
    expect(runKeywordHook(docs, 'hello there', 'session-multirepo-off', {
      OMC_KNOWLEDGE_MODE: '1',
      OMC_DISABLE_MULTIREPO: '1',
    })).not.toContain(NOTE_START);
  });

  it('continues prompt handling and leaves the note due when the seen marker write fails', () => {
    const cwd = fixtureProject();
    mkdirSync(join(cwd, '.omc', 'state', 'sessions'), { recursive: true });
    writeFileSync(join(cwd, '.omc', 'state', 'sessions', 'session-write-fail'), 'blocked');

    expect(runKeywordHook(cwd, 'summarize the interviews', 'session-write-fail', ON)).toContain(NOTE_START);
    expect(runKeywordHook(cwd, 'summarize the interviews', 'session-write-fail', ON)).toContain(NOTE_START);
  });

  it('keeps the standalone mode read on a workspace marker beneath the home directory', () => {
    const home = mkdtempSync(join(homedir(), 'work-context-marker-home-'));
    try {
      const workspace = join(home, 'workspace');
      const repo = join(workspace, 'repo');
      const docs = join(repo, 'docs');
      mkdirSync(docs, { recursive: true });
      execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
      writeFileSync(join(workspace, '.omc-workspace'), '{}');
      writeWorkContextMode(join(workspace, '.omc'), 'knowledge');

      const context = runKeywordHook(docs, 'hello there', 'session-workspace-marker', {
        OMC_KNOWLEDGE_MODE: '1',
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
      });
      expect(context).toContain(NOTE_START);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('gives no note for a document project while the switch is off', () => {
    const cwd = projectWith({ 'notes/a.md': '', 'notes/b.docx': '' });
    expect(runKeywordHook(cwd, 'hello there', 'session-docs-off')).not.toContain(NOTE_START);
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

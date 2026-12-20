import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  detectWorkContext,
  scanProjectFiles,
  workContextNoteFor,
  writeWorkContextMode,
} from '../../scripts/lib/work-context.mjs';
import { resolveLegacyOmcStateRoot, resolveOmcStateRoot, resolveSessionStatePathsForHook } from '../../scripts/lib/state-root.mjs';

const REPORT_PROMPT = 'Napisz raport badawczy z podsumowaniem literatury';

describe('detectWorkContext', () => {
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

  it('counts overlapping literature stems only once', () => {
    const result = detectWorkContext({ prompt: 'literature', files: [], state: 'auto' });

    expect(result.signals.knowledge_terms).toEqual(['literature']);
    expect(result.confidence).toBe('low');
  });

  it('counts native C/C++ source and header files as code', () => {
    const result = detectWorkContext({
      prompt: 'help me',
      files: ['CMakeLists.txt', 'src/main.c', 'src/engine.cpp', 'include/engine.h', 'README.md', 'docs/manual.pdf'],
      state: 'auto',
    });

    expect(result.context).toBe('dev');
    expect(result.signals.code_files).toBe(3);
    expect(result.signals.manifests).toContain('cmakelists.txt');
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

  it('resolves the project root before scanning from a subdirectory', () => {
    const root = tree({ 'package.json': '{}', 'docs/guide.md': '', 'docs/spec.pdf': '' });
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'pipe' });
    const files = scanProjectFiles(join(root, 'docs'));
    expect(files).toContain('package.json');
    expect(files).toContain('docs/guide.md');
  });

  it('resolves a non-git .omc-workspace marker before scanning from a subdirectory', () => {
    const root = mkdtempSync(join(homedir(), 'work-context-workspace-'));
    scanRoots.push(root);
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, '.omc-workspace'), '{}');
    writeFileSync(join(root, 'a.js'), '');
    writeFileSync(join(root, 'docs', 'guide.md'), '');
    const files = scanProjectFiles(join(root, 'docs'));
    expect(files).toEqual(expect.arrayContaining(['a.js', 'docs/guide.md']));
  });

  it('does not let a temporary-directory workspace marker redirect the scan root', () => {
    const root = tree({ '.omc-workspace': '{}', 'a.js': '', 'docs/guide.md': '' });
    expect(scanProjectFiles(join(root, 'docs'))).toEqual(['guide.md']);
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
});

describe('workContextNoteFor', () => {
  const knowledge = (): ReturnType<typeof detectWorkContext> =>
    detectWorkContext({ prompt: 'summarize the interviews', files: [], state: 'auto' });
  const devHigh = (): ReturnType<typeof detectWorkContext> =>
    detectWorkContext({ prompt: 'fix the failing test in the api endpoint', files: [], state: 'auto' });
  const lowConfidence = (): ReturnType<typeof detectWorkContext> => detectWorkContext({ files: [], state: 'auto' });

  it('does not repeat the note after a low-confidence prompt between two knowledge prompts', async () => {
    const root = fixtureProject();
    const first = await workContextNoteFor(root, 'session-a', knowledge());
    expect(first.text).toContain(NOTE_START);
    first.commit();
    const low = await workContextNoteFor(root, 'session-a', lowConfidence());
    expect(low.text).toBe('');
    low.commit();
    const second = await workContextNoteFor(root, 'session-a', knowledge());
    expect(second.text).toBe('');
    second.commit();
  });

  it('gives the note again after a confident dev reading in the same session', async () => {
    const root = fixtureProject();
    const first = await workContextNoteFor(root, 'session-b', knowledge());
    expect(first.text).toContain(NOTE_START);
    first.commit();
    const dev = await workContextNoteFor(root, 'session-b', devHigh());
    expect(dev.text).toBe('');
    dev.commit();
    const second = await workContextNoteFor(root, 'session-b', knowledge());
    expect(second.text).toContain(NOTE_START);
    second.commit();
  });

  it('records the state at the canonical session path only when committed', async () => {
    const root = fixtureProject();
    const record = join(root, '.omc', 'state', 'sessions', 'session-c', 'work-context-seen.json');
    const first = await workContextNoteFor(root, 'session-c', knowledge());
    expect(first.text).toContain(NOTE_START);
    expect(existsSync(record)).toBe(false);
    const retry = await workContextNoteFor(root, 'session-c', knowledge());
    expect(retry.text).toContain(NOTE_START);
    retry.commit();
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ context: 'knowledge' });
  });

  it('reads and writes the paths returned by the canonical session path resolver', async () => {
    const root = fixtureProject();
    const pluginRoot = mkdtempSync(join(tmpdir(), 'work-context-plugin-'));
    const readFile = join(root, 'resolver-read.json');
    const writeFile = join(root, 'resolver-write.json');
    mkdirSync(join(pluginRoot, 'dist', 'lib'), { recursive: true });
    writeFileSync(join(pluginRoot, 'package.json'), '{"type":"module"}');
    writeFileSync(
      join(pluginRoot, 'dist', 'lib', 'worktree-paths.js'),
      [
        'export const calls = [];',
        'export function resolveSessionStatePaths(stateName, sessionId, directory, options) {',
        '  calls.push({ stateName, sessionId, directory, options });',
        `  return { sessionScoped: ${JSON.stringify(writeFile)}, legacy: ${JSON.stringify(readFile)}, effectiveRead: ${JSON.stringify(readFile)}, effectiveWrite: ${JSON.stringify(writeFile)} };`,
        '}',
      ].join('\n'),
    );
    const previousPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
    try {
      writeFileSync(readFile, JSON.stringify({ context: 'knowledge' }));
      const seen = await workContextNoteFor(root, 'session-d', knowledge());
      expect(seen.text).toBe('');
      seen.commit();
      expect(existsSync(writeFile)).toBe(false);

      rmSync(readFile);
      const fresh = await workContextNoteFor(root, 'session-e', knowledge());
      expect(fresh.text).toContain(NOTE_START);
      fresh.commit();
      expect(JSON.parse(readFileSync(writeFile, 'utf8'))).toEqual({ context: 'knowledge' });
      const resolver = (await import(pathToFileURL(join(pluginRoot, 'dist', 'lib', 'worktree-paths.js')).href)) as {
        calls: unknown[];
      };
      expect(resolver.calls).toEqual([
        { stateName: 'work-context', sessionId: 'session-d', directory: root, options: { fileName: 'work-context-seen.json' } },
        { stateName: 'work-context', sessionId: 'session-e', directory: root, options: { fileName: 'work-context-seen.json' } },
      ]);
    } finally {
      if (previousPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = previousPluginRoot;
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });

  it('gives the note on every due prompt without a valid session id, and records nothing', async () => {
    const root = fixtureProject();
    const empty = await workContextNoteFor(root, '', knowledge());
    expect(empty.text).toContain(NOTE_START);
    empty.commit();
    const escape = await workContextNoteFor(root, '../escape', knowledge());
    expect(escape.text).toContain(NOTE_START);
    escape.commit();
    expect(existsSync(join(root, '.omc', 'state'))).toBe(false);
  });
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const KEYWORD_DETECTOR = join(ROOT, 'scripts', 'keyword-detector.mjs');
const STANDALONE_ROOT = mkdtempSync(join(tmpdir(), 'work-context-standalone-'));
const STANDALONE_KEYWORD_DETECTOR = join(STANDALONE_ROOT, 'hooks', 'keyword-detector.mjs');
mkdirSync(join(STANDALONE_ROOT, 'hooks'), { recursive: true });
cpSync(join(ROOT, 'templates', 'hooks', 'keyword-detector.mjs'), STANDALONE_KEYWORD_DETECTOR);
cpSync(join(ROOT, 'scripts', 'lib'), join(STANDALONE_ROOT, 'hooks', 'lib'), { recursive: true });
const NOTE_START = '[OMC WORK CONTEXT: knowledge]';
const cwds: string[] = [];

afterAll(() => {
  for (const cwd of cwds) rmSync(cwd, { recursive: true, force: true });
  rmSync(STANDALONE_ROOT, { recursive: true, force: true });
});

/** A git project for the hook: its state root is <project>/.omc, as in the other keyword detector tests. */
function fixtureProject(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'work-context-project-'));
  cwds.push(cwd);
  execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'pipe' });
  return cwd;
}

function runKeywordHook(
  cwd: string,
  prompt: string,
  sessionId: string,
  env: NodeJS.ProcessEnv = {},
  detectorPath = KEYWORD_DETECTOR,
  extraInput: Record<string, unknown> = {},
): string {
  const home = mkdtempSync(join(tmpdir(), 'work-context-home-'));
  try {
    const raw = execFileSync(process.execPath, [detectorPath], {
      cwd,
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd, session_id: sessionId, prompt, ...extraInput }),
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

  it('gives no note for a document project while the switch is off', () => {
    const cwd = projectWith({ 'notes/a.md': '', 'notes/b.docx': '' });
    expect(runKeywordHook(cwd, 'hello there', 'session-docs-off')).not.toContain(NOTE_START);
  });

  it('does not let overlapping stems activate document guidance on a coding prompt', () => {
    const cwd = projectWith({ 'package.json': '{}', 'src/main.ts': '' });
    expect(runKeywordHook(cwd, 'Refactor literature report handling in src/main.ts', 'session-literature', ON)).not.toContain(NOTE_START);
  });

  it('does not classify a C/C++ project as knowledge from its documents alone', () => {
    const cwd = projectWith({
      'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.20)',
      'src/main.c': 'int main(void) { return 0; }',
      'src/engine.cpp': 'int engine() { return 1; }',
      'include/engine.h': 'int engine();',
      'README.md': '# Project',
      'docs/manual.pdf': '',
    });
    expect(runKeywordHook(cwd, 'hello there', 'session-native', ON)).not.toContain(NOTE_START);
  });

  it('scans the project root when the hook runs in a subdirectory', () => {
    const cwd = projectWith({ 'package.json': '{}', 'docs/guide.md': '', 'docs/spec.pdf': '' });
    expect(runKeywordHook(cwd, 'help me', 'session-root', ON)).not.toContain(NOTE_START);
    expect(runKeywordHook(join(cwd, 'docs'), 'help me', 'session-subdir', ON)).not.toContain(NOTE_START);
  });

  it('keeps the workspace marker scope when scanning from a subdirectory', () => {
    const cwd = mkdtempSync(join(homedir(), 'work-context-workspace-'));
    cwds.push(cwd);
    writeFileSync(join(cwd, '.omc-workspace'), '{}');
    for (const name of ['a.js', 'b.js', 'c.js']) writeFileSync(join(cwd, name), '');
    mkdirSync(join(cwd, 'docs'), { recursive: true });
    writeFileSync(join(cwd, 'docs', 'a.md'), '');
    writeFileSync(join(cwd, 'docs', 'b.md'), '');
    expect(scanProjectFiles(join(cwd, 'docs'))).toEqual(expect.arrayContaining(['a.js', 'docs/a.md']));
    expect(runKeywordHook(join(cwd, 'docs'), 'help me', 'session-workspace', ON)).not.toContain(NOTE_START);
  });

  it('includes the context note in successful named workflow startup', () => {
    for (const detectorPath of [KEYWORD_DETECTOR, STANDALONE_KEYWORD_DETECTOR]) {
      const cwd = fixtureProject();
      const sessionId = `session-workflow-${detectorPath === KEYWORD_DETECTOR ? 'plugin' : 'standalone'}`;
      const configDir = join(cwd, '.claude');
      mkdirSync(join(configDir, 'projects'), { recursive: true });
      writeFileSync(join(configDir, 'omc.jsonc'), JSON.stringify({
        autopilot: { workflows: { 'release-flow': { version: 1, stages: ['ralplan', 'execution'] } } },
      }));
      const transcriptPath = join(configDir, 'projects', `${sessionId}.jsonl`);
      writeFileSync(transcriptPath, '');
      writeWorkContextMode(join(cwd, '.omc'), 'knowledge');
      const output = runKeywordHook(
        cwd,
        '/oh-my-claudecode:autopilot --workflow release-flow summarize the interviews',
        sessionId,
        { ...ON, CLAUDE_CONFIG_DIR: configDir },
        detectorPath,
        { transcript_path: transcriptPath },
      );
      expect(output).toContain(NOTE_START);
      expect(output.length).toBeGreaterThan(NOTE_START.length);
    }
  });

  it.each(['team', 'ralph'] as const)('includes and commits the context note on approved %s execution follow-up', (mode) => {
    const cwd = fixtureProject();
    const sessionId = `session-followup-${mode}`;
    const sessionStateDir = join(cwd, '.omc', 'state', 'sessions', sessionId);
    const plansDir = join(cwd, '.omx', 'plans');
    mkdirSync(sessionStateDir, { recursive: true });
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(join(sessionStateDir, 'ralplan-state.json'), JSON.stringify({
      active: false,
      session_id: sessionId,
      current_phase: 'complete',
      completed_at: new Date().toISOString(),
    }));
    writeFileSync(join(plansDir, 'prd-approved.md'), [
      '# PRD', '', '## Acceptance criteria', '- done', '', '## Requirement coverage map', '- req -> impl', '',
      `omx ${mode} "implement approved plan"`, '',
    ].join('\n'));
    writeFileSync(join(plansDir, 'test-spec-approved.md'), [
      '# Test Spec', '', '## Unit coverage', '- unit', '', '## Verification mapping', '- verify', '',
    ].join('\n'));
    writeWorkContextMode(join(cwd, '.omc'), 'knowledge');

    const output = runKeywordHook(cwd, mode, sessionId, ON);
    expect(output).toContain(NOTE_START);
    expect(runKeywordHook(cwd, mode, sessionId, ON)).not.toContain(NOTE_START);
  });

  it('includes the context note on an explicit /ralplan invocation', () => {
    const cwd = fixtureProject();
    writeWorkContextMode(join(cwd, '.omc'), 'knowledge');
    const output = runKeywordHook(cwd, '/ralplan summarize the interviews', 'session-ralplan', ON);
    expect(output).toContain(NOTE_START);
    expect(output).toContain('[RALPLAN INIT]');
    expect(runKeywordHook(cwd, '/ralplan summarize the interviews', 'session-ralplan', ON)).not.toContain(NOTE_START);
  });

  it('does not record the note when an early return drops it', () => {
    const cwd = fixtureProject();
    writeWorkContextMode(join(cwd, '.omc'), 'knowledge');
    expect(runKeywordHook(cwd, 'stopomc', 'session-cancel', ON)).not.toContain(NOTE_START);
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', 'session-cancel', 'work-context-seen.json'))).toBe(false);
    expect(runKeywordHook(cwd, 'hello there', 'session-cancel', ON)).toContain(NOTE_START);
  });

  it('gives the note through the standalone hook template and defers the record on cancel', () => {
    const cwd = fixtureProject();
    writeWorkContextMode(join(cwd, '.omc'), 'knowledge');
    expect(runKeywordHook(cwd, 'stopomc', 'session-standalone', ON, STANDALONE_KEYWORD_DETECTOR)).not.toContain(NOTE_START);
    expect(existsSync(join(cwd, '.omc', 'state', 'sessions', 'session-standalone', 'work-context-seen.json'))).toBe(false);
    expect(runKeywordHook(cwd, 'hello there', 'session-standalone', ON, STANDALONE_KEYWORD_DETECTOR)).toContain(NOTE_START);
    expect(runKeywordHook(cwd, 'hello there', 'session-standalone', ON, STANDALONE_KEYWORD_DETECTOR)).not.toContain(NOTE_START);
  });
});

describe('resolveOmcStateRoot plugin delegation', () => {
  it('normalizes a subdirectory to the git worktree root before delegating', async () => {
    const root = fixtureProject();
    const subdir = join(root, 'docs');
    mkdirSync(subdir);
    const pluginRoot = mkdtempSync(join(tmpdir(), 'work-context-state-root-'));
    mkdirSync(join(pluginRoot, 'dist', 'lib'), { recursive: true });
    writeFileSync(join(pluginRoot, 'package.json'), '{"type":"module"}');
    writeFileSync(join(pluginRoot, 'dist', 'lib', 'worktree-paths.js'), [
      'export function getWorktreeRoot(directory) {',
      `  if (directory !== ${JSON.stringify(subdir)}) throw new Error('expected subdirectory');`,
      `  return ${JSON.stringify(root)};`,
      '}',
      'export function getOmcRoot(directory) {',
      `  if (directory === ${JSON.stringify(root)}) return ${JSON.stringify(join(root, '.omc'))};`,
      `  return ${JSON.stringify(join(subdir, '.omc'))};`,
      '}',
    ].join('\n'));
    const previousPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
    try {
      expect(await resolveOmcStateRoot(subdir)).toBe(join(root, '.omc'));
    } finally {
      if (previousPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = previousPluginRoot;
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });

  it('preserves a workspace marker below the enclosing git root before delegating', async () => {
    const base = mkdtempSync(join(homedir(), 'work-context-state-root-workspace-'));
    const pluginRoot = mkdtempSync(join(tmpdir(), 'work-context-state-root-'));
    const previousPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    try {
      const repo = join(base, 'repo');
      const workspace = join(repo, 'workspace');
      const subdir = join(workspace, 'sub');
      mkdirSync(subdir, { recursive: true });
      execFileSync('git', ['init', '--quiet'], { cwd: repo, stdio: 'pipe' });
      writeFileSync(join(workspace, '.omc-workspace'), '{}');
      mkdirSync(join(pluginRoot, 'dist', 'lib'), { recursive: true });
      writeFileSync(join(pluginRoot, 'package.json'), '{"type":"module"}');
      writeFileSync(join(pluginRoot, 'dist', 'lib', 'worktree-paths.js'), [
        `export function getWorktreeRoot() { return ${JSON.stringify(repo)}; }`,
        `export function getGitTopLevel() { return ${JSON.stringify(repo)}; }`,
        'export function getOmcRoot(directory) {',
        `  if (directory !== ${JSON.stringify(workspace)}) throw new Error('expected workspace root');`,
        `  return ${JSON.stringify(join(workspace, '.omc'))};`,
        '}',
      ].join('\n'));
      process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
      expect(await resolveOmcStateRoot(subdir)).toBe(join(workspace, '.omc'));
    } finally {
      if (previousPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = previousPluginRoot;
      rmSync(base, { recursive: true, force: true });
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });

  it('passes the normalized anchor to canonical session path resolution', async () => {
    const root = fixtureProject();
    const subdir = join(root, 'docs');
    mkdirSync(subdir);
    const pluginRoot = mkdtempSync(join(tmpdir(), 'work-context-session-root-'));
    mkdirSync(join(pluginRoot, 'dist', 'lib'), { recursive: true });
    writeFileSync(join(pluginRoot, 'package.json'), '{"type":"module"}');
    writeFileSync(join(pluginRoot, 'dist', 'lib', 'worktree-paths.js'), [
      `export function getWorktreeRoot() { return ${JSON.stringify(root)}; }`,
      'export function resolveSessionStatePaths(stateName, sessionId, directory, options) {',
      `  if (directory !== ${JSON.stringify(root)}) throw new Error('expected normalized root');`,
      `  return { effectiveRead: ${JSON.stringify(join(root, 'read.json'))}, effectiveWrite: ${JSON.stringify(join(root, 'write.json'))}, sessionScoped: ${JSON.stringify(join(root, 'session.json'))}, legacy: ${JSON.stringify(join(root, 'legacy.json'))} };`,
      '}',
    ].join('\n'));
    const previousPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
    try {
      await expect(resolveSessionStatePathsForHook(subdir, 'ralph', 'session-x')).resolves.toEqual({
        readPath: join(root, 'read.json'),
        writePath: join(root, 'write.json'),
        sessionScopedPath: join(root, 'session.json'),
        legacyPath: join(root, 'legacy.json'),
      });
    } finally {
      if (previousPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = previousPluginRoot;
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });
  it('prefers owner-matched HOME legacy session files for standalone workspace roots', async () => {
    const workspace = mkdtempSync(join(homedir(), 'work-context-workspace-'));
    const sessionId = `home-legacy-${process.pid}-${Date.now()}`;
    const homeLegacy = join(homedir(), '.omc', 'state', 'sessions', sessionId, 'ralph-state.json');
    mkdirSync(dirname(homeLegacy), { recursive: true });
    writeFileSync(homeLegacy, JSON.stringify({ active: true }));
    const previousPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    const previousStateDir = process.env.OMC_STATE_DIR;
    try {
      const subdir = join(workspace, 'sub');
      mkdirSync(join(workspace, '.omc', 'state'), { recursive: true });
      mkdirSync(subdir, { recursive: true });
      writeFileSync(join(workspace, '.omc-workspace'), '{}');
      writeFileSync(join(workspace, '.omc', 'state', 'ralph-state.json'), JSON.stringify({ active: false }));
      delete process.env.CLAUDE_PLUGIN_ROOT;
      delete process.env.OMC_STATE_DIR;

      const paths = await resolveSessionStatePathsForHook(subdir, 'ralph', sessionId);
      expect(paths.readPath).toBe(homeLegacy);
      expect(paths.sessionScopedPath).toBe(homeLegacy);
      expect(paths.writePath).toBe(join(workspace, '.omc', 'state', 'sessions', sessionId, 'ralph-state.json'));
    } finally {
      if (previousPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = previousPluginRoot;
      if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
      else process.env.OMC_STATE_DIR = previousStateDir;
      rmSync(workspace, { recursive: true, force: true });
      rmSync(join(homedir(), '.omc', 'state', 'sessions', sessionId), { recursive: true, force: true });
    }
  });

  it('falls back to legacy subdirectory session state while writing to the normalized root', async () => {
    const root = fixtureProject();
    const subdir = join(root, 'packages', 'app');
    const legacySessionDir = join(subdir, '.omc', 'state', 'sessions', 'legacy-session');
    mkdirSync(legacySessionDir, { recursive: true });
    writeFileSync(join(legacySessionDir, 'ralph-state.json'), JSON.stringify({ active: true }));
    mkdirSync(join(root, '.omc', 'state'), { recursive: true });
    writeFileSync(join(root, '.omc', 'state', 'ralph-state.json'), JSON.stringify({ active: false }));
    const pluginRoot = mkdtempSync(join(tmpdir(), 'work-context-legacy-session-'));
    mkdirSync(join(pluginRoot, 'dist', 'lib'), { recursive: true });
    writeFileSync(join(pluginRoot, 'package.json'), '{"type":"module"}');
    writeFileSync(join(pluginRoot, 'dist', 'lib', 'worktree-paths.js'), [
      "import { existsSync } from 'node:fs';",
      "import { join } from 'node:path';",
      `export function getWorktreeRoot() { return ${JSON.stringify(root)}; }`,
      `export function getGitTopLevel() { return ${JSON.stringify(root)}; }`,
      'export function getOmcRoot(directory) { return join(directory, ".omc"); }',
      'export function resolveSessionStatePaths(stateName, sessionId, directory, options = {}) {',
      '  const normalizedName = stateName.endsWith("-state") ? stateName : `${stateName}-state`;',
      '  const fileName = options.fileName ?? `${normalizedName}.json`;',
      '  const legacy = join(directory, ".omc", "state", fileName);',
      '  const sessionScoped = sessionId ? join(directory, ".omc", "state", "sessions", sessionId, fileName) : "";',
      '  return { legacy, sessionScoped, effectiveRead: existsSync(sessionScoped) ? sessionScoped : legacy, effectiveWrite: sessionScoped || legacy };',
      '}',
    ].join('\n'));
    const previousPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
    try {
      await expect(resolveSessionStatePathsForHook(subdir, 'ralph', 'legacy-session')).resolves.toEqual({
        readPath: join(legacySessionDir, 'ralph-state.json'),
        writePath: join(root, '.omc', 'state', 'sessions', 'legacy-session', 'ralph-state.json'),
        sessionScopedPath: join(legacySessionDir, 'ralph-state.json'),
        legacyPath: join(root, '.omc', 'state', 'ralph-state.json'),
      });
      expect(await resolveLegacyOmcStateRoot(subdir)).toBe(join(subdir, '.omc'));
    } finally {
      if (previousPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
      else process.env.CLAUDE_PLUGIN_ROOT = previousPluginRoot;
      rmSync(pluginRoot, { recursive: true, force: true });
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

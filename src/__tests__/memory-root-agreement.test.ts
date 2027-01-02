import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { clearWorktreeCache, folderProjectMemoryPath, getWorktreeProjectMemoryPath } from '../lib/worktree-paths.js';
import { legacyProjectMemoryPath } from '../lib/memory-location.js';
import { onSessionStart } from '../hooks/wiki/session-hooks.js';
import { contextCollector } from '../features/context-injector/collector.js';
import { registerProjectMemoryContext } from '../hooks/project-memory/index.js';
import { resolveMemoryUtilityRoot, resolveSessionMemoryRoot } from '../hooks/project-memory/root.js';
import { loadProjectMemory, readableMemoryPath, saveProjectMemory } from '../hooks/project-memory/storage.js';
import { appendInboxRows, readInbox, type InboxRow } from '../hooks/memory-capture/inbox.js';
import { memoryInboxAcceptCommand, memoryInboxListCommand, memoryInboxRejectCommand } from '../cli/commands/memory-inbox.js';
import { memoryDirectivesListCommand, memoryDirectivesRemoveCommand } from '../cli/commands/memory-directives.js';
import { openConflicts } from '../lib/memory-guard/open-conflicts.js';
import { projectMemoryReadTool, projectMemoryWriteTool } from '../tools/memory-tools.js';
import { wikiIngestTool } from '../tools/wiki-tools.js';

type WikiResult = { isError?: boolean; content: Array<{ text: string }> };

const CANDIDATE: InboxRow = {
  id: 'cand-0123456789ab',
  time: '2026-12-31T10:00:00.000Z',
  session: 'sess-1',
  text: 'Deploy only on Thursdays.',
  trigger: 'Remember',
  status: 'candidate',
};

function captureLogger(): { lines: string[]; logger: { log: (message?: unknown) => void; error: (message?: unknown) => void } } {
  const lines: string[] = [];
  return {
    lines,
    logger: {
      log: (message?: unknown) => { lines.push(String(message)); },
      error: (message?: unknown) => { lines.push(String(message)); },
    },
  };
}

// With OMC_MEMORY=1 a page written by a wiki tool is the page the session start hook reads, whatever the directories
// around the session are: the tool and the hook take the root from the same memory location of the session directory.
const ENV_NAMES = ['HOME', 'USERPROFILE', 'OMC_MEMORY', 'OMC_STATE_DIR'] as const;

describe('memory root agreement under OMC_MEMORY=1', () => {
  let base: string;
  let home: string;
  let originalCwd: string;
  const originalEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const name of ENV_NAMES) originalEnv.set(name, process.env[name]);
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-root-agreement-')));
    home = join(base, 'home');
    mkdirSync(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_MEMORY = '1';
    delete process.env.OMC_STATE_DIR;
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    for (const name of ENV_NAMES) {
      const value = originalEnv.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });

  function enterSession(dir: string): void {
    process.chdir(dir);
    clearWorktreeCache();
  }

  function ingest(session: string, title: string): Promise<WikiResult> {
    return wikiIngestTool.handler({
      title,
      content: `${title} body.`,
      tags: ['memory'],
      category: 'reference',
      workingDirectory: session,
    });
  }

  it('counts a page written from a subdirectory of a home directory that is a git repository, and does not list its title before approval', async () => {
    execFileSync('git', ['init', '-q', home]);
    const session = join(home, 'scratch');
    mkdirSync(session);
    enterSession(session);

    const written = await ingest(session, 'Scratch Deploy Notes');
    expect(written.isError).not.toBe(true);
    expect(existsSync(join(session, '.omc', 'wiki'))).toBe(true);
    expect(existsSync(join(home, '.omc'))).toBe(false);

    const started = onSessionStart({ cwd: session }).additionalContext ?? '';
    expect(started).toContain('[LLM Wiki: 1 pages');
    expect(started).not.toContain('Scratch Deploy Notes');
  });

  it('counts a page written from app/src when package.json sits above it outside git, and does not list its title before approval', async () => {
    const app = join(base, 'app');
    const session = join(app, 'src');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{}\n');
    enterSession(session);

    const written = await ingest(session, 'App Source Notes');
    expect(written.isError).not.toBe(true);

    const started = onSessionStart({ cwd: session }).additionalContext ?? '';
    expect(started).toContain('[LLM Wiki: 1 pages');
    expect(started).not.toContain('App Source Notes');
  });

  it('refuses a home directory that is a git repository with a reason, and the session start stays silent', async () => {
    execFileSync('git', ['init', '-q', home]);
    enterSession(home);

    const written = await ingest(home, 'Home Page');
    expect(written.isError).toBe(true);
    expect(written.content[0].text).toContain('Memory location refused');
    expect(onSessionStart({ cwd: home })).toEqual({});

    const noted = await projectMemoryWriteTool.handler({ memory: { techStack: { languages: ['TypeScript'] } }, workingDirectory: home });
    expect(noted.content[0].text).toContain('Memory location refused');
    expect(existsSync(join(home, '.omc'))).toBe(false);
  });

  it('stores a project note and reads it back in app/src, and the session start feeds it from the same file', async () => {
    const app = join(base, 'app');
    const session = join(app, 'src');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{}\n');
    enterSession(session);

    // The session start feeds project memory into the wiki only once the session has a wiki.
    expect((await ingest(session, 'App Source Notes')).isError).not.toBe(true);

    const written = await projectMemoryWriteTool.handler({ memory: { techStack: { languages: ['TypeScript'] } }, workingDirectory: session });
    expect(written.content[0].text).toContain(`Path: ${getWorktreeProjectMemoryPath(session)}`);
    expect(existsSync(getWorktreeProjectMemoryPath(session))).toBe(true);
    expect(existsSync(getWorktreeProjectMemoryPath(app))).toBe(false);

    const read = await projectMemoryReadTool.handler({ section: 'techStack', workingDirectory: session });
    expect(read.content[0].text).toContain('TypeScript');

    onSessionStart({ cwd: session });
    expect(readFileSync(join(session, '.omc', 'wiki', 'environment.md'), 'utf-8')).toContain('**Languages:** TypeScript');
  });

  it('without OMC_MEMORY=1 a project note from app/src stays at the project marker above it, as before', async () => {
    delete process.env.OMC_MEMORY;
    const app = join(base, 'app');
    const session = join(app, 'src');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{}\n');
    enterSession(session);

    const written = await projectMemoryWriteTool.handler({ memory: { techStack: { languages: ['TypeScript'] } }, workingDirectory: session });
    expect(written.content[0].text).toContain(`Path: ${getWorktreeProjectMemoryPath(app)}`);
    expect(existsSync(getWorktreeProjectMemoryPath(app))).toBe(true);
  });

  it('the inbox accept and a project note from app/src write one memory file under OMC_MEMORY=1', async () => {
    const app = join(base, 'app');
    const session = join(app, 'src');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{}\n');
    enterSession(session);
    const location = resolveSessionMemoryRoot(session);
    if (!location.ok) throw new Error(location.reason);
    const root = location.root;

    const written = await projectMemoryWriteTool.handler({ memory: { techStack: { languages: ['TypeScript'] } }, workingDirectory: session });
    expect(written.content[0].text).toContain(`Path: ${getWorktreeProjectMemoryPath(session)}`);

    // The candidate sits in the inbox of the directory the session runs in, which the inbox command reads.
    appendInboxRows(root, [CANDIDATE]);
    const { lines, logger } = captureLogger();
    expect((await memoryInboxListCommand({ json: true, workingDirectory: session }, logger)).map(row => row.id)).toEqual([CANDIDATE.id]);
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: session }, logger)).toBe(0);
    // With OMC_MEMORY=1 an accept is the user's consent: the note is approved in the place it was stored.
    expect(lines.join('\n')).toContain(`Accepted ${CANDIDATE.id} as note in ${getWorktreeProjectMemoryPath(session)}. Approved: yes.`);

    expect(readInbox(root)).toEqual([]);
    expect(existsSync(getWorktreeProjectMemoryPath(app))).toBe(false);
    const read = await projectMemoryReadTool.handler({ section: 'notes', workingDirectory: session });
    expect(read.content[0].text).toContain(CANDIDATE.text);
  });

  it('without OMC_MEMORY=1 the inbox of app/src reads and writes the project marker above it, as before', async () => {
    delete process.env.OMC_MEMORY;
    const app = join(base, 'app');
    const session = join(app, 'src');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{}\n');
    enterSession(session);

    await projectMemoryWriteTool.handler({ memory: { techStack: { languages: ['TypeScript'] } }, workingDirectory: session });
    appendInboxRows(app, [CANDIDATE]);
    const { logger } = captureLogger();
    expect((await memoryInboxListCommand({ json: true, workingDirectory: session }, logger)).map(row => row.id)).toEqual([CANDIDATE.id]);
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: session }, logger)).toBe(0);

    expect((await loadProjectMemory(app))!.customNotes.map(note => note.content)).toEqual([CANDIDATE.text]);
    expect(existsSync(getWorktreeProjectMemoryPath(session))).toBe(false);
  });

  it('refuses a home directory under OMC_MEMORY=1 with the reason and exit code 1 in the inbox and directive commands', async () => {
    execFileSync('git', ['init', '-q', home]);
    const { lines, logger } = captureLogger();
    const previousExitCode = process.exitCode;
    try {
      process.exitCode = undefined;
      expect(await memoryInboxListCommand({ json: true, workingDirectory: home }, logger)).toEqual([]);
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      expect(await memoryDirectivesListCommand({ json: true, workingDirectory: home }, logger)).toEqual([]);
      expect(process.exitCode).toBe(1);

      expect(await memoryInboxRejectCommand(CANDIDATE.id, { workingDirectory: home }, logger)).toBe(1);
      expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: home }, logger)).toBe(1);
      expect(await memoryDirectivesRemoveCommand('dir-00000000', { workingDirectory: home }, logger)).toBe(1);

      expect(lines).toHaveLength(5);
      expect(lines.every(line => line.startsWith('Memory location refused: '))).toBe(true);
      expect(existsSync(join(home, '.omc'))).toBe(false);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('openConflicts without a root reads the notes of app/src under OMC_MEMORY=1', async () => {
    const app = join(base, 'app');
    const session = join(app, 'src');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{}\n');
    enterSession(session);

    await projectMemoryWriteTool.handler({ memory: { techStack: { languages: ['TypeScript'] } }, workingDirectory: session });
    const memory = (await loadProjectMemory(session))!;
    memory.customNotes = [
      { timestamp: 1000, source: 'manual', category: 'deploy', content: 'Deploy only on Thursdays.', conflicted: true, conflict_with: ['note:2000'] },
      { timestamp: 2000, source: 'manual', category: 'deploy', content: 'Deploy on any day.', conflicted: true, conflict_with: ['note:1000'] },
    ];
    await saveProjectMemory(session, memory);

    expect(openConflicts(session)).toEqual([{ a: 'note:1000', b: 'note:2000' }]);
    // A home directory is refused, so the default root throws with the reason rather than reading another directory.
    expect(() => openConflicts(home)).toThrow('Memory location refused: ');
  });

  /** Accepts a candidate into the notes of the memory root, the way `omc memory inbox accept --as note` does. */
  async function acceptNote(session: string, root: string, text: string): Promise<void> {
    const row = { ...CANDIDATE, text };
    appendInboxRows(root, [row]);
    const { logger } = captureLogger();
    expect(await memoryInboxAcceptCommand(row.id, { as: 'note', workingDirectory: session }, logger)).toBe(0);
  }

  it('a note added in a linked worktree is in the session start of that worktree, from the repository memory', async () => {
    const repo = join(base, 'repo');
    const worktree = join(base, 'wt');
    mkdirSync(repo);
    writeFileSync(join(repo, 'package.json'), '{}\n');
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['-c', 'user.name=memory-test', '-c', 'user.email=memory-test@example.invalid', 'commit', '-q', '-m', 'init'], { cwd: repo });
    execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: repo });
    enterSession(worktree);

    const location = resolveSessionMemoryRoot(worktree);
    if (!location.ok) throw new Error(location.reason);
    expect(location.root).toBe(repo);

    const written = await projectMemoryWriteTool.handler({ memory: { techStack: { languages: ['TypeScript'] } }, workingDirectory: worktree });
    expect(written.isError).not.toBe(true);
    await acceptNote(worktree, location.root, 'Worktree deploy note.');

    expect(await registerProjectMemoryContext('session-worktree', worktree)).toBe(true);
    expect(contextCollector.getPending('session-worktree').merged).toContain('Worktree deploy note.');
  });

  it('a note added in app/src without git is in the session start of app/src, from the file the tool wrote', async () => {
    const app = join(base, 'app');
    const session = join(app, 'src');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{}\n');
    enterSession(session);

    const location = resolveSessionMemoryRoot(session);
    if (!location.ok) throw new Error(location.reason);
    await projectMemoryWriteTool.handler({ memory: { techStack: { languages: ['TypeScript'] } }, workingDirectory: session });
    await acceptNote(session, location.root, 'App source deploy note.');

    expect(await registerProjectMemoryContext('session-app-src', session)).toBe(true);
    expect(contextCollector.getPending('session-app-src').merged).toContain('App source deploy note.');
  });

  it('a home directory gets no memory file from the session start and the utility root refuses it', async () => {
    enterSession(home);

    expect(await registerProjectMemoryContext('session-home', home)).toBe(false);
    expect(contextCollector.getPending('session-home').hasContent).toBe(false);
    expect(existsSync(join(home, '.omc'))).toBe(false);
    expect(() => resolveMemoryUtilityRoot(home)).toThrow('Memory location refused: ');
  });

  it('the utility root under OMC_MEMORY=1 is the session root of app/src', () => {
    const app = join(base, 'app');
    const session = join(app, 'src');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(app, 'package.json'), '{}\n');
    enterSession(session);

    const location = resolveSessionMemoryRoot(session);
    if (!location.ok) throw new Error(location.reason);
    expect(resolveMemoryUtilityRoot(session)).toBe(location.root);
  });

  it('tells a project outside git once that its older pages are in the shared wiki, and moves nothing', () => {
    const legacyWiki = join(home, '.omc', 'wiki');
    mkdirSync(legacyWiki, { recursive: true });
    writeFileSync(join(legacyWiki, 'old-page.md'), '---\ntitle: Old Page\n---\n\nOld page body.\n');
    const project = join(base, 'project');
    mkdirSync(project);

    const first = onSessionStart({ cwd: project }).additionalContext ?? '';
    expect(first).toContain(legacyWiki);
    expect(existsSync(join(project, '.omc', 'wiki'))).toBe(false);
    expect(onSessionStart({ cwd: project })).toEqual({});
  });

  it('tells a linked worktree once that its own .omc still holds pages from before OMC_MEMORY, and moves nothing', () => {
    const repo = join(base, 'repo-legacy');
    const worktree = join(base, 'wt-legacy');
    mkdirSync(repo);
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-c', 'user.name=memory-test', '-c', 'user.email=memory-test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
    execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: repo });
    const oldPage = join(worktree, '.omc', 'wiki', 'old-page.md');
    mkdirSync(join(worktree, '.omc', 'wiki'), { recursive: true });
    writeFileSync(oldPage, '---\ntitle: Old Page\n---\n\nOld page body.\n');
    enterSession(worktree);

    const first = onSessionStart({ cwd: worktree }).additionalContext ?? '';
    expect(first).toContain(join(worktree, '.omc'));
    expect(first).toContain(repo);
    expect(existsSync(oldPage)).toBe(true);
    expect(onSessionStart({ cwd: worktree })).toEqual({});
  });

  it('tells a submodule of a linked worktree once that the .omc of that worktree still holds pages from before OMC_MEMORY', () => {
    const lib = join(base, 'lib-src');
    const repo = join(base, 'repo-sub-legacy');
    const worktree = join(base, 'wt-sub-legacy');
    const git = (cwd: string, args: string[]): void => {
      execFileSync('git', ['-c', 'user.name=memory-test', '-c', 'user.email=memory-test@example.invalid', '-c', 'protocol.file.allow=always', ...args], { cwd });
    };
    mkdirSync(lib);
    git(lib, ['init', '-q']);
    git(lib, ['commit', '-q', '--allow-empty', '-m', 'lib']);
    mkdirSync(repo);
    git(repo, ['init', '-q']);
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'init']);
    git(repo, ['submodule', 'add', '-q', lib, 'sub']);
    git(repo, ['commit', '-q', '-m', 'add sub']);
    git(repo, ['worktree', 'add', '-q', '--detach', worktree]);
    git(worktree, ['submodule', 'update', '-q', '--init']);
    const oldPage = join(worktree, '.omc', 'wiki', 'old-page.md');
    mkdirSync(dirname(oldPage), { recursive: true });
    writeFileSync(oldPage, '---\ntitle: Old Page\n---\n\nOld page body.\n');
    const session = join(worktree, 'sub');
    enterSession(session);

    const first = onSessionStart({ cwd: session }).additionalContext ?? '';
    expect(first).toContain(join(worktree, '.omc'));
    expect(first).toContain(join(repo, 'sub'));
    expect(existsSync(oldPage)).toBe(true);
    expect(onSessionStart({ cwd: session })).toEqual({});
  });

  it('a partial project_memory_write with a language written as a plain name still gives the session its memory', async () => {
    const app = join(base, 'app-partial');
    mkdirSync(app);
    writeFileSync(join(app, 'package.json'), '{}\n');
    enterSession(app);

    await projectMemoryWriteTool.handler({ memory: { techStack: { languages: ['TypeScript'] } }, workingDirectory: app });

    expect(await registerProjectMemoryContext('session-partial', app)).toBe(true);
    expect(contextCollector.getPending('session-partial').merged).toContain('TypeScript');
  });

  it('loads the project memory a folder outside git kept before OMC_MEMORY, and a save moves it to the folder', async () => {
    const folder = join(base, 'loose');
    mkdirSync(folder);
    const legacy = folderProjectMemoryPath(folder);
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, JSON.stringify({
      version: '1.0.0',
      lastScanned: Date.now(),
      projectRoot: folder,
      techStack: { languages: [{ name: 'Go', version: null, confidence: 'high', markers: ['go.mod'] }], frameworks: [], packageManager: null, runtime: null },
      build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
      conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
      structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
      customNotes: [],
      directoryMap: {},
      hotPaths: [],
      userDirectives: [],
    }));
    expect(legacyProjectMemoryPath(folder)).toBe(legacy);
    expect(readableMemoryPath(folder)).toBe(legacy);

    const loaded = await loadProjectMemory(folder);
    expect(loaded?.techStack.languages.map(language => language.name)).toEqual(['Go']);
    await saveProjectMemory(folder, loaded!);

    expect(existsSync(getWorktreeProjectMemoryPath(folder))).toBe(true);
    expect(existsSync(legacy)).toBe(true);
    expect(readableMemoryPath(folder)).toBe(getWorktreeProjectMemoryPath(folder));
  });

  it('scans the folder of a session under a home repository, never the home directory that holds the marker', async () => {
    execFileSync('git', ['init', '-q', home]);
    writeFileSync(join(home, 'tsconfig.json'), '{}\n');
    const session = join(home, 'scratch');
    mkdirSync(session);
    enterSession(session);

    await registerProjectMemoryContext('session-scratch-scan', session);

    expect((await loadProjectMemory(session))!.techStack.languages).toEqual([]);
  });
});

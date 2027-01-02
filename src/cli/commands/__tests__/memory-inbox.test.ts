import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { getMemoryPath, loadProjectMemory, readableMemoryPath, saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import { SCHEMA_VERSION } from '../../../hooks/project-memory/constants.js';
import type { ProjectMemory } from '../../../hooks/project-memory/types.js';
import { inboxPathOf, readInbox, type InboxRow } from '../../../hooks/memory-capture/inbox.js';
import { getWikiDir, readPage, resolvePageFilename } from '../../../hooks/wiki/storage.js';
import { ingestKnowledge } from '../../../hooks/wiki/ingest.js';
import { sha256Hex } from '../../../hooks/wiki/history.js';
import { approvableOf } from '../../../features/memory/approvable.js';
import { approveEntry, approvalStorePath, isApproved } from '../../../features/memory/approvals.js';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { memoryInboxAcceptCommand, memoryInboxListCommand, memoryInboxRejectCommand } from '../memory-inbox.js';

// A failed write of the project memory file on demand. saveProjectMemory only logs such a failure, so only a write that
// throws tells an accept that its candidate must stay in the inbox.
const failure = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock('../../../lib/atomic-write.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteJson: (...args: Parameters<typeof actual.atomicWriteJson>) => {
      if (args[0] === failure.path) throw new Error('disk full (test)');
      return actual.atomicWriteJson(...args);
    },
  };
});

function createMemory(projectRoot: string): ProjectMemory {
  return {
    version: SCHEMA_VERSION,
    lastScanned: Date.now(),
    projectRoot,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
  };
}

function captureLogger() {
  const logs: string[] = [];
  return {
    logs,
    logger: {
      log: (message?: unknown) => { logs.push(String(message)); },
      error: (message?: unknown) => { logs.push(String(message)); },
    },
  };
}

const CANDIDATE: InboxRow = {
  id: 'cand-0123456789ab',
  time: '2026-12-18T10:00:00.000Z',
  session: 'sess-1',
  text: 'Zapamiętaj: deploy tylko w czwartek',
  trigger: 'Zapamiętaj',
  status: 'candidate',
};

describe('omc memory inbox', () => {
  let tempDir: string;
  let project: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    delete process.env.OMC_STATE_DIR;
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'memory-inbox-')));
    project = join(tempDir, 'project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'project' }));
    previousHome = process.env.HOME;
    process.env.HOME = join(tempDir, 'home');
    mkdirSync(process.env.HOME, { recursive: true });
    clearWorktreeCache();

    await saveProjectMemory(project, createMemory(project));
    mkdirSync(dirname(inboxPathOf(project)), { recursive: true });
    writeFileSync(inboxPathOf(project), `${JSON.stringify(CANDIDATE)}\n`);
  });

  afterEach(() => {
    delete process.env.OMC_STATE_DIR;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('list --json prints the pending candidates', async () => {
    const { logs, logger } = captureLogger();
    await memoryInboxListCommand({ json: true, workingDirectory: project }, logger);

    expect(JSON.parse(logs[0])).toEqual([CANDIDATE]);
  });

  it('accept as a note adds the note to project memory and removes the row', async () => {
    const { logs, logger } = captureLogger();
    const exitCode = await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: project }, logger);

    expect(exitCode).toBe(0);
    const memory = await loadProjectMemory(project);
    expect(memory?.customNotes.map(note => note.content)).toEqual([CANDIDATE.text]);
    expect(readInbox(project)).toEqual([]);
    expect(logs.join('\n')).toContain(CANDIDATE.id);
  });

  it('accept as a note drops the oldest learned note, never a manual one, to stay within the limit', async () => {
    const manual = Array.from({ length: 19 }, (_, n) => ({ timestamp: 1000 + n, source: 'manual' as const, category: 'deploy', content: `manual ${n}` }));
    const learned = { timestamp: 500, source: 'learned' as const, category: 'runtime', content: 'Node.js v20.10.0' };
    await saveProjectMemory(project, { ...createMemory(project), customNotes: [...manual, learned] });

    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: project }, captureLogger().logger)).toBe(0);

    const contents = (await loadProjectMemory(project))?.customNotes.map(note => note.content);
    expect(contents).toEqual([...manual.map(note => note.content), CANDIDATE.text]);
    expect(readInbox(project)).toEqual([]);
  });

  it('refuses to accept a note when the list holds 20 manual notes, and keeps every note and the candidate', async () => {
    const manual = Array.from({ length: 20 }, (_, n) => ({ timestamp: 1000 + n, source: 'manual' as const, category: 'deploy', content: `manual ${n}` }));
    await saveProjectMemory(project, { ...createMemory(project), customNotes: manual });

    const { logs, logger } = captureLogger();
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: project }, logger)).toBe(1);

    expect((await loadProjectMemory(project))?.customNotes).toEqual(manual);
    expect(readInbox(project)).toEqual([CANDIDATE]);
    expect(logs.join('\n')).toContain(`Error accepting ${CANDIDATE.id}`);
    expect(logs.join('\n')).toContain(`remove 1 manual note from customNotes in ${readableMemoryPath(project)} and try again`);
  });

  /** Saves project memory with `count` manual notes and the candidate in the inbox, at the locations the environment now gives. */
  async function seedManualNotes(count: number): Promise<void> {
    const manual = Array.from({ length: count }, (_, n) => ({ timestamp: 1000 + n, source: 'manual' as const, category: 'deploy', content: `manual ${n}` }));
    await saveProjectMemory(project, { ...createMemory(project), customNotes: manual });
    mkdirSync(dirname(inboxPathOf(project)), { recursive: true });
    writeFileSync(inboxPathOf(project), `${JSON.stringify(CANDIDATE)}\n`);
  }

  it('names the memory file under OMC_STATE_DIR when the accept is refused', async () => {
    process.env.OMC_STATE_DIR = join(tempDir, 'state');
    clearWorktreeCache();
    await seedManualNotes(20);

    const { logs, logger } = captureLogger();
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: project }, logger)).toBe(1);
    expect(logs.join('\n')).toContain(`remove 1 manual note from customNotes in ${readableMemoryPath(project)} and try again`);
    expect(readInbox(project)).toEqual([CANDIDATE]);
  });

  it('names the memory file of the repository root when the accept runs from a subdirectory', async () => {
    execFileSync('git', ['init', '-q', project]);
    clearWorktreeCache();
    const subdirectory = join(project, 'src');
    mkdirSync(subdirectory);
    await seedManualNotes(20);

    const { logs, logger } = captureLogger();
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: subdirectory }, logger)).toBe(1);
    expect(logs.join('\n')).toContain(`remove 1 manual note from customNotes in ${readableMemoryPath(project)} and try again`);
    expect(readInbox(project)).toEqual([CANDIDATE]);
  });

  it('names every manual note to remove when the list already holds more than the limit', async () => {
    await seedManualNotes(21);

    const { logs, logger } = captureLogger();
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: project }, logger)).toBe(1);
    expect(logs.join('\n')).toContain(`remove 2 manual notes from customNotes in ${readableMemoryPath(project)} and try again`);
  });

  it('accept as a directive adds the directive to project memory', async () => {
    const exitCode = await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'directive', workingDirectory: project }, captureLogger().logger);

    expect(exitCode).toBe(0);
    const memory = await loadProjectMemory(project);
    expect(memory?.userDirectives.map(directive => directive.directive)).toEqual([CANDIDATE.text]);
    expect(readInbox(project)).toEqual([]);
  });

  it('accept as a wiki page writes the page and removes the row', async () => {
    const exitCode = await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'wiki', workingDirectory: project }, captureLogger().logger);

    expect(exitCode).toBe(0);
    const page = readPage(project, resolvePageFilename(project, CANDIDATE.text));
    expect(page?.content).toContain(CANDIDATE.text);
    expect(page?.frontmatter.tags).toContain('memory-inbox');
    expect(readInbox(project)).toEqual([]);
  });

  it('accept as a note with the write guard on adds the note and removes the row', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    try {
      expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: project }, captureLogger().logger)).toBe(0);
    } finally {
      delete process.env.OMC_MEMORY_GUARD;
    }
    const memory = await loadProjectMemory(project);
    expect(memory?.customNotes.map(note => note.content)).toEqual([CANDIDATE.text]);
    expect(readInbox(project)).toEqual([]);
  });

  it('accept as a directive with the write guard on adds the directive and removes the row', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    try {
      expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'directive', workingDirectory: project }, captureLogger().logger)).toBe(0);
    } finally {
      delete process.env.OMC_MEMORY_GUARD;
    }
    const memory = await loadProjectMemory(project);
    expect(memory?.userDirectives.map(directive => directive.directive)).toEqual([CANDIDATE.text]);
    expect(readInbox(project)).toEqual([]);
  });

  it('reject removes the row and leaves project memory alone', async () => {
    const exitCode = await memoryInboxRejectCommand(CANDIDATE.id, { workingDirectory: project }, captureLogger().logger);

    expect(exitCode).toBe(0);
    expect(readInbox(project)).toEqual([]);
    expect((await loadProjectMemory(project))?.customNotes).toEqual([]);
  });

  it('reports an unknown id and an unknown kind without changing the inbox', async () => {
    const { logs, logger } = captureLogger();

    expect(await memoryInboxRejectCommand('cand-ffffffffffff', { workingDirectory: project }, logger)).toBe(1);
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'essay' as 'note', workingDirectory: project }, logger)).toBe(1);

    expect(logs.join('\n')).toContain('No inbox candidate cand-ffffffffffff');
    expect(readInbox(project)).toEqual([CANDIDATE]);
  });
  it('keeps the candidate in the inbox when the directive list is full', async () => {
    const full = Array.from({ length: 20 }, (_, n) => ({
      timestamp: Date.now() - n,
      directive: `high rule ${n}`,
      context: 'test',
      source: 'explicit' as const,
      priority: 'high' as const,
    }));
    await saveProjectMemory(project, { ...createMemory(project), userDirectives: full });

    const { logs, logger } = captureLogger();
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'directive', workingDirectory: project }, logger)).toBe(1);
    expect(readInbox(project)).toEqual([CANDIDATE]);
    expect(logs.join('\n')).toContain(CANDIDATE.id);
  });

  it('keeps the candidate in the inbox when the project memory write fails', async () => {
    failure.path = getMemoryPath(project);
    try {
      const { logs, logger } = captureLogger();
      expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: project }, logger)).toBe(1);
      expect(readInbox(project)).toEqual([CANDIDATE]);
      expect(logs.join('\n')).toContain(`Error accepting ${CANDIDATE.id}`);
    } finally {
      failure.path = undefined;
    }
    expect((await loadProjectMemory(project))?.customNotes).toEqual([]);
  });

  it('does not flag the wiki page it writes when the write guard judges the accept', async () => {
    // The stored page has the candidate's title and a body that differs by one word ("nie"). The write is judged against
    // the other items only, so its own page is not a conflict.
    ingestKnowledge(project, {
      title: CANDIDATE.text,
      content: 'deploy tylko w czwartek nie',
      tags: ['memory-inbox'],
      category: 'reference',
      sources: [CANDIDATE.session],
    });
    process.env.OMC_MEMORY_GUARD = '1';
    process.env.OMC_MEMORY_CONFLICT_POLICY = 'manual_review';
    try {
      expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'wiki', workingDirectory: project }, captureLogger().logger)).toBe(0);
    } finally {
      delete process.env.OMC_MEMORY_GUARD;
      delete process.env.OMC_MEMORY_CONFLICT_POLICY;
    }
    expect(readPage(project, resolvePageFilename(project, CANDIDATE.text))?.frontmatter.conflicted).toBeFalsy();
    expect(readInbox(project)).toEqual([]);
  });

  it('accept without --as stores a note when OMC_MEMORY is off, and approves nothing', async () => {
    const { logs, logger } = captureLogger();
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { workingDirectory: project }, logger)).toBe(0);

    expect((await loadProjectMemory(project))?.customNotes.map(note => note.content)).toEqual([CANDIDATE.text]);
    expect(logs.join('\n')).toContain(`Accepted ${CANDIDATE.id} as note.`);
  });

  it('logs the unreadable tags that an accept replaces on an existing wiki page', async () => {
    ingestKnowledge(project, { title: CANDIDATE.text, content: 'Earlier text.', tags: ['memory-inbox'], category: 'reference', sources: [CANDIDATE.session] });
    const file = join(getWikiDir(project), resolvePageFilename(project, CANDIDATE.text));
    writeFileSync(file, readFileSync(file, 'utf-8').replace(/^tags: .*$/m, 'tags:\n  key: value'));
    const { logs, logger } = captureLogger();

    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'wiki', workingDirectory: project }, logger)).toBe(0);
    expect(logs.join('\n')).toMatch(/Warning: \S+: unreadable tags replaced by this ingest/);
    expect(logs.join('\n')).toContain(JSON.stringify(['tags:', '  key: value']));
  });
});

describe('omc memory inbox with OMC_MEMORY=1', () => {
  const ENV_KEYS = ['CLAUDE_CODE_SESSION_ID', 'HOME', 'OMC_HOME', 'OMC_JEV_LOG_DIR', 'OMC_MEMORY', 'OMC_STATE_DIR', 'USERPROFILE'] as const;
  const saved: Record<string, string | undefined> = {};
  let tempDir = '';
  let project = '';

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-inbox-memory-')));
    process.env.HOME = join(tempDir, 'home');
    process.env.USERPROFILE = process.env.HOME;
    mkdirSync(process.env.HOME, { recursive: true });
    process.env.OMC_HOME = join(tempDir, 'omc-home');
    process.env.OMC_JEV_LOG_DIR = join(tempDir, 'jev');
    process.env.OMC_MEMORY = '1';
    project = join(tempDir, 'project');
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
    clearWorktreeCache();

    // The memory switch moves the memory and the inbox, so both are written again under it.
    await saveProjectMemory(project, createMemory(project));
    mkdirSync(dirname(inboxPathOf(project)), { recursive: true });
    writeFileSync(inboxPathOf(project), `${JSON.stringify(CANDIDATE)}\n`);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('accept without --as makes an approved wiki page, and names its place and consent', async () => {
    const { logs, logger } = captureLogger();
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { workingDirectory: project }, logger)).toBe(0);

    const filename = resolvePageFilename(project, CANDIDATE.text);
    const file = join(getWikiDir(project), filename);
    expect(isApproved(project, filename, sha256Hex(readFileSync(file)))).toBe(true);
    expect(logs.join('\n')).toContain(`Accepted ${CANDIDATE.id} as wiki in ${file}. Approved: yes.`);
    expect(readInbox(project)).toEqual([]);
  });

  it('accept into an existing wiki page approves it when the text it had was approved', async () => {
    ingestKnowledge(project, { title: CANDIDATE.text, content: 'Earlier text.', tags: ['memory-inbox'], category: 'reference', sources: [CANDIDATE.session] });
    const filename = resolvePageFilename(project, CANDIDATE.text);
    const file = join(getWikiDir(project), filename);
    approveEntry(project, filename, sha256Hex(readFileSync(file)));
    const { logs, logger } = captureLogger();

    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'wiki', workingDirectory: project }, logger)).toBe(0);

    expect(readFileSync(file, 'utf-8')).toContain(CANDIDATE.text);
    expect(isApproved(project, filename, sha256Hex(readFileSync(file)))).toBe(true);
    expect(logs.join('\n')).toContain(`Accepted ${CANDIDATE.id} as wiki in ${file}. Approved: yes.`);
    expect(readInbox(project)).toEqual([]);
  });

  it('accept into an existing wiki page is not approved when the text it had was not approved', async () => {
    ingestKnowledge(project, { title: CANDIDATE.text, content: 'Earlier text.', tags: ['memory-inbox'], category: 'reference', sources: [CANDIDATE.session] });
    const filename = resolvePageFilename(project, CANDIDATE.text);
    const file = join(getWikiDir(project), filename);
    const { logs, logger } = captureLogger();

    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'wiki', workingDirectory: project }, logger)).toBe(0);

    expect(readFileSync(file, 'utf-8')).toContain(CANDIDATE.text);
    expect(isApproved(project, filename, sha256Hex(readFileSync(file)))).toBe(false);
    expect(logs.join('\n')).toContain(`Accepted ${CANDIDATE.id} as wiki in ${file}. Approved: no.`);
    expect(logs.join('\n')).toContain(`omc memory approve ${filename}`);
    expect(readInbox(project)).toEqual([]);
  });

  it('accept as a note approves the note it stores', async () => {
    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: project }, captureLogger().logger)).toBe(0);

    const note = (await loadProjectMemory(project))?.customNotes[0];
    if (note === undefined) throw new Error('the note was not stored');
    const approvable = approvableOf({ kind: 'note', note });
    expect(isApproved(project, approvable.entryId, approvable.sha256)).toBe(true);
  });

  it('keeps the stored note, leaves the candidate out of the inbox, and reports the approval the store could not save', async () => {
    mkdirSync(dirname(approvalStorePath()), { recursive: true });
    writeFileSync(approvalStorePath(), '{ not json');
    const { logs, logger } = captureLogger();

    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: project }, logger)).toBe(0);
    expect((await loadProjectMemory(project))?.customNotes.map(note => note.content)).toEqual([CANDIDATE.text]);
    expect(readInbox(project)).toEqual([]);
    expect(logs.join('\n')).toContain('its approval was not saved');
  });

  it('refuses an accept in an off-record session, and keeps the candidate and the project memory as they were', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = 'inbox-off-record';
    expect(setOffRecord({ sessionId: 'inbox-off-record', offRecord: true }, process.env)).toBe(true);
    const { logs, logger } = captureLogger();

    expect(await memoryInboxAcceptCommand(CANDIDATE.id, { as: 'note', workingDirectory: project }, logger)).toBe(1);
    expect(logs.join('\n')).toContain('off-record');
    expect(readInbox(project)).toEqual([CANDIDATE]);
    expect((await loadProjectMemory(project))?.customNotes).toEqual([]);
  });
});

describe('omc memory inbox accept through the command', () => {
  const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_SESSION_ID', 'HOME', 'OMC_CLI_SKIP_PARSE', 'OMC_HOME', 'OMC_MEMORY', 'OMC_STATE_DIR', 'USERPROFILE'] as const;
  const saved: Record<string, string | undefined> = {};
  let originalCwd = '';
  let tempDir = '';
  let project = '';

  beforeEach(() => {
    originalCwd = process.cwd();
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-inbox-command-')));
    process.env.HOME = join(tempDir, 'home');
    process.env.USERPROFILE = process.env.HOME;
    process.env.CLAUDE_CONFIG_DIR = join(tempDir, 'claude');
    process.env.OMC_HOME = join(tempDir, 'omc-home');
    process.env.OMC_CLI_SKIP_PARSE = '1';
    mkdirSync(process.env.HOME, { recursive: true });
    project = join(tempDir, 'project');
    mkdirSync(project, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
    process.chdir(project);
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    clearWorktreeCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Stores the candidate in the inbox of the project, under the memory switch that is set now. */
  async function seed(): Promise<void> {
    await saveProjectMemory(project, createMemory(project));
    mkdirSync(dirname(inboxPathOf(project)), { recursive: true });
    writeFileSync(inboxPathOf(project), `${JSON.stringify(CANDIDATE)}\n`);
  }

  /** Runs `omc memory inbox accept <id>` through the real command program, and returns the lines it printed. */
  async function acceptThroughCommand(): Promise<string[]> {
    const { buildProgram } = await import('../../index.js');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await buildProgram().parseAsync(['node', 'omc', 'memory', 'inbox', 'accept', CANDIDATE.id], { from: 'node' });
      return log.mock.calls.map(call => String(call[0]));
    } finally {
      log.mockRestore();
    }
  }

  it('without --as makes an approved wiki page when OMC_MEMORY=1', async () => {
    process.env.OMC_MEMORY = '1';
    await seed();

    const printed = await acceptThroughCommand();

    const filename = resolvePageFilename(project, CANDIDATE.text);
    const file = join(getWikiDir(project), filename);
    expect(isApproved(project, filename, sha256Hex(readFileSync(file)))).toBe(true);
    expect(printed.join('\n')).toContain(`Accepted ${CANDIDATE.id} as wiki in ${file}. Approved: yes.`);
    expect(readInbox(project)).toEqual([]);
  });

  it('without --as stores a note when OMC_MEMORY is off', async () => {
    await seed();

    const printed = await acceptThroughCommand();

    expect((await loadProjectMemory(project))?.customNotes.map(note => note.content)).toEqual([CANDIDATE.text]);
    expect(printed.join('\n')).toContain(`Accepted ${CANDIDATE.id} as note.`);
    expect(readInbox(project)).toEqual([]);
  });
});

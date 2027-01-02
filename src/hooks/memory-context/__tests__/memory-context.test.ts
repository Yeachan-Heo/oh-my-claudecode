/**
 * The memory context of a session start: the block limits, the rules, the pages, and the consent, attenuation and secret gates the start
 * shares with the recall. The real stores run: wiki pages, the approvals file, project memory and the secret store, all under a temporary home.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fsp from 'fs/promises';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { secretsDir, setSecret } from '../../../../scripts/lib/secret-store.mjs';
import { approvalStorePath, approveEntry, approveGlobalEntry } from '../../../features/memory/approvals.js';
import { approvableOf } from '../../../features/memory/approvable.js';
import { readEntry } from '../../../features/memory/entries.js';
import { globalWikiOf } from '../../../features/memory/global.js';
import { NOT_REVIEWED_LABEL, notReviewedItemsOf, transitionStorePath } from '../../../features/memory/transition.js';
import { setTunerMode } from '../../../features/tuner/state.js';
import { recordFeedback } from '../../memory-utility/record.js';
import { getMemoryPath, saveProjectMemory } from '../../project-memory/storage.js';
import { sha256Hex } from '../../wiki/history.js';
import { globalWikiDir } from '../../wiki/memory-index.js';
import { serializeClaim, type Claim } from '../../wiki/claims.js';
import { getWikiDir, withWikiLock, writeEnvironmentUnsafe, writePage } from '../../wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../wiki/types.js';
import { commitSessionStartMemory, sessionStartMemory } from '../../memory-recall/bridge.js';
import { loadApprovedCandidates, sha256Of } from '../../memory-recall/candidates.js';
import { postCompactClear, runRecall } from '../../memory-recall/recall.js';
import { readState } from '../../memory-recall/state.js';
import { addWorkingMemoryEntry, readNotepad, setPriorityContext } from '../../notepad/index.js';
import {
  composeMemoryContext,
  composeTaskMemoryContext,
  START_LIMITS,
  subagentRulesText,
  TASK_LIMITS,
  taskDecisionsText,
  taskMemoryText,
  type MemoryBlockKind,
  type MemoryContext,
  type TaskMemoryContext,
} from '../index.js';
import { generateWorkerOverlay, workerMemoryText } from '../../../team/worker-bootstrap.js';
import { charsOf, entryItems, otherSessionsNote, selectBlock, type BlockItem } from '../select.js';

// Counts the project resolutions of a call, the reads of one start, and makes the memory module fail. The real functions run.
const resolutions = vi.hoisted(() => ({ count: 0 }));
const reads = vi.hoisted(() => ({ memory: 0, approvals: 0, pages: 0 }));
const failure = vi.hoisted(() => ({ on: false }));

vi.mock('../../../features/memory/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../features/memory/projects.js')>();
  return {
    ...actual,
    resolveProject: (directory: string) => {
      resolutions.count += 1;
      return actual.resolveProject(directory);
    },
  };
});

vi.mock('../../project-memory/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../project-memory/storage.js')>();
  return {
    ...actual,
    loadProjectMemory: (...args: Parameters<typeof actual.loadProjectMemory>) => {
      reads.memory += 1;
      return actual.loadProjectMemory(...args);
    },
  };
});

vi.mock('../../../features/memory/approvals.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../features/memory/approvals.js')>();
  return {
    ...actual,
    approvedHashesOf: (...args: Parameters<typeof actual.approvedHashesOf>) => {
      reads.approvals += 1;
      return actual.approvedHashesOf(...args);
    },
    approvedHashesUnder: (...args: Parameters<typeof actual.approvedHashesUnder>) => {
      reads.approvals += 1;
      return actual.approvedHashesUnder(...args);
    },
  };
});

vi.mock('../../wiki/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../wiki/storage.js')>();
  return {
    ...actual,
    listPages: (...args: Parameters<typeof actual.listPages>) => {
      // A string root is the project's wiki; the global library is a GlobalWiki object and is not counted.
      if (typeof args[0] === 'string') reads.pages += 1;
      return actual.listPages(...args);
    },
  };
});

// The start reaches the memory module through the bridge, which is the caller that must see its failure.
vi.mock('../index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../index.js')>();
  return {
    ...actual,
    composeMemoryContext: async (input: Parameters<typeof actual.composeMemoryContext>[0]) => {
      if (failure.on) throw new Error('memory module failure');
      return actual.composeMemoryContext(input);
    },
  };
});

const OLD = '2000-01-01T00:00:00.000Z';
const OMIT_LINE = 'memory items omitted; use recall_search';
const SESSION = 'session-memory-context';
const MEMORY_ON = { OMC_MEMORY: '1', OMC_MEMORY_RECALL: 'on' };
const HOUR_MS = 60 * 60 * 1000;
const ENV_KEYS = [
  'HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'OMC_MEMORY', 'OMC_MEMORY_RECALL', 'OMC_MEMORY_UTILITY', 'OMC_HOME', 'OMC_ENABLE_TOOLS',
  'OMC_JEV_LOG_DIR', 'OMC_OFF_RECORD', 'OMC_UNTRUSTED_ENVELOPE', 'EVAL_OMC_UNTRUSTED_ENVELOPE', 'OMC_PRIVATE_TAGS',
  'OMC_CONTEXT_TEXT_SANITIZE',
] as const;

let root: string;
let home: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(async () => {
  // Projects that write OMC state live under the home directory, not under the system temp directory.
  root = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'memctx-root-')));
  home = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'memctx-home-')));
  savedEnv = Object.fromEntries(ENV_KEYS.map(name => [name, process.env[name]]));
  for (const name of ENV_KEYS) delete process.env[name];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
});

afterEach(async () => {
  for (const name of ENV_KEYS) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.rm(home, { recursive: true, force: true });
});

function pageOf(filename: string, title: string, content: string, extra: Partial<WikiPageFrontmatter> = {}): WikiPage {
  return {
    filename,
    content,
    frontmatter: {
      title,
      tags: [],
      created: OLD,
      updated: OLD,
      sources: [],
      links: [],
      category: 'decision',
      confidence: 'high',
      schemaVersion: 1,
      ...extra,
    },
  };
}

/** Approves a page as memory_save and `omc memory approve` do: with the sha256 of the whole file. */
function approve(filename: string): void {
  const entry = readEntry(root, filename);
  if (entry === null) throw new Error(`no entry ${filename}`);
  approveEntry(root, filename, entry.sha256);
}

/**
 * Approves the environment page by the sha256 of its file, the digest a page approval holds. readEntry does not list the reserved
 * environment file, so approve cannot find it.
 */
function approveEnvironment(): void {
  approveEntry(root, 'environment.md', sha256Hex(readFileSync(path.join(getWikiDir(root), 'environment.md'))));
}

/** Writes a page of the library, which belongs to no project. */
function writeLibrary(filename: string, title: string, summary: string): void {
  writePage(globalWikiOf(home), pageOf(filename, title, summary, { recall: true, recall_summary: summary }));
}

/** The sha256 of a library page as the approvals hold it. */
function libraryDigest(filename: string): string {
  const entry = readEntry(globalWikiOf(home), filename);
  if (entry === null) throw new Error(`no library entry ${filename}`);
  return entry.sha256;
}

/** Writes the environment page the way the wiki writes it: its writer takes no lock of its own, so the caller holds the wiki lock. */
function writeEnvironment(page: WikiPage): void {
  withWikiLock(root, () => writeEnvironmentUnsafe(root, page));
}

function projectMemory(overrides: Record<string, unknown>) {
  return {
    version: '1.0.0',
    lastScanned: Date.now(),
    projectRoot: root,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
    ...overrides,
  } as never;
}

function setMemory(on: boolean): void {
  if (on) process.env.OMC_MEMORY = '1';
  else delete process.env.OMC_MEMORY;
}

/** Marks the test session off-record the way the prompt `omc: off-record` does: an empty marker file in the Jev log directory. */
function markOffRecord(sessionId = SESSION): void {
  const jevDir = path.join(home, 'jev');
  mkdirSync(path.join(jevDir, 'off-record'), { recursive: true });
  writeFileSync(path.join(jevDir, 'off-record', sessionId), '');
  process.env.OMC_JEV_LOG_DIR = jevDir;
}

/** The text of all blocks of a start, in order. */
function textOf(start: MemoryContext): string {
  return start.blocks.map(block => block.text).join('\n');
}

/** The text of the block of one kind, or an empty string when the start has none. */
function blockOf(start: MemoryContext, kind: MemoryBlockKind): string {
  return start.blocks.find(block => block.kind === kind)?.text ?? '';
}

/** A session start of the test project, with the given SessionStart source. */
function startOf(source?: string, sessionId = SESSION): Promise<MemoryContext> {
  return composeMemoryContext({ cwd: root, sessionId, source });
}

/** Records the pages of a start as shown, the way the hook does once it has written the blocks out. */
function commitStart(start: MemoryContext, source?: string): void {
  commitSessionStartMemory({ cwd: root, sessionId: SESSION, source, shown: start.shown });
}

function ask(prompt: string, sessionId = SESSION) {
  return runRecall({ root, cwd: root, utilityRoot: root, sessionId, prompt, env: MEMORY_ON, now: Date.now() });
}

describe('selectBlock', () => {
  it('keeps whole items within the limit and ends with the count of the ones left out', () => {
    const items: BlockItem[] = Array.from({ length: 10 }, () => ({ line: 'x'.repeat(20) }));
    const block = selectBlock(items, 120);
    const lines = block.text.split('\n');
    expect(lines[lines.length - 1]).toMatch(/^\d+ memory items omitted; use recall_search$/);
    expect(block.omitted).toBe(10 - (lines.length - 1));
    expect(block.omitted).toBeGreaterThan(0);
    expect(charsOf(block.text)).toBeLessThanOrEqual(120);
    for (const line of lines.slice(0, -1)) expect(line).toBe('x'.repeat(20));
  });

  it('counts CJK characters as characters, not bytes', () => {
    // 400 CJK characters are 1200 bytes: two lines fit in 900 characters, and a third does not.
    const items: BlockItem[] = [{ line: '漢'.repeat(400) }, { line: '漢'.repeat(400) }, { line: '漢'.repeat(400) }];
    const block = selectBlock(items, 900);
    expect(block.omitted).toBe(1);
    expect(block.text.split('\n').slice(0, 2)).toEqual(['漢'.repeat(400), '漢'.repeat(400)]);
    expect(charsOf(block.text)).toBeLessThanOrEqual(900);
  });

  it('keeps a rule by its id line when the whole line does not fit', () => {
    const rule: BlockItem = { line: `- ${'x'.repeat(800)} [directive:1]`, idLine: '- [directive:1]' };
    const block = selectBlock([rule], 700);
    expect(block).toEqual({ text: '- [directive:1]', omitted: 0 });
  });

  it('returns no text when the limit cannot hold even the count line', () => {
    const items: BlockItem[] = [{ line: 'a'.repeat(10) }, { line: 'a'.repeat(10) }, { line: 'a'.repeat(10) }];
    expect(selectBlock(items, 12)).toEqual({ text: '', omitted: 3 });
  });

  it('ends at the first item that fits neither way, so no later item takes its place', () => {
    const items: BlockItem[] = [{ line: 'a'.repeat(10) }, { line: 'b'.repeat(100) }, { line: 'c'.repeat(5) }];
    expect(selectBlock(items, 80)).toEqual({ text: `${'a'.repeat(10)}\n2 ${OMIT_LINE}`, omitted: 2 });
  });
});

describe('selectBlock with a trailer', () => {
  it('keeps the trailer line last and does not count it among the items left out', () => {
    const items: BlockItem[] = Array.from({ length: 10 }, () => ({ line: 'x'.repeat(20) }));
    const block = selectBlock(items, 120, 'waiting: 2 items');
    const lines = block.text.split('\n');
    expect(lines[lines.length - 1]).toBe('waiting: 2 items');
    expect(lines[lines.length - 2]).toMatch(/^\d+ memory items omitted; use recall_search$/);
    expect(block.omitted).toBe(10 - (lines.length - 2));
    expect(charsOf(block.text)).toBeLessThanOrEqual(120);
  });
});

describe('selectBlock with a trailer that does not fit the count', () => {
  it('keeps the trailer when the line that counts the items left out does not fit', () => {
    const trailer = 'x'.repeat(19);
    const block = selectBlock([{ line: 'a'.repeat(30) }, { line: 'b'.repeat(30) }], 40, trailer);
    expect(block).toEqual({ text: trailer, omitted: 2 });
  });
});

describe('composeMemoryContext at the start, with OMC_MEMORY=1', () => {
  beforeEach(() => setMemory(true));

  it('shows an approved page with its id', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    const start = await startOf();
    expect(blockOf(start, 'pages')).toContain('Deploy (wiki:deploy): Deploy only on Thursday');
    expect(start.shown.map(page => page.id)).toEqual(['wiki:deploy']);
  });

  it('leaves out a page without approval', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: 'Deploy only on Thursday' }));
    const start = await startOf();
    expect(textOf(start)).not.toContain('wiki:deploy');
    expect(start.shown).toEqual([]);
  });

  it('leaves out a page whose text changed after its approval, until it is approved again', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full, changed.', { recall_summary: 'Deploy on Friday' }));
    const changed = await startOf();
    expect(textOf(changed)).not.toContain('wiki:deploy');

    approve('deploy.md');
    const again = await startOf();
    expect(textOf(again)).toContain('(wiki:deploy): Deploy on Friday');
  });

  it('approves nothing when the approvals file is damaged, as the recall does', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    await fsp.writeFile(approvalStorePath(), '{not json');
    const start = await startOf();
    expect(textOf(start)).not.toContain('wiki:deploy');
  });

  it('says in the waiting line that the approvals cannot be read, and leaves out the approved rules and pages', async () => {
    const directive = { id: 'd1', timestamp: 1, directive: 'Use tabs', context: '', source: 'explicit' as const, priority: 'high' as const };
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive] }));
    const approvable = approvableOf({ kind: 'directive', directive });
    approveEntry(root, approvable.entryId, approvable.sha256);
    await fsp.writeFile(approvalStorePath(), '{not json');
    const start = await startOf();
    expect(start.waitingLine).toBe('Approvals cannot be read; approved rules and pages are left out. Run "omc memory status".');
    expect(blockOf(start, 'rules')).toBe('');
    expect(textOf(start)).not.toContain('wiki:deploy');
  });

  it('shows the same approved pages as the recall does', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    writePage(root, pageOf('release.md', 'Release', 'Release notes in full.', { recall_summary: 'Release on Monday' }));
    approve('deploy.md');
    const recalled = (await loadApprovedCandidates(root, Date.now(), { OMC_MEMORY: '1' })).map(candidate => candidate.id);
    const start = await startOf();
    expect(recalled).toEqual(['wiki:deploy']);
    const text = textOf(start);
    for (const id of recalled) expect(text).toContain(`(${id})`);
    expect(text).not.toContain('(wiki:release)');
  });

  it('never shows a waiting correction of a rule: the rule shows its own text, and the line counts the corrections', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{
        id: 'd1',
        timestamp: 1,
        directive: 'Use tabs',
        source: 'explicit',
        priority: 'high',
        provisional: { id: 'prv-00000001', text: 'Use spaces', evidence: 'we use spaces now', proposedAt: 2 },
      }],
    }));
    setTunerMode(root, 'on');
    const on = await startOf();
    expect(blockOf(on, 'rules')).toContain(`- critical (${NOT_REVIEWED_LABEL}): Use tabs [directive:1]`);
    expect(blockOf(on, 'rules')).not.toContain('Use spaces');

    setTunerMode(root, 'off');
    const off = await startOf();
    expect(blockOf(off, 'rules')).not.toContain('Use spaces');
    expect(blockOf(off, 'rules')).toContain('1 corrections await review (not shown)');
  });

  it('shows a rule by its id when its text does not fit the rules block', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'x'.repeat(800), source: 'explicit', priority: 'high' }],
    }));
    const start = await startOf();
    expect(blockOf(start, 'rules')).toMatch(/^- \[directive:\d+\]$/m);
    expect(textOf(start)).not.toContain('x'.repeat(50));
  });

  it('shows the critical rule added last, even when older rules fill the block', async () => {
    const older = Array.from({ length: 8 }, (_, index) => ({
      id: `old${index}`,
      timestamp: index + 1,
      directive: `Old rule ${index} ${'o'.repeat(150)}`,
      source: 'explicit',
      priority: 'normal',
    }));
    await saveProjectMemory(root, projectMemory({
      userDirectives: [...older, { id: 'new', timestamp: 100, directive: 'Release freeze applies to main', source: 'explicit', priority: 'high' }],
    }));
    const start = await startOf();
    expect(blockOf(start, 'rules')).toContain(`- critical (${NOT_REVIEWED_LABEL}): Release freeze applies to main [directive:100]`);
    expect(blockOf(start, 'rules')).not.toContain('Old rule 0');
  });

  it('shows at most three directives, the highest ranked ones', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: Array.from({ length: 5 }, (_, index) => ({
        id: `r${index + 1}`,
        timestamp: index + 1,
        directive: `Rule ${index + 1} applies`,
        source: 'explicit',
        priority: 'normal',
      })),
    }));
    const text = blockOf(await startOf(), 'rules');
    expect(text).toContain('[directive:5]');
    expect(text).toContain('[directive:4]');
    expect(text).toContain('[directive:3]');
    expect(text).not.toContain('[directive:2]');
    expect(text).not.toContain('[directive:1]');
  });

  it('shows at most three manual notes, ranked by category as the project summary ranks them', async () => {
    const written = Date.now() - 2 * HOUR_MS;
    await saveProjectMemory(root, projectMemory({
      customNotes: ['other', 'env', 'deploy', 'test'].map(category => ({
        timestamp: written,
        source: 'manual',
        category,
        content: `Note ${category} fact`,
      })),
    }));
    const text = blockOf(await startOf(), 'rules');
    expect(text).toContain(`- note [env] (${NOT_REVIEWED_LABEL}): Note env fact`);
    expect(text).toContain(`- note [deploy] (${NOT_REVIEWED_LABEL}): Note deploy fact`);
    expect(text).toContain(`- note [test] (${NOT_REVIEWED_LABEL}): Note test fact`);
    expect(text).not.toContain('Note other fact');
  });

  it('keeps the line of waiting corrections in the rules block, and does not count it among the items left out', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [
        { id: 'd1', timestamp: 1, directive: 'x'.repeat(800), source: 'explicit', priority: 'normal' },
        { id: 'd2', timestamp: 2, directive: 'x'.repeat(800), source: 'explicit', priority: 'normal' },
        {
          id: 'd3',
          timestamp: 3,
          directive: 'x'.repeat(800),
          source: 'explicit',
          priority: 'normal',
          provisional: { id: 'prv-00000003', text: 'Use spaces', evidence: 'we use spaces now', proposedAt: 4 },
        },
      ],
    }));
    const text = blockOf(await startOf(), 'rules');
    const lines = text.split('\n');
    expect(text).toContain('[directive:3]');
    expect(lines[lines.length - 1]).toBe('- 1 corrections await review (not shown)');
    expect(text).not.toContain('omitted');
  });

  it('leaves out the environment page, even when it is approved', async () => {
    writeEnvironment(pageOf('environment.md', 'Project Environment', 'Node 22 on Linux.', { category: 'environment', recall_summary: 'Node 22 on Linux.' }));
    approveEnvironment();
    const start = await startOf();
    expect(textOf(start)).not.toContain('Node 22 on Linux.');
    expect(start.shown).toEqual([]);
  });

  it('does not count the environment page as waiting, whether or not it is approved', async () => {
    writeEnvironment(pageOf('environment.md', 'Project Environment', 'Node 22 on Linux.', { category: 'environment', recall_summary: 'Node 22 on Linux.' }));
    expect((await startOf()).waiting).toBe(0);
    approveEnvironment();
    expect((await startOf()).waiting).toBe(0);
  });

  it('counts a page without approval and a page changed after its approval as waiting, not an approved page', async () => {
    writePage(root, pageOf('approved.md', 'Approved', 'Approved notes.', { recall_summary: 'Approved on Monday' }));
    approve('approved.md');
    writePage(root, pageOf('changed.md', 'Changed', 'Changed notes.', { recall_summary: 'Changed on Monday' }));
    approve('changed.md');
    writePage(root, pageOf('changed.md', 'Changed', 'Changed notes, edited.', { recall_summary: 'Changed on Tuesday' }));
    writePage(root, pageOf('unapproved.md', 'Unapproved', 'Unapproved notes.', { recall_summary: 'Unapproved on Monday' }));
    const start = await startOf();
    expect(start.waiting).toBe(2);
    expect(start.waitingLine).toContain('omc memory review');
    expect(start.shown.map(page => page.id)).toEqual(['wiki:approved']);
  });

  it('writes the rules block before the pages block', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Deploy only on Thursdays', source: 'explicit', priority: 'high' }],
    }));
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: 'Deploy on Thursday' }));
    approve('deploy.md');
    const start = await startOf();
    expect(start.blocks.map(block => block.kind)).toEqual(['rules', 'pages']);
    const text = textOf(start);
    expect(text.indexOf('Deploy only on Thursdays')).toBeLessThan(text.indexOf('Deploy on Thursday'));
  });

  it('passes the room the rules do not use on to the pages', async () => {
    // Two lines of about 825 characters: together they are more than the pages limit, and fit in it plus the room the empty rules leave.
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'y'.repeat(800) }));
    writePage(root, pageOf('release.md', 'Release', 'Release notes in full.', { recall_summary: 'z'.repeat(800) }));
    approve('deploy.md');
    approve('release.md');
    const start = await startOf();
    expect(start.shown.map(page => page.id)).toEqual(['wiki:deploy', 'wiki:release']);
    expect(charsOf(blockOf(start, 'pages'))).toBeGreaterThan(START_LIMITS.pages);
  });

  it('ends the pages block with the count line, and keeps it within the pages limit plus the room the rules leave', async () => {
    for (let index = 0; index < 12; index += 1) {
      const name = `page-${String(index).padStart(2, '0')}`;
      writePage(root, pageOf(`${name}.md`, `Title ${name}`, 'Body.', { recall_summary: `${name} ${'q'.repeat(200)}` }));
      approve(`${name}.md`);
    }
    const start = await startOf();
    const text = blockOf(start, 'pages');
    const omitted = 12 - start.shown.length;
    expect(start.shown.length).toBeGreaterThan(0);
    expect(omitted).toBeGreaterThan(0);
    const lines = text.split('\n');
    expect(lines[lines.length - 1]).toBe(`${omitted} ${OMIT_LINE}`);
    expect(charsOf(text)).toBeLessThanOrEqual(START_LIMITS.pages + START_LIMITS.rules);
  });

  it('leaves out a page that memory utility attenuated, and shows it again once it is not attenuated', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    recordFeedback(root, { id: 'wiki:deploy', verdict: 'helpful' });
    recordFeedback(root, { id: 'wiki:deploy', verdict: 'outdated' });
    const attenuated = await composeMemoryContext({ cwd: root, sessionId: SESSION, env: { ...process.env, OMC_MEMORY_UTILITY: '1' } });
    expect(textOf(attenuated)).not.toContain('wiki:deploy');
    const kept = await startOf();
    expect(textOf(kept)).toContain('(wiki:deploy)');
  });

  it('masks a stored secret in an approved page', async () => {
    process.env.OMC_HOME = path.join(home, 'omc-home');
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    const dir = secretsDir(process.env);
    await fsp.mkdir(dir, { recursive: true });
    setSecret(dir, { name: 'DEPLOY_ID', value: 'StoredSecret9137' });
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy id StoredSecret9137 on Thursday' }));
    approve('deploy.md');
    const start = await startOf();
    expect(textOf(start)).toContain('[REDACTED]');
    expect(textOf(start)).not.toContain('StoredSecret9137');
  });

  it('shows no page when the secret store cannot be read', async () => {
    process.env.OMC_HOME = path.join(home, 'omc-broken-start');
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    const dir = secretsDir(process.env);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, 'store.json'), '{not json');
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    const start = await startOf();
    expect(textOf(start)).not.toContain('wiki:deploy');
    expect(start.shown).toEqual([]);
  });

  it('is not shown again by the prompts of the session, and a resumed session keeps the window', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy schedule', 'Schedule notes in full.', { recall_summary: 'Deploy ships on Thursday after 14:00' }));
    approve('deploy.md');
    const question = 'What is the deploy schedule on Thursday?';
    expect((await ask(question, `${SESSION}-control`)).context).toContain('- wiki:deploy: Deploy ships on Thursday after 14:00');

    const first = await startOf();
    expect(textOf(first)).toContain('(wiki:deploy)');
    commitStart(first);
    expect((await ask(question)).context ?? '').not.toContain('- wiki:deploy:');

    // The same session, resumed: the window still holds the page, so the start leaves it out.
    const resumed = await startOf();
    expect(textOf(resumed)).not.toContain('(wiki:deploy)');
    const other = await startOf(undefined, `${SESSION}-other`);
    expect(textOf(other)).toContain('(wiki:deploy)');
  });

  it('records nothing as shown until the caller commits the start', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy on Thursday' }));
    approve('deploy.md');
    const start = await startOf();
    expect(textOf(start)).toContain('(wiki:deploy)');
    expect(readState(root, SESSION).injected).toEqual({});
  });

  it('does not record as shown a page that the block limit left out', async () => {
    // Four pages of about 530 characters: the pages limit and the room the empty rules block leaves hold three of them.
    const words = ['alphaword', 'bravoword', 'charlieword', 'deltaword'];
    for (const word of words) {
      writePage(root, pageOf(`${word}.md`, `Page ${word}`, 'Body.', { recall_summary: `${word} rule ${'x'.repeat(480)}` }));
      approve(`${word}.md`);
    }
    const start = await startOf();
    const text = textOf(start);
    const shown = words.filter(word => text.includes(`(wiki:${word})`));
    const left = words.filter(word => !shown.includes(word));
    expect(shown.length).toBeGreaterThan(0);
    expect(left.length).toBeGreaterThan(0);
    commitStart(start);
    for (const word of shown) expect((await ask(`What is the ${word} rule?`)).context ?? '').not.toContain(`- wiki:${word}:`);
    for (const word of left) expect((await ask(`What is the ${word} rule?`)).context).toContain(`- wiki:${word}:`);
  });

  it('shows the pages the dedupe window holds after a compaction, and does not show them to a plain start', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy on Thursday' }));
    approve('deploy.md');
    commitStart(await startOf());
    expect(textOf(await startOf())).not.toContain('(wiki:deploy)');
    expect(textOf(await startOf('compact'))).toContain('(wiki:deploy)');
    expect(textOf(await startOf('clear'))).toContain('(wiki:deploy)');
  });

  it('after a compaction, the first prompt does not repeat the pages the start wrote, once PostCompact has cleared the window', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy schedule', 'Schedule notes in full.', { recall_summary: 'Deploy ships on Thursday after 14:00' }));
    approve('deploy.md');
    const question = 'What is the deploy schedule on Thursday?';
    expect((await ask(question, `${SESSION}-control`)).context).toContain('- wiki:deploy: Deploy ships on Thursday after 14:00');

    const compact = await startOf('compact');
    expect(textOf(compact)).toContain('(wiki:deploy)');
    commitStart(compact, 'compact');
    postCompactClear(root, SESSION);
    expect((await ask(question)).context ?? '').not.toContain('- wiki:deploy:');
  });

  it('after a compaction, the pages come back to a prompt once the window has passed them', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy schedule', 'Schedule notes in full.', { recall_summary: 'Deploy ships on Thursday after 14:00' }));
    approve('deploy.md');
    const question = 'What is the deploy schedule on Thursday?';
    const compact = await startOf('compact');
    commitStart(compact, 'compact');
    postCompactClear(root, SESSION);
    postCompactClear(root, SESSION);
    expect((await ask(question)).context).toContain('- wiki:deploy: Deploy ships on Thursday after 14:00');
  });

  it('after a compaction with OMC_MEMORY_RECALL=off, the start still shows the pages', async () => {
    process.env.OMC_MEMORY_RECALL = 'off';
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy on Thursday' }));
    approve('deploy.md');
    commitStart(await startOf());
    expect(textOf(await startOf())).not.toContain('(wiki:deploy)');
    expect(textOf(await startOf('compact'))).toContain('(wiki:deploy)');
  });

  it('after a compaction, a page the start wrote is offered again once a prompt ran after that start', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy schedule', 'Schedule notes in full.', { recall_summary: 'Deploy ships on Thursday after 14:00' }));
    approve('deploy.md');
    const question = 'What is the deploy schedule on Thursday?';
    commitStart(await startOf('compact'), 'compact');
    expect((await ask(question)).context ?? '').not.toContain('- wiki:deploy:');
    postCompactClear(root, SESSION);
    expect((await ask(question)).context).toContain('- wiki:deploy: Deploy ships on Thursday after 14:00');
  });

  it('marks the records of a start after a compaction, and not the records of a start after a clear', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy on Thursday' }));
    approve('deploy.md');
    const compactSession = `${SESSION}-compact`;
    const clearSession = `${SESSION}-clear`;
    const compact = await startOf('compact', compactSession);
    commitSessionStartMemory({ cwd: root, sessionId: compactSession, source: 'compact', shown: compact.shown });
    const clear = await startOf('clear', clearSession);
    commitSessionStartMemory({ cwd: root, sessionId: clearSession, source: 'clear', shown: clear.shown });
    expect(readState(root, compactSession).injected['wiki:deploy']?.moment).toBe('after-compact');
    expect(readState(root, clearSession).injected['wiki:deploy']).toBeDefined();
    expect(readState(root, clearSession).injected['wiki:deploy']?.moment).toBeUndefined();
  });

  it('shows a conflicted directive or note that is on the not-reviewed list, labelled, and records neither', async () => {
    const written = Date.now() - 2 * HOUR_MS;
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Deploy only on Thursdays', source: 'explicit', priority: 'high', conflicted: true }],
      customNotes: [{ timestamp: written, source: 'manual', category: 'deploy', content: 'Deploy notes fact', conflicted: true }],
    }));
    const start = await startOf();
    expect(blockOf(start, 'rules')).toContain(`- critical (${NOT_REVIEWED_LABEL}): Deploy only on Thursdays [directive:1]`);
    expect(blockOf(start, 'rules')).toContain(`- note [deploy] (${NOT_REVIEWED_LABEL}): Deploy notes fact [note:${written}]`);
    expect(start.shown).toEqual([]);
  });

  it('labels an automatic note in the rules block, and a manual note the start has not reviewed', async () => {
    const written = Date.now() - 2 * HOUR_MS;
    await saveProjectMemory(root, projectMemory({
      customNotes: [
        { timestamp: written, source: 'learned', category: 'runtime', content: 'Deploy runtime pinned to Node 20' },
        { timestamp: written + 1, source: 'manual', category: 'deploy', content: 'Deploy notes fact' },
      ],
    }));
    const rules = blockOf(await startOf(), 'rules');
    expect(rules).toContain(`- note [runtime] automatic: Deploy runtime pinned to Node 20 [note:${written}]`);
    expect(rules).toContain(`- note [deploy] (${NOT_REVIEWED_LABEL}): Deploy notes fact [note:${written + 1}]`);
  });

  it('cuts a long approved page to one line, so it does not keep the pages after it out', async () => {
    writePage(root, pageOf('aaa-long.md', 'Long', 'Long notes in full.', { recall_summary: 'q'.repeat(2000) }));
    writePage(root, pageOf('bbb-short.md', 'Short', 'Short notes in full.', { recall_summary: 'Short on Monday' }));
    approve('aaa-long.md');
    approve('bbb-short.md');
    const start = await startOf();
    expect(start.shown.map(page => page.id)).toEqual(['wiki:aaa-long', 'wiki:bbb-short']);
    const lines = blockOf(start, 'pages').split('\n');
    expect(charsOf(lines[0])).toBeLessThanOrEqual(START_LIMITS.pages - 100);
    expect(lines[0]).toMatch(/^- Long \(wiki:aaa-long\): q+$/);
    expect(lines[1]).toBe('- Short (wiki:bbb-short): Short on Monday');
  });

  it('keeps the pages after a long one when another item waits for approval', async () => {
    writePage(root, pageOf('aaa-long.md', 'Long', 'Long notes in full.', { recall_summary: 'q'.repeat(2000) }));
    writePage(root, pageOf('bbb-short.md', 'Short', 'Short notes in full.', { recall_summary: 'Short on Monday' }));
    writePage(root, pageOf('ccc-waiting.md', 'Waiting', 'Waiting notes.', { recall_summary: 'Waiting on Tuesday' }));
    approve('aaa-long.md');
    approve('bbb-short.md');
    const start = await startOf();
    expect(start.waiting).toBe(1);
    expect(start.shown.map(page => page.id)).toEqual(['wiki:aaa-long', 'wiki:bbb-short']);
    expect(blockOf(start, 'pages').split('\n')[1]).toBe('- Short (wiki:bbb-short): Short on Monday');
  });

  it('shows the project pages when the global library cannot be read', async () => {
    process.env.OMC_HOME = path.join(home, 'omc-home');
    await fsp.mkdir(path.dirname(globalWikiDir()), { recursive: true });
    await fsp.writeFile(globalWikiDir(), 'a file, not a library');
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    const start = await startOf();
    expect(blockOf(start, 'pages')).toContain('(wiki:deploy): Deploy only on Thursday');
  });
});

describe('rules and pages the start records as shown', () => {
  beforeEach(() => setMemory(true));
  const NOTE_AT = Date.now() - 2 * HOUR_MS;
  const note = { timestamp: NOTE_AT, source: 'manual' as const, category: 'deploy', content: 'Deploy notes live in the wiki' };
  const OTHER_TASK = 'Napisz funkcję sortującą tablicę liczb całkowitych';

  /** Approves a note or a directive the way consent does: its identifier and the sha256 of the text shown. */
  function approveRule(item: ReturnType<typeof approvableOf>): void {
    approveEntry(root, item.entryId, item.sha256);
  }

  it('records an approved note, and a same-topic prompt in the window does not repeat it', async () => {
    await saveProjectMemory(root, projectMemory({ customNotes: [note] }));
    approveRule(approvableOf({ kind: 'note', note }));
    const start = await startOf();
    expect(blockOf(start, 'rules')).toContain(`[note:${NOTE_AT}]`);
    expect(start.shown).toEqual([{ id: `note:${NOTE_AT}`, sha256: sha256Of(note.content), preview: note.content }]);
    commitStart(start);
    expect((await ask('Kiedy robimy deploy?', 'other-session')).context).toContain(`note:${NOTE_AT}`);
    expect((await ask('Kiedy robimy deploy?')).context ?? '').not.toContain(`note:${NOTE_AT}`);
  });

  it('keeps the window for a same-topic prompt six turns after the start', async () => {
    await saveProjectMemory(root, projectMemory({ customNotes: [note] }));
    approveRule(approvableOf({ kind: 'note', note }));
    commitStart(await startOf());
    for (let turn = 0; turn < 6; turn += 1) await ask(OTHER_TASK);
    expect((await ask('Kiedy robimy deploy?')).context ?? '').not.toContain(`note:${NOTE_AT}`);
  });

  it('records an automatic note with its label in the preview, and its text as the sum', async () => {
    const learned = { timestamp: NOTE_AT + 20, source: 'learned' as const, category: 'runtime', content: 'Deploy runtime pinned to Node 20' };
    await saveProjectMemory(root, projectMemory({ customNotes: [learned] }));
    const start = await startOf();
    expect(start.shown).toEqual([{
      id: `note:${NOTE_AT + 20}`,
      sha256: sha256Of(learned.content),
      preview: `automatic: ${learned.content}`,
    }]);
    commitStart(start);
    expect(readState(root, SESSION).injected[`note:${NOTE_AT + 20}`]).toMatchObject({
      sha256: sha256Of(learned.content),
      preview: `automatic: ${learned.content}`,
    });
  });

  it('does not record a note without approval, or one whose approved text has changed', async () => {
    await saveProjectMemory(root, projectMemory({ customNotes: [note] }));
    const start = await startOf();
    expect(blockOf(start, 'rules')).toContain(`[note:${NOTE_AT}]`);
    expect(start.shown).toEqual([]);
    approveRule(approvableOf({ kind: 'note', note }));
    await saveProjectMemory(root, projectMemory({ customNotes: [{ ...note, content: 'Deploy notes moved to the repository' }] }));
    expect((await startOf()).shown).toEqual([]);
  });

  it('does not show or record a conflicted note, even when it was approved before', async () => {
    await saveProjectMemory(root, projectMemory({ customNotes: [note] }));
    approveRule(approvableOf({ kind: 'note', note }));
    await saveProjectMemory(root, projectMemory({ customNotes: [{ ...note, conflicted: true }] }));
    const start = await startOf();
    expect(blockOf(start, 'rules')).toBe('');
    expect(start.shown).toEqual([]);
  });

  it('does not record an approved directive that is shown only by its id line', async () => {
    const directive = {
      id: 'dir-long', timestamp: NOTE_AT, directive: `Deploy ${'only on Thursdays '.repeat(40)}`, context: '', source: 'explicit' as const, priority: 'high' as const,
    };
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive] }));
    approveRule(approvableOf({ kind: 'directive', directive }));
    const start = await startOf();
    expect(blockOf(start, 'rules')).toBe(`- [directive:${NOTE_AT}]`);
    expect(start.shown).toEqual([]);
  });
});

describe('rules the start has not reviewed', () => {
  beforeEach(() => setMemory(true));
  const WRITTEN = Date.now() - 2 * HOUR_MS;
  const directive = { id: 'd1', timestamp: WRITTEN, directive: 'Use tabs', context: '', source: 'explicit', priority: 'high' } as const;
  const note = { timestamp: WRITTEN + 1, source: 'manual' as const, category: 'style', content: 'Keep lines short' };

  it('an old user sees the rules it had before the change, labelled, and records none of them', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive], customNotes: [note] }));
    const start = await startOf();
    expect(blockOf(start, 'rules')).toContain(`- critical (${NOT_REVIEWED_LABEL}): Use tabs [directive:${WRITTEN}]`);
    expect(blockOf(start, 'rules')).toContain(`- note [style] (${NOT_REVIEWED_LABEL}): Keep lines short [note:${WRITTEN + 1}]`);
    expect(start.shown).toEqual([]);
  });

  it('a rule whose text changed leaves the list: it is not shown, and it is counted as waiting', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive] }));
    expect(blockOf(await startOf(), 'rules')).toContain(`(${NOT_REVIEWED_LABEL})`);

    await saveProjectMemory(root, projectMemory({ userDirectives: [{ ...directive, directive: 'Use spaces' }] }));
    const start = await startOf();
    expect(blockOf(start, 'rules')).toBe('');
    expect(start.waiting).toBe(1);
    expect(start.waitingLine).toBe('[Memory: 1 item waits for approval; review them with `omc memory review`.]');
    expect(textOf(start)).not.toContain('[Memory:');
  });

  it('a new user sees nothing unapproved: a rule written after the list was taken is hidden and waits', async () => {
    expect((await startOf()).waiting).toBe(0);
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive], customNotes: [note] }));
    const start = await startOf();
    expect(blockOf(start, 'rules')).toBe('');
    expect(start.shown).toEqual([]);
    expect(start.waiting).toBe(2);
  });

  it('an approved rule is shown without the label, and is recorded', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive] }));
    approveEntry(root, approvableOf({ kind: 'directive', directive }).entryId, approvableOf({ kind: 'directive', directive }).sha256);
    const start = await startOf();
    expect(blockOf(start, 'rules')).toContain(`- critical: Use tabs [directive:${WRITTEN}]`);
    expect(start.shown.map(item => item.id)).toEqual([`directive:${WRITTEN}`]);
  });

  it('a conflicted rule written after the list was taken stays hidden, as any other unapproved rule does', async () => {
    expect((await startOf()).waiting).toBe(0);
    await saveProjectMemory(root, projectMemory({ userDirectives: [{ ...directive, conflicted: true }] }));
    const start = await startOf();
    expect(blockOf(start, 'rules')).toBe('');
    expect(start.shown).toEqual([]);
  });

  it('an off-record start shows the same not-reviewed rules as a start, and writes no not-reviewed list', async () => {
    const OFF_SESSION = 'session-off-record-list';
    markOffRecord(OFF_SESSION);
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive], customNotes: [note] }));
    const offStart = await startOf(undefined, OFF_SESSION);
    expect(existsSync(transitionStorePath())).toBe(false);
    expect(blockOf(offStart, 'rules')).toContain(`- critical (${NOT_REVIEWED_LABEL}): Use tabs [directive:${WRITTEN}]`);
    expect(blockOf(offStart, 'rules')).toContain(`- note [style] (${NOT_REVIEWED_LABEL}): Keep lines short [note:${WRITTEN + 1}]`);
    expect(offStart.shown).toEqual([]);
    expect(offStart.waiting).toBe(2);

    const start = await startOf();
    expect(blockOf(start, 'rules')).toBe(blockOf(offStart, 'rules'));
    expect(start.waiting).toBe(2);
  });

  it('an off-record start still shows an approved rule, and records nothing of the list', async () => {
    markOffRecord();
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive], customNotes: [note] }));
    const approvable = approvableOf({ kind: 'directive', directive });
    approveEntry(root, approvable.entryId, approvable.sha256);
    const start = await startOf();
    expect(existsSync(transitionStorePath())).toBe(false);
    expect(blockOf(start, 'rules')).toContain(`- critical: Use tabs [directive:${WRITTEN}]`);
    expect(blockOf(start, 'rules')).not.toContain(`(${NOT_REVIEWED_LABEL}): Use tabs`);
    expect(blockOf(start, 'rules')).toContain(`- note [style] (${NOT_REVIEWED_LABEL}): Keep lines short [note:${WRITTEN + 1}]`);
  });
});

describe('the not-reviewed list', () => {
  it('resolves the project once per take', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Use tabs', source: 'explicit', priority: 'high' }],
    }));
    resolutions.count = 0;
    expect(await notReviewedItemsOf(root, Date.now())).toHaveLength(1);
    expect(resolutions.count).toBe(1);
  });
});

describe('one read of the memory on a start', () => {
  beforeEach(() => setMemory(true));

  it('reads the project memory, the approvals and the project pages once each, on a start and on an off-record start', async () => {
    const OFF_SESSION = 'session-one-read-off';
    markOffRecord(OFF_SESSION);
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Use tabs', source: 'explicit', priority: 'high' }],
    }));
    writePage(root, pageOf('approved.md', 'Approved', 'Approved notes.', { recall_summary: 'Approved on Monday' }));
    approve('approved.md');
    writePage(root, pageOf('waiting.md', 'Waiting', 'Waiting notes.', { recall_summary: 'Waiting on Tuesday' }));

    for (const sessionId of [SESSION, OFF_SESSION]) {
      reads.memory = 0;
      reads.approvals = 0;
      reads.pages = 0;
      const start = await startOf(undefined, sessionId);
      expect({ ...reads }).toEqual({ memory: 1, approvals: 1, pages: 1 });
      expect(start.shown.map(page => page.id)).toEqual(['wiki:approved']);
      expect(start.waiting).toBe(2);
    }
  });
});

describe('sessionStartMemory', () => {
  beforeEach(() => setMemory(true));

  it('answers with an object, also with no rules, and with null when the memory module fails', async () => {
    expect(await sessionStartMemory({ cwd: root, sessionId: SESSION })).toEqual({ blocks: [], shown: [], waiting: 0, waitingLine: null, working: null });
    failure.on = true;
    try {
      expect(await sessionStartMemory({ cwd: root, sessionId: SESSION })).toBeNull();
    } finally {
      failure.on = false;
    }
  });

  it('fails the start, and leaves the recall alone, when the project memory file is there but cannot be read', async () => {
    const memoryFile = getMemoryPath(root);
    mkdirSync(path.dirname(memoryFile), { recursive: true });
    writeFileSync(memoryFile, '{not json');
    await expect(startOf()).rejects.toThrow('the project memory file cannot be read');
    expect(await sessionStartMemory({ cwd: root, sessionId: SESSION })).toBeNull();
    await expect(loadApprovedCandidates(root, Date.now(), { OMC_MEMORY: '1' })).resolves.toEqual([]);
  });
});

describe('composeMemoryContext at the start, without OMC_MEMORY=1', () => {
  beforeEach(() => setMemory(false));

  it('gives no blocks and records nothing, whatever the project holds', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Deploy only on Thursdays', source: 'explicit', priority: 'high' }],
    }));
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: 'Deploy on Thursday' }));
    const start = await startOf();
    expect(start.blocks).toEqual([]);
    expect(start.shown).toEqual([]);
    expect(start.waiting).toBe(0);
    commitStart(start);
    expect(readState(root, SESSION).injected).toEqual({});
  });
});

describe('the start leaves out an expired or conflicted page and an expired or contradicted claim, with OMC_MEMORY=1', () => {
  beforeEach(() => setMemory(true));

  /** Writes a claim of the test project to its claims folder, the way the wiki writes a claim record. */
  function writeClaim(id: string, summary: string, extra: Partial<Claim['frontmatter']> = {}): void {
    const claim: Claim = {
      frontmatter: {
        format: 1,
        revision: 1,
        id,
        lifecycle: 'active',
        subject: 'deploy.md',
        claim_kind: 'fact',
        assertion_origin: 'source',
        evidence: ['e1'],
        recorded_at: '2026-12-01T00:00:00.000Z',
        updated_at: '2026-12-01T00:00:00.000Z',
        recall_summary: summary,
        ...extra,
      },
      text: `${summary}.`,
    };
    const claimsDir = path.join(getWikiDir(root), 'claims');
    mkdirSync(claimsDir, { recursive: true });
    writeFileSync(path.join(claimsDir, `${id}.md`), serializeClaim(claim));
  }

  it('shows a valid approved page, and leaves out an expired and a conflicted one though both are approved', async () => {
    writePage(root, pageOf('valid.md', 'Valid', 'Valid notes in full.', { recall: true, recall_summary: 'Valid summary' }));
    writePage(root, pageOf('expired.md', 'Expired', 'Expired notes in full.', { recall: true, recall_summary: 'Expired summary', valid_until: OLD }));
    writePage(root, pageOf('conflicted.md', 'Conflicted', 'Conflicted notes in full.', { recall: true, recall_summary: 'Conflicted summary', conflicted: true }));
    for (const filename of ['valid.md', 'expired.md', 'conflicted.md']) approve(filename);

    const start = await startOf();
    expect(start.shown.map(page => page.id)).toEqual(['wiki:valid']);
    expect(textOf(start)).toContain('Valid summary');
    expect(textOf(start)).not.toContain('Expired summary');
    expect(textOf(start)).not.toContain('Conflicted summary');
    expect(start.waiting).toBe(0);
  });

  it('counts no expired or contradicted claim as waiting, and counts a valid claim that waits', async () => {
    writeClaim('11111111-1111-4111-8111-111111111111', 'Expired claim', { valid_until: OLD });
    writeClaim('22222222-2222-4222-8222-222222222222', 'Contradicted claim');
    writeClaim('33333333-3333-4333-8333-333333333333', 'Contradicting claim', {
      relation: 'contradicts',
      annotates: '22222222-2222-4222-8222-222222222222',
    });

    const quiet = await startOf();
    expect(quiet.waiting).toBe(0);
    expect(quiet.waitingLine).toBeNull();

    writeClaim('44444444-4444-4444-8444-444444444444', 'Valid claim');
    const start = await startOf();
    expect(start.waiting).toBe(1);
    expect(start.waitingLine).toContain('1 item waits');
  });
});

describe('composeMemoryContext in a directory in no project, the home directory', () => {
  beforeEach(() => setMemory(true));

  /** A session start in the home directory. */
  function homeStart(sessionId = SESSION): Promise<MemoryContext> {
    return composeMemoryContext({ cwd: home, sessionId });
  }

  it('shows an approved library entry with its id, and leaves out one that is not approved', async () => {
    writeLibrary('rule.md', 'Schedule rule', 'Ship on Thursday everywhere.');
    writeLibrary('draft.md', 'Schedule draft', 'Ship on Thursday from a draft.');
    approveGlobalEntry('rule.md', libraryDigest('rule.md'));
    const start = await homeStart();
    expect(blockOf(start, 'pages')).toContain('(global:rule): Ship on Thursday everywhere.');
    expect(textOf(start)).not.toContain('from a draft');
    expect(textOf(start)).not.toContain('global:draft');
    expect(start.shown.map(page => page.id)).toEqual(['global:rule']);
  });

  it('leaves out a library entry that only a project approved, until this computer approves it for the library', async () => {
    writeLibrary('rule.md', 'Schedule rule', 'Ship on Thursday everywhere.');
    approveEntry(root, 'rule.md', libraryDigest('rule.md'));
    expect(textOf(await homeStart(`${SESSION}-project`))).not.toContain('Ship on Thursday everywhere.');
    approveGlobalEntry('rule.md', libraryDigest('rule.md'));
    expect(textOf(await homeStart(`${SESSION}-library`))).toContain('Ship on Thursday everywhere.');
  });

  it('shows no page of a project, even one the project approved', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    const start = await homeStart();
    expect(textOf(start)).not.toContain('wiki:deploy');
    expect(textOf(start)).not.toContain('Deploy only on Thursday');
  });

  it('gives a repository whose .git file names no git directory nothing, though the library entry is approved', async () => {
    writeLibrary('rule.md', 'Schedule rule', 'Ship on Thursday everywhere.');
    approveGlobalEntry('rule.md', libraryDigest('rule.md'));
    const foreign = path.join(home, 'foreign-repo');
    mkdirSync(foreign);
    writeFileSync(path.join(foreign, '.git'), `gitdir: ${path.join(home, 'missing.git')}\n`);

    expect(textOf(await homeStart())).toContain('Ship on Thursday everywhere.');
    const start = await composeMemoryContext({ cwd: foreign, sessionId: SESSION });
    expect(start.blocks).toEqual([]);
    expect(start.shown).toEqual([]);
  });

  it('counts no waiting library entry and shows no working notes', async () => {
    writeLibrary('draft.md', 'Schedule draft', 'Ship on Thursday from a draft.');
    const start = await homeStart();
    expect(start.waiting).toBe(0);
    expect(start.waitingLine).toBeNull();
    expect(start.working).toBeNull();
  });

  it('gives no blocks without OMC_MEMORY=1, though the library entry is approved', async () => {
    writeLibrary('rule.md', 'Schedule rule', 'Ship on Thursday everywhere.');
    approveGlobalEntry('rule.md', libraryDigest('rule.md'));
    setMemory(false);
    expect(await homeStart()).toEqual({ blocks: [], shown: [], waiting: 0, waitingLine: null, working: null });
  });
});

describe('Working Memory entries after a compaction', () => {
  const entry = (timestamp: string, content: string) => ({ timestamp, content });
  const TIME = '2027-01-01 10:00';

  it('shows the newest entries first and counts the ones that do not fit', () => {
    const items = entryItems([
      entry(TIME, 'newest note'),
      entry(TIME, 'older note'),
      entry(TIME, 'oldest note'),
    ]);

    const block = selectBlock(items, 80);
    expect(block.text).toBe(`- ${TIME} newest note\n2 memory items omitted; use recall_search`);
    expect(block.omitted).toBe(2);
  });

  it('turns line breaks inside an entry into one line', () => {
    const [item] = entryItems([entry(TIME, 'first line\nsecond line\n\nthird')]);

    expect(item.line).toBe(`- ${TIME} first line / second line / third`);
    expect(item.line).not.toMatch(/\n/);
  });

  it('says an entry too long to show is too long, and keeps its time', () => {
    const items = entryItems([entry(TIME, 'a long note '.repeat(30))]);
    const line = `- ${TIME} (too long to show; read it with notepad_read)`;

    expect(items[0].idLine).toBe(line);
    expect(selectBlock(items, charsOf(line)).text).toBe(line);
  });

  it('ends the block with the count of entries of other or unknown sessions', () => {
    const items = entryItems([entry(TIME, 'mine')]);
    const trailer = '2 working notes of other or unknown sessions are not shown; read them with notepad_read';

    expect(otherSessionsNote(2)).toBe(trailer);
    expect(selectBlock(items, 500, trailer).text).toBe(`- ${TIME} mine\n${trailer}`);
  });
});

describe('the working notes of a compaction start', () => {
  beforeEach(() => setMemory(true));
  const OTHER = 'session-other-working';

  it('shows this session\'s notes after a compaction, newest first, and no other session\'s', async () => {
    addWorkingMemoryEntry(root, 'OTHER-SESSION-NOTE', OTHER);
    addWorkingMemoryEntry(root, 'older note mine', SESSION);
    addWorkingMemoryEntry(root, 'NEWER-NOTE-MINE', SESSION);
    const text = (await startOf('compact')).working ?? '';
    expect(text.indexOf('NEWER-NOTE-MINE')).toBeGreaterThan(-1);
    expect(text.indexOf('older note mine')).toBeGreaterThan(text.indexOf('NEWER-NOTE-MINE'));
    expect(text).not.toContain('OTHER-SESSION-NOTE');
  });

  it('shows no working notes at an ordinary start, after a clear, or without OMC_MEMORY=1', async () => {
    addWorkingMemoryEntry(root, 'mine at startup', SESSION);
    expect((await startOf(undefined)).working).toBeNull();
    expect((await startOf('startup')).working).toBeNull();
    expect((await startOf('resume')).working).toBeNull();
    expect((await startOf('clear')).working).toBeNull();
    setMemory(false);
    expect((await startOf('compact')).working).toBeNull();
  });

  it('keeps the notes within the working limit and counts the ones left out', async () => {
    for (let i = 0; i < 40; i += 1) addWorkingMemoryEntry(root, `note number ${i} with some padding text`, SESSION);
    const text = (await startOf('compact')).working ?? '';
    expect(charsOf(text)).toBeLessThanOrEqual(START_LIMITS.working);
    expect(text).toContain(OMIT_LINE);
    expect(text.split('\n')[0]).toContain('note number 39');
  });

  it('counts the notes without a session mark and does not show them', async () => {
    addWorkingMemoryEntry(root, 'UNMARKED-NOTE');
    addWorkingMemoryEntry(root, 'mine marked', SESSION);
    const text = (await startOf('compact')).working ?? '';
    expect(text).toContain('mine marked');
    expect(text).not.toContain('UNMARKED-NOTE');
    expect(text).toContain(otherSessionsNote(1));
  });

  it('counts the notes of other sessions together with the notes that have no mark, and shows neither', async () => {
    addWorkingMemoryEntry(root, 'OTHER-COUNTED-NOTE', OTHER);
    addWorkingMemoryEntry(root, 'UNMARKED-COUNTED-NOTE');
    addWorkingMemoryEntry(root, 'mine counted', SESSION);
    const text = (await startOf('compact')).working ?? '';
    expect(text).toContain('mine counted');
    expect(text).toContain('2 working notes of other or unknown sessions are not shown; read them with notepad_read');
    expect(text).not.toContain('OTHER-COUNTED-NOTE');
    expect(text).not.toContain('UNMARKED-COUNTED-NOTE');
  });

  it('leaves out a note that the Priority Context already shows', async () => {
    addWorkingMemoryEntry(root, 'SHOWN-IN-PRIORITY', SESSION);
    setPriorityContext(root, 'SHOWN-IN-PRIORITY');
    addWorkingMemoryEntry(root, 'NOT-SHOWN-ELSEWHERE', SESSION);
    const text = (await startOf('compact')).working ?? '';
    expect(text).toContain('NOT-SHOWN-ELSEWHERE');
    expect(text).not.toContain('SHOWN-IN-PRIORITY');
  });

  it('leaves out a note that repeats a Priority Context of several lines as a whole', async () => {
    setPriorityContext(root, 'FIRST-PRIORITY-LINE\nSECOND-PRIORITY-LINE');
    addWorkingMemoryEntry(root, 'FIRST-PRIORITY-LINE\nSECOND-PRIORITY-LINE', SESSION);
    addWorkingMemoryEntry(root, 'NOT-SHOWN-ELSEWHERE-TWO', SESSION);
    const text = (await startOf('compact')).working ?? '';
    expect(text).toContain('NOT-SHOWN-ELSEWHERE-TWO');
    expect(text).not.toContain('FIRST-PRIORITY-LINE');
  });

  it('shows the same notes off-record and writes nothing', async () => {
    addWorkingMemoryEntry(root, 'OFF-RECORD-NOTE', SESSION);
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Use tabs', context: '', source: 'explicit', priority: 'high' }],
    }));
    markOffRecord();
    const before = readNotepad(root);
    expect((await startOf('compact')).working ?? '').toContain('OFF-RECORD-NOTE');
    expect(readNotepad(root)).toBe(before);
    expect(existsSync(transitionStorePath())).toBe(false);
  });
});

describe('the memory of a task start: a subagent or a worker', () => {
  beforeEach(() => setMemory(true));

  /** The text of one block of a task start, or an empty string when the start has none of that kind. */
  const taskBlockOf = (context: TaskMemoryContext, kind: MemoryBlockKind): string =>
    context.blocks.find(block => block.kind === kind)?.text ?? '';

  /** Writes a page about deploys and approves it, as memory_save does. */
  function approvedDeploy(): void {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
  }

  it('shows the approved decision that shares words with the task, under its title and id', async () => {
    approvedDeploy();
    const context = await composeTaskMemoryContext({ cwd: root, task: 'Plan the deploy for Friday' });
    expect(taskBlockOf(context, 'pages')).toBe('- Deploy (wiki:deploy): Deploy only on Thursday');
  });

  it('shows no decision when the task text is absent or blank, and names recall_search', async () => {
    approvedDeploy();
    for (const task of [undefined, '   ']) {
      const pages = taskBlockOf(await composeTaskMemoryContext({ cwd: root, task }), 'pages');
      expect(pages).toContain('recall_search');
      expect(pages).not.toContain('wiki:deploy');
    }
  });

  it('leaves out a page without approval, even when the task shares its words', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    const context = await composeTaskMemoryContext({ cwd: root, task: 'deploy on Thursday' });
    expect(context.blocks.map(block => block.text).join('\n')).not.toContain('wiki:deploy');
  });

  it('shows at most three decisions', async () => {
    for (const name of ['one', 'two', 'three', 'four']) {
      writePage(root, pageOf(`${name}.md`, `Deploy ${name}`, 'notes', { recall_summary: `Deploy step ${name}` }));
      approve(`${name}.md`);
    }
    const lines = taskBlockOf(await composeTaskMemoryContext({ cwd: root, task: 'deploy steps' }), 'pages').split('\n');
    expect(lines).toHaveLength(3);
  });

  it('keeps the rules and the decisions of a task start within 1200 characters', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: Array.from({ length: 5 }, (_, index) => ({
        id: `d${index + 1}`, timestamp: index + 1, directive: 'x'.repeat(800), source: 'explicit', priority: 'high',
      })),
    }));
    for (const name of ['one', 'two', 'three']) {
      writePage(root, pageOf(`${name}.md`, `Deploy ${name}`, 'y'.repeat(2000), { recall_summary: `Deploy notes ${'z'.repeat(1500)} ${name}` }));
      approve(`${name}.md`);
    }
    const context = await composeTaskMemoryContext({ cwd: root, task: 'deploy notes' });
    const total = context.blocks.reduce((sum, block) => sum + charsOf(block.text), 0);
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThanOrEqual(TASK_LIMITS.rules + TASK_LIMITS.pages);
    expect(charsOf(taskBlockOf(context, 'rules'))).toBeLessThanOrEqual(TASK_LIMITS.rules);
  });

  it('is read only: it writes no state, and shows an unreviewed rule without recording it', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Use tabs', source: 'explicit', priority: 'high' }],
    }));
    reads.memory = 0;
    const context = await composeTaskMemoryContext({ cwd: root, task: 'use tabs' });
    expect(reads.memory).toBe(1);
    expect(taskBlockOf(context, 'rules')).toContain(`(${NOT_REVIEWED_LABEL})`);
    expect(existsSync(transitionStorePath())).toBe(false);
  });

  it('reads nothing without OMC_MEMORY=1', async () => {
    setMemory(false);
    reads.memory = 0;
    expect(await taskMemoryText({ cwd: root, task: 'deploy on Thursday' })).toBeNull();
    expect(reads.memory).toBe(0);
  });

  it('gives the rules and the decisions of a task under their own labels', async () => {
    approvedDeploy();
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Use tabs', source: 'explicit', priority: 'high' }],
    }));
    const text = await taskMemoryText({ cwd: root, task: 'deploy on Friday' });
    expect(text).toContain('[MEMORY RULES]\n');
    expect(text).toContain('[MEMORY DECISIONS]\n- Deploy (wiki:deploy): Deploy only on Thursday');
  });

  it('answers two tasks at once, each with its own decision', async () => {
    approvedDeploy();
    writePage(root, pageOf('release.md', 'Release', 'Release notes in full.', { recall_summary: 'Release on Monday' }));
    approve('release.md');
    const [deploy, release] = await Promise.all([
      composeTaskMemoryContext({ cwd: root, task: 'deploy on Thursday' }),
      composeTaskMemoryContext({ cwd: root, task: 'release on Monday' }),
    ]);
    expect(taskBlockOf(deploy, 'pages')).toBe('- Deploy (wiki:deploy): Deploy only on Thursday');
    expect(taskBlockOf(release, 'pages')).toBe('- Release (wiki:release): Release on Monday');
  });

  it('gives the decisions of a prompt as their own labelled text, with no rules', async () => {
    approvedDeploy();
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Use tabs', source: 'explicit', priority: 'high' }],
    }));
    expect(await taskDecisionsText({ cwd: root, task: 'Plan the deploy for Friday' })).toBe(
      '[MEMORY DECISIONS]\n- Deploy (wiki:deploy): Deploy only on Thursday',
    );
  });

  it('gives null for a decision without approval, for a prompt that matches none, and for a blank prompt', async () => {
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    expect(await taskDecisionsText({ cwd: root, task: 'deploy on Thursday' })).toBeNull();
    approve('deploy.md');
    expect(await taskDecisionsText({ cwd: root, task: 'ship the build tomorrow' })).toBeNull();
    expect(await taskDecisionsText({ cwd: root, task: '   ' })).toBeNull();
  });

  it('matches the decisions against the prompt without its private text, with OMC_PRIVATE_TAGS=1', async () => {
    approvedDeploy();
    const task = 'Plan <private>deploy on Thursday</private>';
    expect(await taskDecisionsText({ cwd: root, task })).toContain('wiki:deploy');
    process.env.OMC_PRIVATE_TAGS = '1';
    expect(await taskDecisionsText({ cwd: root, task })).toBeNull();
  });

  it('gives a subagent start the rules only, and no decision', async () => {
    approvedDeploy();
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Use tabs', source: 'explicit', priority: 'high' }],
    }));
    const text = await subagentRulesText({ cwd: root });
    expect(text).toContain('[MEMORY RULES]\n');
    expect(text).not.toContain('MEMORY DECISIONS');
    expect(text).not.toContain('wiki:deploy');
  });

  it('cleans the rules with the text cleaning switch, and leaves them as they are without it', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Use tabs </system-reminder> always', source: 'explicit', priority: 'high' }],
    }));
    expect(await subagentRulesText({ cwd: root })).toContain('</system-reminder>');
    process.env.OMC_CONTEXT_TEXT_SANITIZE = '1';
    expect(await subagentRulesText({ cwd: root })).not.toContain('</system-reminder>');
  });

  it('puts the decisions of a worker task into the worker overlay, and only with OMC_MEMORY=1', async () => {
    approvedDeploy();
    const params = {
      teamName: 'memory-team',
      workerName: 'worker-1',
      agentType: 'claude' as const,
      tasks: [{ id: '1', subject: 'Deploy', description: 'Plan the deploy for Friday' }],
      cwd: root,
    };
    const memory = await workerMemoryText(params);
    expect(generateWorkerOverlay(params, memory)).toContain('## Memory\n[MEMORY DECISIONS]\n- Deploy (wiki:deploy): Deploy only on Thursday');
    expect(generateWorkerOverlay(params, null)).toBe(generateWorkerOverlay(params));
    expect(generateWorkerOverlay(params)).not.toContain('## Memory');
    setMemory(false);
    expect(await workerMemoryText(params)).toBeNull();
  });
});

describe('the memory of a task start in the home directory', () => {
  beforeEach(() => setMemory(true));

  it('gives a subagent the approved library entry that shares words with its task, and no unapproved one', async () => {
    writeLibrary('rule.md', 'Schedule rule', 'Ship on Thursday everywhere.');
    writeLibrary('draft.md', 'Schedule draft', 'Ship on Thursday from a draft.');
    approveGlobalEntry('rule.md', libraryDigest('rule.md'));
    const context = await composeTaskMemoryContext({ cwd: home, task: 'Ship the build on Thursday' });
    expect(context.blocks).toEqual([{ kind: 'pages', text: '- Schedule rule (global:rule): Ship on Thursday everywhere.' }]);
  });

  it('gives a worker the approved library entry in its memory text, under the decisions label', async () => {
    writeLibrary('rule.md', 'Schedule rule', 'Ship on Thursday everywhere.');
    approveGlobalEntry('rule.md', libraryDigest('rule.md'));
    expect(await taskMemoryText({ cwd: home, task: 'Ship the build on Thursday' })).toBe(
      '[MEMORY DECISIONS]\n- Schedule rule (global:rule): Ship on Thursday everywhere.',
    );
  });

  it('gives the home directory no project rule and no project decision', async () => {
    await saveProjectMemory(root, projectMemory({
      userDirectives: [{ id: 'd1', timestamp: 1, directive: 'Use tabs', source: 'explicit', priority: 'high' }],
    }));
    writePage(root, pageOf('deploy.md', 'Deploy', 'Deploy notes in full.', { recall_summary: 'Deploy only on Thursday' }));
    approve('deploy.md');
    expect(await subagentRulesText({ cwd: home })).toBeNull();
    expect(await taskDecisionsText({ cwd: home, task: 'deploy on Thursday' })).toBeNull();
  });

  it('gives a folder in no project the approved library entry, and nothing without OMC_MEMORY=1', async () => {
    writeLibrary('rule.md', 'Schedule rule', 'Ship on Thursday everywhere.');
    approveGlobalEntry('rule.md', libraryDigest('rule.md'));
    const folder = path.join(home, 'loose-folder');
    mkdirSync(folder, { recursive: true });
    expect(await taskMemoryText({ cwd: folder, task: 'Ship the build on Thursday' })).toBe(
      '[MEMORY DECISIONS]\n- Schedule rule (global:rule): Ship on Thursday everywhere.',
    );
    expect((await composeTaskMemoryContext({ cwd: folder, task: 'Ship the build on Thursday' })).blocks).toEqual([
      { kind: 'pages', text: '- Schedule rule (global:rule): Ship on Thursday everywhere.' },
    ]);
    setMemory(false);
    expect(await taskMemoryText({ cwd: home, task: 'Ship the build on Thursday' })).toBeNull();
    expect(await taskMemoryText({ cwd: folder, task: 'Ship the build on Thursday' })).toBeNull();
  });
});

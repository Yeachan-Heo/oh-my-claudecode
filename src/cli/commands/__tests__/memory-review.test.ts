/**
 * `omc memory review`, run against a temporary project: what it lists, which items it approves for each answer, and what it refuses.
 * The write gate is the real one. The approval writer is wrapped so a test can count its calls; it still writes.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { approvableOf } from '../../../features/memory/approvable.js';
import { approveEntries, approveEntry, approveGlobalEntries, approvedHashesOf, isApproved, revokeApproval } from '../../../features/memory/approvals.js';
import { createEntry, readEntry } from '../../../features/memory/entries.js';
import { globalWikiOf } from '../../../features/memory/global.js';
import { NOT_REVIEWED_LABEL, notReviewedItemsOf, transitionStorePath } from '../../../features/memory/transition.js';
import type { CustomNote, UserDirective } from '../../../hooks/project-memory/types.js';
import { saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import { type Claim, writeClaimUnsafe } from '../../../hooks/wiki/claims.js';
import { getWikiDir, withWikiLock } from '../../../hooks/wiki/storage.js';
import { terminalText } from '../../../lib/terminal-text.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import type { ApproveConsent } from '../memory-command-output.js';
import { memoryReviewCommand } from '../memory-review.js';

vi.mock('../../../features/memory/approvals.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../features/memory/approvals.js')>();
  return { ...actual, approveEntries: vi.fn(actual.approveEntries), approveGlobalEntries: vi.fn(actual.approveGlobalEntries) };
});

const SESSION = 'memory-review-cli-session';
const CLAIM_ID = '55555555-5555-4555-8555-555555555555';
const WITHDRAWN_ID = '66666666-6666-4666-8666-666666666666';

const ENV_KEYS = [
  'CLAUDE_CODE_SESSION_ID',
  'HOME',
  'OMC_HOME',
  'OMC_MEMORY',
  'OMC_MEMORY_GUARD',
  'OMC_OFF_RECORD',
  'OMC_STATE_DIR',
  'OMC_WIKI_HISTORY',
  'USERPROFILE',
] as const;

const NOTE: CustomNote = { timestamp: Date.UTC(2027, 0, 15, 12, 0), source: 'manual', category: 'inbox', content: 'Use pnpm here.' };
const OTHER_NOTE: CustomNote = { timestamp: Date.UTC(2027, 0, 15, 12, 1), source: 'manual', category: 'inbox', content: 'Keep port 8080.' };
const LEARNED: CustomNote = { timestamp: Date.UTC(2027, 0, 15, 12, 2), source: 'learned', category: 'runtime', content: 'Node 22 is used.' };
const CONFLICTED: CustomNote = { ...NOTE, timestamp: Date.UTC(2027, 0, 15, 12, 3), content: 'Conflicted note.', conflicted: true };
const DIRECTIVE: UserDirective = { timestamp: Date.UTC(2027, 0, 15, 12, 4), directive: 'Use the release branch', context: '', source: 'explicit', priority: 'high' };
const EXPIRED: UserDirective = { timestamp: Date.UTC(2026, 0, 1), directive: 'Expired rule', context: '', source: 'explicit', priority: 'normal', expiresAt: Date.UTC(2026, 6, 1) };

const saved: Record<string, string | undefined> = {};
let base = '';
let originalCwd = '';
let logs: string[] = [];
let errors: string[] = [];

/** Answers nothing: used where the command must not ask. */
const noQuestion: ApproveConsent = {
  interactive: true,
  ask: async () => {
    throw new Error('the command asked a question it must not ask');
  },
};

/** A session without a terminal: the command lists, and asks nothing. */
const noTerminal: ApproveConsent = {
  interactive: false,
  ask: async () => {
    throw new Error('the command asked outside a terminal');
  },
};

/** A terminal that gives these answers to its questions in turn. A question past the last answer fails the test. */
function answering(...replies: string[]): ApproveConsent {
  const queue = [...replies];
  return {
    interactive: true,
    ask: async () => {
      const reply = queue.shift();
      if (reply === undefined) throw new Error('the command asked more questions than were answered');
      return reply;
    },
  };
}

beforeEach(() => {
  originalCwd = process.cwd();
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-review-cli-')));
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.OMC_HOME = join(base, 'omc');
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.OMC_MEMORY = '1';
  process.env.CLAUDE_CODE_SESSION_ID = SESSION;
  clearWorktreeCache();
  logs = [];
  errors = [];
  vi.mocked(approveEntries).mockClear();
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(originalCwd);
  clearWorktreeCache();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  process.exitCode = undefined;
  rmSync(base, { recursive: true, force: true });
});

function project(name = 'repo'): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * A project that is a git repository. Outside git a folder keeps its project memory in another file with the switch off, so the memory
 * written under OMC_MEMORY=1 is not found without it. The working directory moves into the project, as a command run there would.
 */
function gitProject(): string {
  const dir = project();
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  process.chdir(dir);
  clearWorktreeCache();
  return dir;
}

/** Saves the project memory file with these notes and directives; every other field is empty. */
async function saveMemory(dir: string, overrides: Record<string, unknown>): Promise<void> {
  await saveProjectMemory(dir, {
    version: '1.0.0',
    lastScanned: Date.now(),
    projectRoot: dir,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
    ...overrides,
  } as never);
}

/** Writes a claim with a recall summary, so the recall may offer it once approved. */
function writeClaim(dir: string, id: string, summary: string, lifecycle: 'active' | 'withdrawn' = 'active'): void {
  const claim: Claim = {
    text: `${summary}.`,
    frontmatter: {
      format: 1,
      id,
      revision: 1,
      lifecycle,
      subject: 'deploy.md',
      claim_kind: 'fact',
      assertion_origin: 'source',
      evidence: ['e1'],
      recorded_at: '2027-01-02T00:00:00.000Z',
      updated_at: '2027-01-02T00:00:00.000Z',
      recall_summary: summary,
    },
  };
  withWikiLock(dir, () => writeClaimUnsafe(dir, claim));
}

/** The number the listing gives the item whose header names this identifier. */
function numberOf(entryId: string): number {
  const header = logs.find(line => /^\d+\. /.test(line) && line.includes(entryId));
  if (header === undefined) throw new Error(`no listing line for ${entryId}`);
  return Number(/^(\d+)\./.exec(header)?.[1]);
}

/** The one line a JSON command printed, parsed. */
function lastJson(): Record<string, unknown> {
  expect(logs).toHaveLength(1);
  return JSON.parse(logs[0] ?? '') as Record<string, unknown>;
}

describe('listing', () => {
  it('lists every waiting item with its full text, and leaves out automatic, expired and withdrawn ones; a conflicted one is listed only when it is not reviewed', async () => {
    const dir = project();
    createEntry(dir, { title: 'Deploy notes', body: 'Deploy runs on Thursday.' });
    writeClaim(dir, CLAIM_ID, 'The release train leaves at noon');
    writeClaim(dir, WITHDRAWN_ID, 'Withdrawn statement', 'withdrawn');
    await saveMemory(dir, { customNotes: [NOTE, LEARNED, CONFLICTED], userDirectives: [DIRECTIVE, EXPIRED] });

    expect(await memoryReviewCommand({ project: dir }, noTerminal)).toBe(0);

    const output = logs.join('\n');
    expect(output).toContain('5 waiting');
    expect(output).toContain('Deploy runs on Thursday.');
    expect(output).toContain('The release train leaves at noon');
    expect(output).toContain('Use the release branch');
    expect(output).toContain('Use pnpm here.');
    expect(output).not.toContain('Node 22 is used.');
    expect(output).not.toContain('Withdrawn statement');
    expect(output).not.toContain('Expired rule');
    expect(output).toContain('Conflicted note.');
    expect(output).toContain('[conflicted: can only be rejected]');
  });

  it('does not list an item that an approval already holds at its current text', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE, OTHER_NOTE] });
    const shown = approvableOf({ kind: 'note', note: NOTE });
    approveEntry(dir, shown.entryId, shown.sha256);
    clearOutputs();

    expect(await memoryReviewCommand({ project: dir }, noTerminal)).toBe(0);

    expect(isApproved(dir, shown.entryId, shown.sha256)).toBe(true);
    expect(logs.join('\n')).toContain('Keep port 8080.');
    expect(logs.join('\n')).not.toContain('Use pnpm here.');
  });

  it('prints a text with control sequences as escapes, not as terminal codes', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [{ ...NOTE, content: 'Use \u001b[31mred\u001b[0m and a \u0007 bell.' }] });

    expect(await memoryReviewCommand({ project: dir }, noTerminal)).toBe(0);

    const output = logs.join('\n');
    expect(output).not.toContain('\u001b');
    expect(output).not.toContain('\u0007');
    expect(output).toContain('\\x1b[31mred');
    expect(output).toContain('\\x07');
  });

  it('prints each line of a multi-line text on a line of its own', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [{ ...NOTE, content: 'First line of the note.\nSecond line of the note.' }] });

    expect(await memoryReviewCommand({ project: dir }, noTerminal)).toBe(0);

    expect(logs).toContain('    First line of the note.');
    expect(logs).toContain('    Second line of the note.');
  });

  it('says that the approval of a page without a recall summary covers the whole file, and prints the path of that file', async () => {
    const dir = project();
    const page = createEntry(dir, { title: 'Deploy notes', body: 'Deploy runs on Thursday.' }).id;
    const path = join(getWikiDir(dir), page);

    expect(await memoryReviewCommand({ project: dir }, noTerminal)).toBe(0);

    expect(readFileSync(path, 'utf-8')).toContain('Deploy runs on Thursday.');
    expect(logs).toContain(`Consent covers the whole file, not only the text above. The whole file: ${terminalText(path)}`);
  });

  it('prints the path of a library page without a recall summary, and marks it as a library item', async () => {
    const dir = project();
    const page = createEntry(globalWikiOf(dir), { title: 'Bakery hours', body: 'Open at six.' }).id;
    const path = join(getWikiDir(globalWikiOf(dir)), page);

    expect(await memoryReviewCommand({ project: dir }, noTerminal)).toBe(0);

    expect(readFileSync(path, 'utf-8')).toContain('Open at six.');
    expect(logs.join('\n')).toContain('[library]');
    expect(logs).toContain(`Consent covers the whole file, not only the text above. The whole file: ${terminalText(path)}`);
  });

  it('prints one JSON object with the items and no approval when --json has no --yes', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });

    expect(await memoryReviewCommand({ project: dir, json: true }, noQuestion)).toBe(0);

    expect(lastJson()).toMatchObject({
      ok: true,
      items: [{ id: approvableOf({ kind: 'note', note: NOTE }).entryId, kind: 'note', text: 'Use pnpm here.' }],
      approved: [],
    });
    expect(approvedHashesOf(dir).project.size).toBe(0);
  });
});

describe('choosing', () => {
  it('approves only the item chosen by its number', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE, OTHER_NOTE] });
    const chosen = approvableOf({ kind: 'note', note: NOTE });
    const other = approvableOf({ kind: 'note', note: OTHER_NOTE });
    let asked = 0;
    const ask = vi.fn(async () => {
      asked += 1;
      return asked === 1 ? String(numberOf(chosen.entryId)) : '';
    });

    expect(await memoryReviewCommand({ project: dir }, { interactive: true, ask })).toBe(0);

    expect(ask).toHaveBeenCalledTimes(2);
    expect(isApproved(dir, chosen.entryId, chosen.sha256)).toBe(true);
    expect(isApproved(dir, other.entryId, other.sha256)).toBe(false);
  });

  it('approves every item with "all" in the terminal', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE, OTHER_NOTE] });

    expect(await memoryReviewCommand({ project: dir }, answering('all', ''))).toBe(0);

    expect(approvedHashesOf(dir).project.size).toBe(2);
  });

  it('approves every item with --yes and asks nothing', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE, OTHER_NOTE] });

    expect(await memoryReviewCommand({ project: dir, yes: true }, noQuestion)).toBe(0);

    expect(approvedHashesOf(dir).project.size).toBe(2);
  });

  it('refuses an answer that names no item, and approves nothing', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });

    expect(await memoryReviewCommand({ project: dir }, { interactive: true, ask: async () => '9' })).toBe(2);

    expect(approvedHashesOf(dir).project.size).toBe(0);
  });

  it('approves nothing for an empty answer or "n"', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });

    expect(await memoryReviewCommand({ project: dir }, { interactive: true, ask: async () => '' })).toBe(0);
    expect(await memoryReviewCommand({ project: dir }, { interactive: true, ask: async () => 'n' })).toBe(0);

    expect(approvedHashesOf(dir).project.size).toBe(0);
    expect(approveEntries).not.toHaveBeenCalled();
  });

  it('asks nothing and approves nothing without a terminal, and approves nothing off the record either', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });

    expect(await memoryReviewCommand({ project: dir }, noTerminal)).toBe(0);
    expect(approvedHashesOf(dir).project.size).toBe(0);

    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);
    const ask = vi.fn(async () => 'all');
    expect(await memoryReviewCommand({ project: dir }, { interactive: true, ask })).toBe(1);
    expect(ask).not.toHaveBeenCalled();
    expect(approvedHashesOf(dir).project.size).toBe(0);
  });
});

describe('changes after the listing', () => {
  it('skips a page that changed after it was shown, and approves the rest', async () => {
    const dir = project();
    const page = createEntry(dir, { title: 'Deploy notes', body: 'Deploy runs on Thursday.' }).id;
    await saveMemory(dir, { customNotes: [NOTE] });
    const note = approvableOf({ kind: 'note', note: NOTE });
    const path = readEntry(dir, page)?.path ?? '';
    let asked = 0;
    const ask = vi.fn(async () => {
      asked += 1;
      if (asked > 1) return '';
      writeFileSync(path, `${readFileSync(path, 'utf-8')}\nChanged after it was shown.\n`);
      return 'all';
    });

    expect(await memoryReviewCommand({ project: dir }, { interactive: true, ask })).toBe(0);

    expect(logs.join('\n')).toContain(`${page}: changed since it was shown, not approved`);
    expect(isApproved(dir, note.entryId, note.sha256)).toBe(true);
    expect(approvedHashesOf(dir).project.has(page)).toBe(false);
  });

  it('skips a note that was edited after it was shown, and names it as no longer waiting', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE, OTHER_NOTE] });
    const edited = approvableOf({ kind: 'note', note: NOTE });
    let asked = 0;
    const ask = vi.fn(async () => {
      asked += 1;
      if (asked > 1) return '';
      await saveMemory(dir, { customNotes: [{ ...NOTE, content: 'Use npm here.' }, OTHER_NOTE] });
      return 'all';
    });

    expect(await memoryReviewCommand({ project: dir }, { interactive: true, ask })).toBe(0);

    expect(logs.join('\n')).toContain(`${edited.entryId}: no longer waiting, not approved`);
    expect(approvedHashesOf(dir).project.has(edited.entryId)).toBe(false);
    expect(approvedHashesOf(dir).project.size).toBe(1);
  });
});

describe('approval writes', () => {
  it('approves 1000 items with one write', async () => {
    const dir = project();
    const notes: CustomNote[] = Array.from({ length: 1000 }, (_, index) => ({
      timestamp: Date.UTC(2027, 0, 15, 12, 0) + index,
      source: 'manual',
      category: 'inbox',
      content: `Note number ${index}.`,
    }));
    await saveMemory(dir, { customNotes: notes });

    expect(await memoryReviewCommand({ project: dir, yes: true }, noQuestion)).toBe(0);

    expect(approveEntries).toHaveBeenCalledTimes(1);
    expect(approvedHashesOf(dir).project.size).toBe(1000);
  });
});

describe('not reviewed', () => {
  it('marks a rule or note the session start shows as not reviewed, in the listing and in JSON', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE], userDirectives: [DIRECTIVE] });

    expect(await memoryReviewCommand({ project: dir }, noTerminal)).toBe(0);
    expect(logs.filter(line => line.endsWith(`[${NOT_REVIEWED_LABEL}]`))).toHaveLength(2);
    expect(await notReviewedItemsOf(dir, Date.now())).toHaveLength(2);

    clearOutputs();
    expect(await memoryReviewCommand({ project: dir, json: true }, noQuestion)).toBe(0);
    expect(lastJson()).toMatchObject({ items: [{ notReviewed: true }, { notReviewed: true }], dismissed: [] });
  });

  it('approves a chosen not reviewed item, and the session start stops showing it', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE, OTHER_NOTE] });
    const chosen = approvableOf({ kind: 'note', note: NOTE });
    const other = approvableOf({ kind: 'note', note: OTHER_NOTE });
    await memoryReviewCommand({ project: dir }, noTerminal);
    const number = numberOf(chosen.entryId);
    clearOutputs();

    expect(await memoryReviewCommand({ project: dir }, answering(String(number), ''))).toBe(0);

    expect(isApproved(dir, chosen.entryId, chosen.sha256)).toBe(true);
    expect(isApproved(dir, other.entryId, other.sha256)).toBe(false);
    expect((await notReviewedItemsOf(dir, Date.now())).map(item => item.approvable.entryId)).toEqual([other.entryId]);
  });

  it('rejects a chosen not reviewed item: the session start stops showing it, and its text stays stored', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    await memoryReviewCommand({ project: dir }, noTerminal);
    const number = numberOf(approvableOf({ kind: 'note', note: NOTE }).entryId);
    clearOutputs();

    expect(await memoryReviewCommand({ project: dir }, answering('', String(number)))).toBe(0);

    expect(approvedHashesOf(dir).project.size).toBe(0);
    expect(await notReviewedItemsOf(dir, Date.now())).toEqual([]);
    expect(logs.join('\n')).toContain('Rejected 1 not reviewed');

    clearOutputs();
    expect(await memoryReviewCommand({ project: dir }, noTerminal)).toBe(0);
    expect(logs.join('\n')).toContain('Use pnpm here.');
    expect(logs.filter(line => line.endsWith(`[${NOT_REVIEWED_LABEL}]`))).toEqual([]);
  });

  it('skipping both answers rejects nothing: the item stays on the not reviewed list', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    await memoryReviewCommand({ project: dir }, noTerminal);
    expect(logs.filter(line => line.endsWith(`[${NOT_REVIEWED_LABEL}]`))).toHaveLength(1);
    clearOutputs();

    expect(await memoryReviewCommand({ project: dir }, answering('', ''))).toBe(0);

    expect(approvedHashesOf(dir).project.size).toBe(0);
    expect((await notReviewedItemsOf(dir, Date.now())).map(item => item.approvable.entryId)).toEqual([
      approvableOf({ kind: 'note', note: NOTE }).entryId,
    ]);
  });

  it('lists a conflicted item the session start shows as not reviewed, and lets the owner only reject it', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [CONFLICTED, OTHER_NOTE] });
    expect(await memoryReviewCommand({ project: dir }, noTerminal)).toBe(0);
    expect(logs.join('\n')).toContain('[conflicted: can only be rejected]');
    const number = numberOf(approvableOf({ kind: 'note', note: CONFLICTED }).entryId);
    clearOutputs();

    expect(await memoryReviewCommand({ project: dir }, answering(String(number)))).toBe(2);
    expect(errors.join('\n')).toContain('can only be rejected');
    expect(approvedHashesOf(dir).project.size).toBe(0);

    clearOutputs();
    expect(await memoryReviewCommand({ project: dir }, answering('', String(number)))).toBe(0);
    expect(approvedHashesOf(dir).project.size).toBe(0);
    expect((await notReviewedItemsOf(dir, Date.now())).map(item => item.approvable.entryId)).toEqual([
      approvableOf({ kind: 'note', note: OTHER_NOTE }).entryId,
    ]);
  });

  it('an approval given in the review, then revoked before any start, does not bring the item back as not reviewed', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    await memoryReviewCommand({ project: dir }, noTerminal);
    const shown = approvableOf({ kind: 'note', note: NOTE });
    const number = numberOf(shown.entryId);
    clearOutputs();

    expect(await memoryReviewCommand({ project: dir }, answering(String(number), ''))).toBe(0);
    expect(revokeApproval(dir, shown.entryId)).toBe(true);

    expect(await notReviewedItemsOf(dir, Date.now())).toEqual([]);
  });

  it('a library approval that cannot be saved says which approvals are saved, and that the rejections are not done', async () => {
    const dir = project();
    const page = createEntry(globalWikiOf(dir), { title: 'Bakery hours', body: 'Open at six.' }).id;
    await saveMemory(dir, { customNotes: [NOTE, OTHER_NOTE] });
    await memoryReviewCommand({ project: dir }, noTerminal);
    const approvedNumber = numberOf(approvableOf({ kind: 'note', note: OTHER_NOTE }).entryId);
    const pageNumber = numberOf(page);
    const rejectedNumber = numberOf(approvableOf({ kind: 'note', note: NOTE }).entryId);
    clearOutputs();
    vi.mocked(approveGlobalEntries).mockImplementationOnce(() => {
      throw new Error('EACCES: the library is read-only');
    });

    expect(await memoryReviewCommand({ project: dir }, answering(`${approvedNumber} ${pageNumber}`, String(rejectedNumber)))).toBe(1);

    expect(approvedHashesOf(dir).project.size).toBe(1);
    expect(errors.join('\n')).toContain('library approvals not saved: EACCES: the library is read-only. Project approvals saved: 1. Rejections not done.');
    expect((await notReviewedItemsOf(dir, Date.now())).map(item => item.approvable.entryId)).toEqual([
      approvableOf({ kind: 'note', note: NOTE }).entryId,
    ]);
  });

  it('--yes approves every item shown and rejects none', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });

    expect(await memoryReviewCommand({ project: dir, json: true, yes: true }, noQuestion)).toBe(0);

    expect(lastJson()).toMatchObject({ approved: [approvableOf({ kind: 'note', note: NOTE }).entryId], dismissed: [] });
    expect(await notReviewedItemsOf(dir, Date.now())).toEqual([]);
  });

  it('refuses a rejection that names an item chosen for approval, and writes nothing', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    await memoryReviewCommand({ project: dir }, noTerminal);
    const number = numberOf(approvableOf({ kind: 'note', note: NOTE }).entryId);
    clearOutputs();

    expect(await memoryReviewCommand({ project: dir }, answering(String(number), String(number)))).toBe(2);

    expect(approvedHashesOf(dir).project.size).toBe(0);
    expect(await notReviewedItemsOf(dir, Date.now())).toHaveLength(1);
  });

  it('refuses a rejection that names an item outside the not reviewed list, and writes nothing', async () => {
    const dir = project();
    const page = createEntry(dir, { title: 'Deploy notes', body: 'Deploy runs on Thursday.' }).id;
    await saveMemory(dir, { customNotes: [NOTE] });
    await memoryReviewCommand({ project: dir }, noTerminal);
    const number = numberOf(page);
    clearOutputs();

    expect(await memoryReviewCommand({ project: dir }, answering('', String(number)))).toBe(2);

    expect(await notReviewedItemsOf(dir, Date.now())).toHaveLength(1);
  });

  it('shows a write error of the rejection, keeps the approvals, and leaves the item on the list', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE, OTHER_NOTE] });
    await memoryReviewCommand({ project: dir }, noTerminal);
    const approvedNumber = numberOf(approvableOf({ kind: 'note', note: NOTE }).entryId);
    const rejectedNumber = numberOf(approvableOf({ kind: 'note', note: OTHER_NOTE }).entryId);
    clearOutputs();
    let asked = 0;
    const ask = async (): Promise<string> => {
      asked += 1;
      if (asked === 1) return String(approvedNumber);
      // The list becomes a directory, so writing the rejection fails.
      rmSync(transitionStorePath(), { force: true });
      mkdirSync(transitionStorePath(), { recursive: true });
      return String(rejectedNumber);
    };

    expect(await memoryReviewCommand({ project: dir }, { interactive: true, ask })).toBe(1);

    expect(errors.join('\n')).toContain('rejection not saved');
    expect(logs.join('\n')).toContain('Approved 1 of 1.');
    expect(approvedHashesOf(dir).project.size).toBe(1);

    rmSync(transitionStorePath(), { recursive: true, force: true });
    expect((await notReviewedItemsOf(dir, Date.now())).map(item => item.approvable.entryId)).toEqual([
      approvableOf({ kind: 'note', note: OTHER_NOTE }).entryId,
    ]);
  });

  it('reports a rejection that a list damaged after the listing cannot keep, and leaves the damaged list as it is', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE, OTHER_NOTE] });
    await memoryReviewCommand({ project: dir }, noTerminal);
    const rejectedNumber = numberOf(approvableOf({ kind: 'note', note: OTHER_NOTE }).entryId);
    clearOutputs();
    let asked = 0;
    const ask = async (): Promise<string> => {
      asked += 1;
      if (asked === 1) return '';
      // The list is damaged between the listing and the answer, so the rejection cannot be written.
      mkdirSync(dirname(transitionStorePath()), { recursive: true });
      writeFileSync(transitionStorePath(), '{ not json');
      return String(rejectedNumber);
    };

    expect(await memoryReviewCommand({ project: dir }, { interactive: true, ask })).toBe(1);

    expect(errors.join('\n')).toContain('rejection not saved');
    expect(errors.join('\n')).toContain('not-reviewed list is damaged');
    expect(logs.join('\n')).not.toContain('Rejected');
    expect(approvedHashesOf(dir).project.size).toBe(0);
    expect(readFileSync(transitionStorePath(), 'utf-8')).toBe('{ not json');
  });

  it('off the record, the listing writes no not reviewed list and marks what the start shows as not reviewed', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);

    expect(await memoryReviewCommand({ project: dir }, noTerminal)).toBe(0);

    expect(existsSync(transitionStorePath())).toBe(false);
    expect(logs.join('\n')).toContain(`[${NOT_REVIEWED_LABEL}]`);
  });

  it('without OMC_MEMORY=1 the listing marks nothing, writes no not reviewed list and adds no field', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    delete process.env.OMC_MEMORY;

    expect(await memoryReviewCommand({ project: dir, json: true }, noQuestion)).toBe(0);

    expect(existsSync(transitionStorePath())).toBe(false);
    expect(lastJson()).not.toHaveProperty('dismissed');
    expect(logs.join('\n')).not.toContain('notReviewed');
  });
});

describe('approvals and the not reviewed list', () => {
  it('--yes without OMC_MEMORY=1 approves the items and writes no not reviewed list', async () => {
    const dir = gitProject();
    await saveMemory(dir, { customNotes: [NOTE] });
    delete process.env.OMC_MEMORY;

    expect(await memoryReviewCommand({ project: dir, yes: true }, noQuestion)).toBe(0);

    expect(approvedHashesOf(dir).project.size).toBe(1);
    expect(existsSync(transitionStorePath())).toBe(false);
  });

  it('approving only a page under OMC_MEMORY=1 writes no not reviewed list, though a note waits', async () => {
    const dir = project();
    const page = createEntry(dir, { title: 'Deploy notes', body: 'Deploy runs on Thursday.' }).id;
    await saveMemory(dir, { customNotes: [NOTE] });
    await memoryReviewCommand({ project: dir }, noTerminal);
    const pageNumber = numberOf(page);
    clearOutputs();

    expect(await memoryReviewCommand({ project: dir }, answering(String(pageNumber), ''))).toBe(0);

    expect(approvedHashesOf(dir).project.size).toBe(1);
    expect(existsSync(transitionStorePath())).toBe(false);
  });

  it('asks no approval question when only a conflicted item waits, and its answer rejects it', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [CONFLICTED] });
    await memoryReviewCommand({ project: dir }, noTerminal);
    const number = numberOf(approvableOf({ kind: 'note', note: CONFLICTED }).entryId);
    clearOutputs();

    expect(await memoryReviewCommand({ project: dir }, answering(String(number)))).toBe(0);

    expect(approvedHashesOf(dir).project.size).toBe(0);
    expect(await notReviewedItemsOf(dir, Date.now())).toEqual([]);
  });

  it('reports a library approval that cannot be saved and a list that cannot be updated, both', async () => {
    const dir = project();
    const page = createEntry(globalWikiOf(dir), { title: 'Bakery hours', body: 'Open at six.' }).id;
    await saveMemory(dir, { customNotes: [NOTE, OTHER_NOTE] });
    await memoryReviewCommand({ project: dir }, noTerminal);
    const approvedNumber = numberOf(approvableOf({ kind: 'note', note: OTHER_NOTE }).entryId);
    const pageNumber = numberOf(page);
    const rejectedNumber = numberOf(approvableOf({ kind: 'note', note: NOTE }).entryId);
    clearOutputs();
    vi.mocked(approveGlobalEntries).mockImplementationOnce(() => {
      throw new Error('EACCES: the library is read-only');
    });
    let asked = 0;
    const ask = async (): Promise<string> => {
      asked += 1;
      if (asked === 1) {
        // The list becomes a directory after the listing, so writing it fails.
        rmSync(transitionStorePath(), { force: true });
        mkdirSync(transitionStorePath(), { recursive: true });
        return `${approvedNumber} ${pageNumber}`;
      }
      return String(rejectedNumber);
    };

    expect(await memoryReviewCommand({ project: dir }, { interactive: true, ask })).toBe(1);

    expect(errors.join('\n')).toContain('library approvals not saved: EACCES: the library is read-only. Project approvals saved: 1.');
    expect(errors.join('\n')).toContain('not reviewed list not updated: ');
    expect(errors.join('\n')).toContain('Rejections not done.');
  });

  it('without OMC_MEMORY, an item approved with --yes leaves a stored list, so a revoke and a later start do not show it as not reviewed', async () => {
    const dir = gitProject();
    await saveMemory(dir, { customNotes: [NOTE] });
    expect(await notReviewedItemsOf(dir, Date.now())).toHaveLength(1);
    delete process.env.OMC_MEMORY;

    expect(await memoryReviewCommand({ project: dir, yes: true }, noQuestion)).toBe(0);
    expect(revokeApproval(dir, approvableOf({ kind: 'note', note: NOTE }).entryId)).toBe(true);

    process.env.OMC_MEMORY = '1';
    expect(await notReviewedItemsOf(dir, Date.now())).toEqual([]);
  });

  it('with a damaged not reviewed list under OMC_MEMORY=1, --yes still approves and exits 0, and names the list gap', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    mkdirSync(dirname(transitionStorePath()), { recursive: true });
    writeFileSync(transitionStorePath(), '{ not json');

    expect(await memoryReviewCommand({ project: dir, yes: true }, noQuestion)).toBe(0);

    expect(approvedHashesOf(dir).project.size).toBe(1);
    expect(logs.join('\n')).toContain('not-reviewed list is damaged');
    expect(logs.join('\n')).toContain('The session start shows no rule or note as not reviewed');

    clearOutputs();
    expect(await memoryReviewCommand({ project: dir, json: true }, noQuestion)).toBe(0);
    expect(lastJson()).toMatchObject({ notReviewedGap: { detail: expect.stringContaining('not-reviewed list is damaged') } });
  });
});

function clearOutputs(): void {
  logs.length = 0;
  errors.length = 0;
}

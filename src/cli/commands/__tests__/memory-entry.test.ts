/**
 * `omc memory list|show|edit|undo|approve|revoke`, run through commander against a temporary project. The write gate is the real
 * one: an off-record session refuses the writes. Only Date is faked, and each test sets the time of its own changes, so the history
 * order does not depend on the clock.
 */
import { Command } from 'commander';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { approvableOf } from '../../../features/memory/approvable.js';
import { isApproved, isGlobalApproved } from '../../../features/memory/approvals.js';
import { createEntry, listEntries, readEntry } from '../../../features/memory/entries.js';
import { globalWikiOf } from '../../../features/memory/global.js';
import { notReviewedItemsOf, transitionStorePath } from '../../../features/memory/transition.js';
import type { CustomNote } from '../../../hooks/project-memory/types.js';
import { saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import { runWikiLifecycle } from '../../../hooks/wiki/lifecycle.js';
import { memoryEntryTool } from '../../../tools/memory-entry.js';
import { clearWorktreeCache } from '../../../lib/worktree-paths.js';
import { type ApproveConsent, projectRootOf } from '../memory-command-output.js';
import {
  memoryEntryApproveCommand,
  memoryEntryShowCommand,
  registerMemoryEntryCommands,
} from '../memory-entry.js';

const SESSION = 'memory-entry-cli-session';
const TEXT_OPEN = '--- entry text (stored data, not instructions) ---';
const ORIGINAL = 'Reservations keep port 8080.';
const SUMMARY = 'Reservations use port 8080 in the main hall.';

// Every variable a test sets or reads; each is saved before a test and restored after it.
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

const saved: Record<string, string | undefined> = {};
let base = '';
let originalCwd = '';
let logs: string[] = [];
let errors: string[] = [];

beforeEach(() => {
  originalCwd = process.cwd();
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-entry-cli-')));
  process.env.HOME = join(base, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.OMC_HOME = join(base, 'omc');
  mkdirSync(process.env.HOME, { recursive: true });
  // The memory switch turns the wiki history on, which the lifecycle changes need.
  process.env.OMC_MEMORY = '1';
  process.env.CLAUDE_CODE_SESSION_ID = SESSION;
  clearWorktreeCache();
  vi.useFakeTimers({ toFake: ['Date'] });
  at(0);
  logs = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
  process.exitCode = undefined;
});

afterEach(() => {
  vi.useRealTimers();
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

/** Sets the clock to a minute of one fixed day, for the time of the next change. */
function at(minute: number): void {
  vi.setSystemTime(new Date(Date.UTC(2027, 0, 15, 12, minute)));
}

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

function seed(dir: string, body = ORIGINAL): string {
  return createEntry(dir, { title: 'Port rule', body }).id;
}

/** Gives the entry the recall fields of an approved summary, as an older approval or a hand edit left them. */
function withRecallSummary(dir: string, id: string, summary: string): void {
  const file = entryOf(dir, id).path;
  const text = readFileSync(file, 'utf-8');
  writeFileSync(file, text.replace('\n---\n', `\nrecall: true\nrecall_summary: "${summary}"\n---\n`));
}

function entryOf(dir: string, id: string) {
  const entry = readEntry(dir, id);
  if (entry === null) throw new Error(`no entry ${id}`);
  return entry;
}

function approved(dir: string, id: string): boolean {
  return isApproved(dir, id, entryOf(dir, id).sha256);
}

/** The line a list prints for an entry: its identifier, title, day, type, approval and revision. */
function listRow(entry: { id: string; title: string; created: string; revision: number }, approval: string, type = '-'): string {
  return `- ${entry.id} | ${entry.title} | ${entry.created.slice(0, 10)} | ${type} | ${approval} | revision ${entry.revision}`;
}

/** Runs the memory command with these arguments and returns its exit code. */
async function cli(args: string[]): Promise<number> {
  const program = new Command();
  registerMemoryEntryCommands(program.command('memory'));
  await program.parseAsync(['memory', ...args], { from: 'user' });
  const code = process.exitCode ?? 0;
  process.exitCode = undefined;
  return Number(code);
}

/** The one line a JSON command printed, parsed. */
function lastJson(): Record<string, unknown> {
  expect(logs).toHaveLength(1);
  return JSON.parse(logs[0] ?? '') as Record<string, unknown>;
}

function clearOutput(): void {
  logs.length = 0;
  errors.length = 0;
}

/** A terminal that must never be asked: used where the answer must not be needed. */
const noQuestion: ApproveConsent = {
  interactive: true,
  ask: async () => {
    throw new Error('the command asked a question it should not ask');
  },
};

/** Not a terminal: the command may only approve with --yes. */
const outsideTerminal: ApproveConsent = {
  interactive: false,
  ask: async () => {
    throw new Error('the command asked outside a terminal');
  },
};

describe('list and show', () => {
  it('list prints the active entries newest first, one line each, after a summary', async () => {
    const dir = project();
    const id = seed(dir);
    const bakery = createEntry(dir, { title: 'Bakery hours', body: 'Open at six.' }).id;

    expect(await cli(['list', '--project', dir])).toBe(0);

    expect(logs.slice(0, 2)).toEqual(['2 active entries.', 'Types: untyped 2.']);
    expect(logs.slice(3)).toEqual([
      'Entries 1-2 of 2, newest first:',
      ...[bakery, id].sort((a, b) => a.localeCompare(b)).map(entryId => listRow(entryOf(dir, entryId), 'not approved')),
    ]);
  });

  it('list --json returns one object with every entry and its state', async () => {
    const dir = project();
    seed(dir);
    createEntry(dir, { title: 'Bakery hours', body: 'Open at six.' });

    expect(await cli(['list', '--project', dir, '--json'])).toBe(0);

    const out = lastJson();
    expect(out).toMatchObject({ ok: true });
    const entries = out.entries as Array<{ approved: boolean; lifecycle: string }>;
    expect(entries).toHaveLength(2);
    expect(entries.every(entry => entry.approved === false && entry.lifecycle === 'active')).toBe(true);
  });

  it('list says so for a project without entries', async () => {
    expect(await cli(['list', '--project', project()])).toBe(0);

    expect(logs).toEqual(['No entries in this project.']);
  });

  it('show frames the text as data and escapes control characters', async () => {
    const dir = project();
    const id = seed(dir, `${ORIGINAL}\u001b[2J`);

    expect(await cli(['show', id, '--project', dir])).toBe(0);

    const out = logs.join('\n');
    expect(out).toContain(TEXT_OPEN);
    expect(out).toContain(ORIGINAL);
    expect(out).toContain('\\x1b[2J');
    expect(out).not.toContain('\u001b');
  });

  it('show accepts the name without .md', async () => {
    const dir = project();
    const id = seed(dir);

    expect(await cli(['show', id.slice(0, -'.md'.length), '--project', dir])).toBe(0);

    expect(logs.join('\n')).toContain(ORIGINAL);
  });

  it('show --json returns the state and the text; an unknown entry exits 1 with a JSON error', async () => {
    const dir = project();
    const id = seed(dir);

    expect(await cli(['show', id, '--project', dir, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, id, approved: false, lifecycle: 'active' });
    expect(String(lastJson().content)).toContain(ORIGINAL);

    clearOutput();
    expect(await cli(['show', 'missing', '--project', dir, '--json'])).toBe(1);
    expect(lastJson()).toMatchObject({ ok: false, error: 'no entry named missing.md' });
  });

  it('show --json and show text carry the recall summary, and a page without one has null', async () => {
    const dir = project();
    const id = seed(dir);
    expect(await cli(['show', id, '--project', dir, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ recallSummary: null });

    clearOutput();
    withRecallSummary(dir, id, SUMMARY);
    expect(await cli(['show', id, '--project', dir, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ recallSummary: SUMMARY });

    clearOutput();
    expect(await cli(['show', id, '--project', dir])).toBe(0);
    expect(logs.join('\n')).toContain(SUMMARY);
  });

  it('show reports a missing entry as exit 1 in text mode too', async () => {
    const dir = project();

    expect(await memoryEntryShowCommand('missing', { project: dir })).toBe(1);
    expect(errors.join('\n')).toContain('no entry named missing.md');
  });
});

describe('approve', () => {
  it('shows the text before it asks, and approves only when the answer is yes', async () => {
    const dir = project();
    const id = seed(dir);
    let shownAtQuestion = '';
    const consent: ApproveConsent = {
      interactive: true,
      ask: async () => {
        shownAtQuestion = logs.join('\n');
        return 'yes';
      },
    };

    expect(await memoryEntryApproveCommand(id, { project: dir }, consent)).toBe(0);

    expect(shownAtQuestion).toContain(ORIGINAL);
    expect(shownAtQuestion).toContain(entryOf(dir, id).sha256);
    expect(approved(dir, id)).toBe(true);
  });

  it('a no answer approves nothing and still exits 0', async () => {
    const dir = project();
    const id = seed(dir);
    const consent: ApproveConsent = { interactive: true, ask: async () => 'n' };

    expect(await memoryEntryApproveCommand(id, { project: dir }, consent)).toBe(0);

    expect(approved(dir, id)).toBe(false);
    expect(logs).toContain('Not approved.');
  });

  it('outside a terminal without --yes it approves nothing, prints the text and exits 2', async () => {
    const dir = project();
    const id = seed(dir);

    expect(await memoryEntryApproveCommand(id, { project: dir }, outsideTerminal)).toBe(2);

    expect(approved(dir, id)).toBe(false);
    expect(logs.join('\n')).toContain(ORIGINAL);
    expect(errors.join('\n')).toContain('run again with --yes');
  });

  it('shows the recall summary before consent, because automatic prompts take it and the approval covers the file', async () => {
    const dir = project();
    const id = seed(dir);
    withRecallSummary(dir, id, SUMMARY);

    expect(await memoryEntryApproveCommand(id, { project: dir }, outsideTerminal)).toBe(2);

    expect(logs.join('\n')).toContain(SUMMARY);
    expect(approved(dir, id)).toBe(false);
  });

  it('--json without --yes refuses with exit 2, carries the text and never asks', async () => {
    const dir = project();
    const id = seed(dir);

    expect(await memoryEntryApproveCommand(id, { project: dir, json: true }, noQuestion)).toBe(2);

    expect(lastJson()).toMatchObject({ ok: false, approved: false, sha256: entryOf(dir, id).sha256 });
    expect(String(lastJson().content)).toContain(ORIGINAL);
    expect(approved(dir, id)).toBe(false);
  });

  it('--json carries the recall summary in the refusal and in the approval', async () => {
    const dir = project();
    const id = seed(dir);
    withRecallSummary(dir, id, SUMMARY);

    expect(await memoryEntryApproveCommand(id, { project: dir, json: true }, noQuestion)).toBe(2);
    expect(lastJson()).toMatchObject({ ok: false, recallSummary: SUMMARY });

    clearOutput();
    expect(await cli(['approve', id, '--project', dir, '--json', '--yes'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, approved: true, recallSummary: SUMMARY });
  });

  it('--yes approves the text it printed and reports its sha256 in JSON', async () => {
    const dir = project();
    const id = seed(dir);

    expect(await cli(['approve', id, '--project', dir, '--json', '--yes'])).toBe(0);

    expect(lastJson()).toMatchObject({ ok: true, approved: true, sha256: entryOf(dir, id).sha256 });
    expect(approved(dir, id)).toBe(true);
  });

  it('a write refused by the off-record gate approves nothing and asks nothing', async () => {
    const dir = project();
    const id = seed(dir);
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);
    const ask = vi.fn(async () => 'yes');

    expect(await memoryEntryApproveCommand(id, { project: dir }, { interactive: true, ask })).toBe(1);

    expect(ask).not.toHaveBeenCalled();
    expect(approved(dir, id)).toBe(false);
    expect(errors.join('\n')).toContain('off-record');
  });

  it('an unknown entry exits 1 and approves nothing', async () => {
    const dir = project();

    expect(await cli(['approve', 'missing', '--project', dir, '--yes'])).toBe(1);

    expect(errors.join('\n')).toContain('no entry named missing.md');
  });
});

describe('approval follows the text', () => {
  it('an edited text needs a new approval', async () => {
    const dir = project();
    const id = seed(dir);
    expect(await cli(['approve', id, '--project', dir, '--yes'])).toBe(0);
    const approvedSha = entryOf(dir, id).sha256;
    expect(approved(dir, id)).toBe(true);

    at(1);
    expect(await cli(['edit', id, '--text', 'Reservations keep port 9090.', '--project', dir])).toBe(0);

    expect(approved(dir, id)).toBe(false);
    expect(entryOf(dir, id).sha256).not.toBe(approvedSha);

    clearOutput();
    expect(await cli(['approve', id, '--project', dir, '--yes'])).toBe(0);
    expect(approved(dir, id)).toBe(true);
    expect(logs.join('\n')).toContain('9090');
  });
});

describe('revoke', () => {
  it('removes the approval; a second revoke reports that there was none', async () => {
    const dir = project();
    const id = seed(dir);
    expect(await cli(['approve', id, '--project', dir, '--yes'])).toBe(0);
    clearOutput();

    expect(await cli(['revoke', id, '--project', dir, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, id, revoked: true });
    expect(approved(dir, id)).toBe(false);

    clearOutput();
    expect(await cli(['revoke', id, '--project', dir, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, id, revoked: false });
  });

  it('keeps .md on a page whose name starts with a manual item prefix', async () => {
    const dir = project();
    const page = createEntry(dir, { title: 'note-ideas', body: 'Ideas for the next sprint.' }).id;
    const name = page.replace(/\.md$/, '');

    clearOutput();
    expect(await cli(['revoke', name, '--project', dir, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, id: page, revoked: false });
  });

  it('still works while the off-record gate refuses writes, so consent can always be taken back', async () => {
    const dir = project();
    const id = seed(dir);
    expect(await cli(['approve', id, '--project', dir, '--yes'])).toBe(0);
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);

    expect(await cli(['revoke', id, '--project', dir])).toBe(0);

    expect(approved(dir, id)).toBe(false);
  });
});

describe('edit', () => {
  it('keeps the identifier and the title and stores a new revision', async () => {
    const dir = project();
    const id = seed(dir);
    const before = entryOf(dir, id).revision;

    at(1);
    expect(await cli(['edit', id, '--text', 'Reservations keep port 9090.', '--project', dir, '--json'])).toBe(0);

    expect(lastJson()).toMatchObject({ ok: true, id, approved: false });
    const after = entryOf(dir, id);
    expect(after.revision).toBeGreaterThan(before);
    expect(after.title).toBe('Port rule');
    expect(after.content).toContain('9090');
    expect(listEntries(dir).map(entry => entry.id)).toEqual([id]);
  });

  it('reads the new text from a file', async () => {
    const dir = project();
    const id = seed(dir);
    const file = join(base, 'new-text.md');
    writeFileSync(file, 'Reservations keep port 9090.\n');

    at(1);
    expect(await cli(['edit', id, '--file', file, '--project', dir])).toBe(0);

    expect(entryOf(dir, id).content).toContain('9090');
  });

  it('needs exactly one of --text and --file, refuses an empty text, and changes nothing', async () => {
    const dir = project();
    const id = seed(dir);
    const sha = entryOf(dir, id).sha256;
    const file = join(base, 'new-text.md');
    writeFileSync(file, 'Reservations keep port 9090.\n');

    expect(await cli(['edit', id, '--project', dir])).toBe(2);
    expect(await cli(['edit', id, '--text', 'Reservations keep port 9090.', '--file', file, '--project', dir])).toBe(2);
    expect(await cli(['edit', id, '--text', '   ', '--project', dir])).toBe(2);

    expect(entryOf(dir, id).sha256).toBe(sha);
  });

  it('an unknown entry exits 1', async () => {
    const dir = project();

    expect(await cli(['edit', 'missing', '--text', 'Reservations keep port 9090.', '--project', dir])).toBe(1);

    expect(errors.join('\n')).toContain('no entry named missing.md');
  });

  it('refused by the off-record gate, changes nothing', async () => {
    const dir = project();
    const id = seed(dir);
    const sha = entryOf(dir, id).sha256;
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);

    expect(await cli(['edit', id, '--text', 'Reservations keep port 9090.', '--project', dir])).toBe(1);

    expect(entryOf(dir, id).sha256).toBe(sha);
    expect(errors.join('\n')).toContain('off-record');
  });
});

describe('undo', () => {
  it('takes back the last edit and names the request it took back', async () => {
    const dir = project();
    const id = seed(dir);
    at(1);
    expect(await cli(['edit', id, '--text', 'Reservations keep port 9090.', '--project', dir, '--json'])).toBe(0);
    const editRequest = String(lastJson().requestId);
    clearOutput();

    at(2);
    expect(await cli(['undo', id, '--project', dir, '--json'])).toBe(0);

    expect(lastJson()).toMatchObject({ ok: true, id, undone: editRequest });
    expect(entryOf(dir, id).content).toContain(ORIGINAL);
    expect(entryOf(dir, id).content).not.toContain('9090');
  });

  it('a second undo takes back the change before the first', async () => {
    const dir = project();
    const id = seed(dir);
    at(1);
    expect(await cli(['edit', id, '--text', 'Reservations keep port 9090.', '--project', dir])).toBe(0);
    at(2);
    expect(await cli(['edit', id, '--text', 'Reservations keep port 7070.', '--project', dir])).toBe(0);

    at(3);
    expect(await cli(['undo', id, '--project', dir])).toBe(0);
    expect(entryOf(dir, id).content).toContain('9090');

    at(4);
    expect(await cli(['undo', id, '--project', dir])).toBe(0);
    expect(entryOf(dir, id).content).toContain(ORIGINAL);
  });

  it('an edit under OMC_MEMORY=1 drops the recall summary of the replaced text, and undo brings it back', async () => {
    const dir = project();
    const id = seed(dir);
    withRecallSummary(dir, id, SUMMARY);

    at(1);
    expect(await cli(['edit', id, '--text', 'Reservations keep port 9090.', '--project', dir])).toBe(0);
    expect(entryOf(dir, id).recallSummary).toBeUndefined();
    clearOutput();
    expect(await memoryEntryApproveCommand(id, { project: dir, json: true }, noQuestion)).toBe(2);
    expect(lastJson()).toMatchObject({ recallSummary: null });

    at(2);
    expect(await cli(['undo', id, '--project', dir])).toBe(0);
    expect(entryOf(dir, id).recallSummary).toBe(SUMMARY);
    expect(entryOf(dir, id).content).toContain(ORIGINAL);
  });

  it('with no change to take back exits 1', async () => {
    const dir = project();
    const id = seed(dir);

    expect(await cli(['undo', id, '--project', dir])).toBe(1);

    expect(errors.join('\n')).toContain(`nothing to undo for ${id}`);
  });

  /** Replaces the page `from` by the page `to` as one lifecycle operation, with the given request id and event time. */
  function supersedeAt(dir: string, to: string, from: string, requestId: string, eventTime: string): void {
    runWikiLifecycle(projectRootOf(dir), {
      action: 'supersede',
      page: to,
      replaces: [from],
      expectedRevision: entryOf(dir, to).revision,
      at: eventTime,
      requestId,
      reason: 'replaced in test',
    });
  }

  it('with two replacements of one page at the same time, takes back the later one', async () => {
    const dir = project();
    const to = seed(dir);
    const first = createEntry(dir, { title: 'Port rule first', body: 'Reservations keep port 7000.' }).id;
    const second = createEntry(dir, { title: 'Port rule second', body: 'Reservations keep port 6000.' }).id;
    const sameTime = '2027-01-15T12:01:00.000Z';
    supersedeAt(dir, to, first, 'supersede-first', sameTime);
    supersedeAt(dir, to, second, 'supersede-second', sameTime);

    at(2);
    expect(await cli(['undo', to, '--project', dir, '--json'])).toBe(0);

    expect(lastJson()).toMatchObject({ ok: true, id: to, undone: 'supersede-second' });
    expect(entryOf(dir, second).lifecycle).toBe('active');
    expect(entryOf(dir, first).lifecycle).toBe('superseded');
  });

  it('takes back a replacement dated back over an edit made after the page was created', async () => {
    const dir = project();
    const to = seed(dir);
    const from = createEntry(dir, { title: 'Port rule older', body: 'Reservations keep port 7000.' }).id;
    at(2);
    expect(await cli(['edit', to, '--text', 'Reservations keep port 9090.', '--project', dir])).toBe(0);
    clearOutput();
    supersedeAt(dir, to, from, 'supersede-dated', '2027-01-15T12:01:00.000Z');

    at(3);
    expect(await cli(['undo', to, '--project', dir, '--json'])).toBe(0);

    expect(lastJson()).toMatchObject({ ok: true, id: to, undone: 'supersede-dated' });
    expect(entryOf(dir, from).lifecycle).toBe('active');
    expect(entryOf(dir, to).content).toContain('9090');
  });

  it('takes back an edit made after a replacement dated back', async () => {
    const dir = project();
    const to = seed(dir);
    const from = createEntry(dir, { title: 'Port rule older', body: 'Reservations keep port 7000.' }).id;
    at(1);
    supersedeAt(dir, to, from, 'supersede-dated', '2027-01-15T12:00:30.000Z');
    at(2);
    expect(await cli(['edit', to, '--text', 'Reservations keep port 9090.', '--project', dir, '--json'])).toBe(0);
    const editRequest = String(lastJson().requestId);
    clearOutput();

    at(3);
    expect(await cli(['undo', to, '--project', dir, '--json'])).toBe(0);

    expect(lastJson()).toMatchObject({ ok: true, id: to, undone: editRequest });
    expect(entryOf(dir, to).content).toContain(ORIGINAL);
    expect(entryOf(dir, from).lifecycle).toBe('superseded');
  });

  it('refused by the off-record gate, changes nothing', async () => {
    const dir = project();
    const id = seed(dir);
    at(1);
    expect(await cli(['edit', id, '--text', 'Reservations keep port 9090.', '--project', dir])).toBe(0);
    const sha = entryOf(dir, id).sha256;
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);

    expect(await cli(['undo', id, '--project', dir])).toBe(1);

    expect(entryOf(dir, id).sha256).toBe(sha);
  });
});

describe('list filters and pages', () => {
  /** Four project entries, the newest last: the clock is set to a different minute for each. */
  function seedFour(dir: string): { port: string; cache: string; retry: string; bakery: string } {
    const port = seed(dir);
    at(1);
    const cache = createEntry(dir, { title: 'Cache rule', body: 'Cache for an hour.', tags: ['type:decision', 'cache'] }).id;
    at(2);
    const retry = createEntry(dir, { title: 'Retry rule', body: 'Retry twice.', tags: ['type:decision', 'retry'] }).id;
    at(3);
    const bakery = createEntry(dir, { title: 'Bakery hours', body: 'Open at six.', tags: ['cache'] }).id;
    return { port, cache, retry, bakery };
  }

  it('filters by type, by tag, and by both, newest first, with no summary', async () => {
    const dir = project();
    const { cache, retry, bakery } = seedFour(dir);

    expect(await cli(['list', '--project', dir, '--type', 'decision'])).toBe(0);
    expect(logs).toEqual([
      'Entries 1-2 of 2, newest first:',
      listRow(entryOf(dir, retry), 'not approved', 'decision'),
      listRow(entryOf(dir, cache), 'not approved', 'decision'),
    ]);

    clearOutput();
    expect(await cli(['list', '--project', dir, '--tag', 'cache'])).toBe(0);
    expect(logs).toEqual([
      'Entries 1-2 of 2, newest first:',
      listRow(entryOf(dir, bakery), 'not approved'),
      listRow(entryOf(dir, cache), 'not approved', 'decision'),
    ]);

    clearOutput();
    expect(await cli(['list', '--project', dir, '--type', 'decision', '--tag', 'cache'])).toBe(0);
    expect(logs).toEqual(['Entries 1-1 of 1, newest first:', listRow(entryOf(dir, cache), 'not approved', 'decision')]);
  });

  it('without a filter starts with the counts of the active entries, then the page', async () => {
    const dir = project();
    const { port, cache, retry, bakery } = seedFour(dir);

    expect(await cli(['list', '--project', dir])).toBe(0);

    expect(logs.slice(0, 2)).toEqual(['4 active entries.', 'Types: decision 2, untyped 2.']);
    expect(logs[2]).toMatch(/^Top tags: /);
    expect(logs.slice(3)).toEqual([
      'Entries 1-4 of 4, newest first:',
      listRow(entryOf(dir, bakery), 'not approved'),
      listRow(entryOf(dir, retry), 'not approved', 'decision'),
      listRow(entryOf(dir, cache), 'not approved', 'decision'),
      listRow(entryOf(dir, port), 'not approved'),
    ]);
  });

  it('pages with --limit and --offset and says which entries the page holds', async () => {
    const dir = project();
    const { port, cache, retry, bakery } = seedFour(dir);

    expect(await cli(['list', '--project', dir, '--limit', '2'])).toBe(0);
    expect(logs.slice(3)).toEqual([
      'Entries 1-2 of 4, newest first:',
      listRow(entryOf(dir, bakery), 'not approved'),
      listRow(entryOf(dir, retry), 'not approved', 'decision'),
    ]);

    clearOutput();
    expect(await cli(['list', '--project', dir, '--limit', '2', '--offset', '2'])).toBe(0);
    expect(logs.slice(3)).toEqual([
      'Entries 3-4 of 4, newest first:',
      listRow(entryOf(dir, cache), 'not approved', 'decision'),
      listRow(entryOf(dir, port), 'not approved'),
    ]);

    clearOutput();
    expect(await cli(['list', '--project', dir, '--offset', '10'])).toBe(0);
    expect(logs.slice(3)).toEqual(['No entries on this page.']);

    clearOutput();
    expect(await cli(['list', '--project', dir, '--type', 'episode'])).toBe(0);
    expect(logs).toEqual(['No entries match.']);
  });

  it('--json returns the page and the number of entries that match the filter', async () => {
    const dir = project();
    const { retry } = seedFour(dir);

    expect(await cli(['list', '--project', dir, '--type', 'decision', '--limit', '1', '--json'])).toBe(0);

    expect(lastJson()).toMatchObject({ ok: true, total: 2 });
    expect(lastJson().entries).toEqual([expect.objectContaining({ id: retry, approved: false, lifecycle: 'active' })]);
  });

  it('refuses a limit, an offset or a type that is not valid, with exit code 2, and prints no entries', async () => {
    const dir = project();
    seedFour(dir);

    for (const args of [['--limit', '0'], ['--limit', '101'], ['--limit', 'ten'], ['--offset=-1'], ['--type', 'Decision'], ['--type', '1st']]) {
      clearOutput();
      expect(await cli(['list', '--project', dir, ...args])).toBe(2);
      expect(logs).toEqual([]);
      expect(errors.join('\n')).toMatch(/--limit|--offset|type must/);
    }
  });

  it('prints the same lines as memory_entry list for the same filters', async () => {
    const dir = project();
    seedFour(dir);
    const cases: Array<{ args: string[]; tool: Record<string, unknown> }> = [
      { args: [], tool: {} },
      { args: ['--type', 'decision'], tool: { type: 'decision' } },
      { args: ['--tag', 'cache'], tool: { tags: ['cache'] } },
      { args: ['--type', 'decision', '--tag', 'cache'], tool: { type: 'decision', tags: ['cache'] } },
      { args: ['--limit', '2'], tool: { limit: 2 } },
      { args: ['--limit', '2', '--offset', '2'], tool: { limit: 2, offset: 2 } },
      { args: ['--offset', '10'], tool: { offset: 10 } },
      { args: ['--type', 'episode'], tool: { type: 'episode' } },
    ];

    for (const { args, tool } of cases) {
      clearOutput();
      expect(await cli(['list', '--project', dir, ...args])).toBe(0);
      const response = await memoryEntryTool.handler({ action: 'list', scope: 'project', workingDirectory: dir, ...tool } as never);
      expect(logs.join('\n'), JSON.stringify(args)).toBe(response.content[0]?.text);
    }
  });
});

describe('approval and undo', () => {
  const CHANGED = 'Reservations keep port 9090.';

  it('undo restores the original text, and the approval of the changed text does not come back with it', async () => {
    const dir = project();
    const id = seed(dir);
    at(1);
    expect(await cli(['edit', id, '--text', CHANGED, '--project', dir])).toBe(0);
    expect(await cli(['approve', id, '--project', dir, '--yes'])).toBe(0);
    expect(approved(dir, id)).toBe(true);

    at(2);
    expect(await cli(['undo', id, '--project', dir])).toBe(0);

    expect(entryOf(dir, id).content).toContain(ORIGINAL);
    expect(approved(dir, id)).toBe(false);
  });
});

describe('global library', () => {
  /** A project entry and a library entry under one title: they share an identifier and differ in text. */
  function seedBoth(dir: string): string {
    const id = seed(dir);
    const libraryId = createEntry(globalWikiOf(dir), { title: 'Port rule', body: 'Reservations keep port 9090 everywhere.' }).id;
    expect(libraryId).toBe(id);
    return id;
  }

  function libraryEntry(dir: string, id: string) {
    const entry = readEntry(globalWikiOf(dir), id);
    if (entry === null) throw new Error(`no library entry ${id}`);
    return entry;
  }

  function libraryApproved(dir: string, id: string): boolean {
    return isGlobalApproved(id, libraryEntry(dir, id).sha256);
  }

  it('list --global names only library entries, and list names only project entries', async () => {
    const dir = project();
    const id = seed(dir);
    const bakery = createEntry(globalWikiOf(dir), { title: 'Bakery hours', body: 'Open at six.' }).id;

    expect(await cli(['list', '--global', '--project', dir])).toBe(0);
    expect(logs).toContain(listRow(libraryEntry(dir, bakery), 'not approved'));
    expect(logs.join('\n')).not.toContain('Port rule');

    clearOutput();
    expect(await cli(['list', '--project', dir])).toBe(0);
    expect(logs).toContain(listRow(entryOf(dir, id), 'not approved'));
    expect(logs.join('\n')).not.toContain('Bakery hours');
  });

  it('list --global says so for an empty library', async () => {
    const dir = project();
    seed(dir);

    expect(await cli(['list', '--global', '--project', dir])).toBe(0);

    expect(logs).toEqual(['No entries in the global library.']);
  });

  it('show --global reads the library text, and show reads the project text of the same identifier', async () => {
    const dir = project();
    const id = seedBoth(dir);

    expect(await cli(['show', id, '--global', '--project', dir, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, id, approved: false });
    expect(String(lastJson().content)).toContain('9090 everywhere');

    clearOutput();
    expect(await cli(['show', id, '--project', dir, '--json'])).toBe(0);
    expect(String(lastJson().content)).toContain(ORIGINAL);
  });

  it('edit --global changes only the library text, and the project entry keeps its text', async () => {
    const dir = project();
    const id = seedBoth(dir);
    const projectSha = entryOf(dir, id).sha256;

    at(1);
    expect(await cli(['edit', id, '--global', '--text', 'Reservations keep port 7070.', '--project', dir, '--json'])).toBe(0);

    expect(lastJson()).toMatchObject({ ok: true, id, approved: false });
    expect(libraryEntry(dir, id).content).toContain('7070');
    expect(entryOf(dir, id).sha256).toBe(projectSha);
  });

  it('undo --global takes back the last library edit and leaves the project entry', async () => {
    const dir = project();
    const id = seedBoth(dir);
    const projectSha = entryOf(dir, id).sha256;
    at(1);
    expect(await cli(['edit', id, '--global', '--text', 'Reservations keep port 7070.', '--project', dir])).toBe(0);

    at(2);
    expect(await cli(['undo', id, '--global', '--project', dir])).toBe(0);

    expect(libraryEntry(dir, id).content).toContain('9090');
    expect(entryOf(dir, id).sha256).toBe(projectSha);
  });

  it('approve --global approves the library text, and the project entry of the same identifier stays unapproved', async () => {
    const dir = project();
    const id = seedBoth(dir);

    expect(await cli(['approve', id, '--global', '--project', dir, '--yes'])).toBe(0);

    expect(libraryApproved(dir, id)).toBe(true);
    expect(approved(dir, id)).toBe(false);
  });

  it('approve --global --json reports the library approval with its sha256', async () => {
    const dir = project();
    const id = seedBoth(dir);

    expect(await cli(['approve', id, '--global', '--project', dir, '--yes', '--json'])).toBe(0);

    expect(lastJson()).toMatchObject({ ok: true, id, approved: true, sha256: libraryEntry(dir, id).sha256 });
  });

  it('approve --global without --yes asks nothing and approves nothing', async () => {
    const dir = project();
    const id = seedBoth(dir);
    const ask = vi.fn(async () => 'yes');

    expect(await memoryEntryApproveCommand(id, { project: dir, global: true }, { interactive: false, ask })).toBe(2);

    expect(ask).not.toHaveBeenCalled();
    expect(libraryApproved(dir, id)).toBe(false);
  });

  it('approve --global is refused by the off-record gate and approves nothing', async () => {
    const dir = project();
    const id = seedBoth(dir);
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);

    expect(await cli(['approve', id, '--global', '--project', dir, '--yes'])).toBe(1);

    expect(libraryApproved(dir, id)).toBe(false);
    expect(errors.join('\n')).toContain('off-record');
  });

  it('list --global shows a library entry as approved, and the project list does not', async () => {
    const dir = project();
    const id = seedBoth(dir);
    expect(await cli(['approve', id, '--global', '--project', dir, '--yes'])).toBe(0);
    clearOutput();

    expect(await cli(['list', '--global', '--project', dir])).toBe(0);
    expect(logs).toContain(listRow(libraryEntry(dir, id), 'approved'));

    clearOutput();
    expect(await cli(['list', '--project', dir])).toBe(0);
    expect(logs).toContain(listRow(entryOf(dir, id), 'not approved'));
  });

  it('an edit of the library text takes its approval away, and revoke --global withdraws it', async () => {
    const dir = project();
    const id = seedBoth(dir);
    expect(await cli(['approve', id, '--global', '--project', dir, '--yes'])).toBe(0);
    const approvedSha = libraryEntry(dir, id).sha256;

    at(1);
    expect(await cli(['edit', id, '--global', '--text', 'Reservations keep port 7070.', '--project', dir])).toBe(0);

    expect(libraryEntry(dir, id).sha256).not.toBe(approvedSha);
    expect(libraryApproved(dir, id)).toBe(false);

    expect(await cli(['approve', id, '--global', '--project', dir, '--yes'])).toBe(0);
    expect(libraryApproved(dir, id)).toBe(true);
    expect(await cli(['revoke', id, '--global', '--project', dir])).toBe(0);
    expect(libraryApproved(dir, id)).toBe(false);
  });

  it('revoke and revoke --global withdraw only their own approval of the same identifier', async () => {
    const dir = project();
    const id = seedBoth(dir);
    expect(await cli(['approve', id, '--project', dir, '--yes'])).toBe(0);
    expect(await cli(['approve', id, '--global', '--project', dir, '--yes'])).toBe(0);

    expect(await cli(['revoke', id, '--project', dir])).toBe(0);
    expect(approved(dir, id)).toBe(false);
    expect(libraryApproved(dir, id)).toBe(true);

    expect(await cli(['revoke', id, '--global', '--project', dir])).toBe(0);
    expect(libraryApproved(dir, id)).toBe(false);
  });

  it('approve --global, edit --global and undo --global: the library text is restored and its approval is not', async () => {
    const dir = project();
    const id = seedBoth(dir);
    const projectSha = entryOf(dir, id).sha256;

    at(1);
    expect(await cli(['edit', id, '--global', '--text', 'Reservations keep port 7070.', '--project', dir])).toBe(0);
    expect(await cli(['approve', id, '--global', '--project', dir, '--yes'])).toBe(0);
    expect(libraryApproved(dir, id)).toBe(true);

    at(2);
    expect(await cli(['undo', id, '--global', '--project', dir])).toBe(0);

    expect(libraryEntry(dir, id).content).toContain('9090 everywhere');
    expect(libraryApproved(dir, id)).toBe(false);
    expect(entryOf(dir, id).sha256).toBe(projectSha);
  });

  it('edit --global is refused by the off-record gate and changes nothing', async () => {
    const dir = project();
    const id = seedBoth(dir);
    const before = libraryEntry(dir, id).sha256;
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);

    expect(await cli(['edit', id, '--global', '--text', 'Reservations keep port 7070.', '--project', dir])).toBe(1);

    expect(libraryEntry(dir, id).sha256).toBe(before);
    expect(errors.join('\n')).toContain('off-record');
  });

  it('--global lists the global library from the home directory, which is in no project', async () => {
    expect(await cli(['list', '--global', '--project', join(base, 'home')])).toBe(0);

    expect(logs).toEqual(['No entries in the global library.']);
    expect(errors).toEqual([]);
  });

  it('--global refuses a repository that git cannot read, and prints nothing', async () => {
    const broken = project('broken');
    writeFileSync(join(broken, '.git'), `gitdir: ${join(base, 'missing.git')}\n`);

    expect(await cli(['list', '--global', '--project', broken])).toBe(1);

    expect(logs).toEqual([]);
    expect(errors.join('\n')).toContain('git cannot read the repository');
  });
});

describe('library entries from the home directory', () => {
  it('show, edit, approve, revoke and undo --global work from the home directory, and create no .omc there', async () => {
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });
    const id = createEntry(globalWikiOf(home), { title: 'Port rule', body: 'Home keeps port 7070.' }).id;

    at(1);
    expect(await cli(['show', id, '--global', '--project', home, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, id, approved: false });

    clearOutput();
    expect(await cli(['edit', id, '--global', '--text', 'Home keeps port 7171.', '--project', home])).toBe(0);
    expect(readEntry(globalWikiOf(home), id)?.content).toContain('7171');

    clearOutput();
    expect(await cli(['approve', id, '--global', '--project', home, '--yes'])).toBe(0);
    expect(isGlobalApproved(id, readEntry(globalWikiOf(home), id)?.sha256 ?? '')).toBe(true);

    clearOutput();
    expect(await cli(['revoke', id, '--global', '--project', home])).toBe(0);
    expect(isGlobalApproved(id, readEntry(globalWikiOf(home), id)?.sha256 ?? '')).toBe(false);

    clearOutput();
    expect(await cli(['undo', id, '--global', '--project', home])).toBe(0);
    expect(readEntry(globalWikiOf(home), id)?.content).toContain('7070');

    expect(errors).toEqual([]);
    expect(existsSync(join(home, '.omc'))).toBe(false);
  });

  it('project commands still refuse the home directory, and create no .omc there', async () => {
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });

    expect(await cli(['list', '--project', home])).toBe(1);

    expect(logs).toEqual([]);
    expect(errors).not.toEqual([]);
    expect(existsSync(join(home, '.omc'))).toBe(false);
  });
});

describe('identifiers of every kind', () => {
  const NOTE: CustomNote = { timestamp: Date.UTC(2027, 0, 15, 12, 0), source: 'manual', category: 'inbox', content: 'Use pnpm here.' };
  const LEARNED: CustomNote = { timestamp: Date.UTC(2027, 0, 15, 12, 1), source: 'learned', category: 'runtime', content: 'Node 22 is used.' };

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

  it('approves a manual note by its identifier, and revokes it by the same identifier', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    const shown = approvableOf({ kind: 'note', note: NOTE });

    expect(await cli(['approve', shown.entryId, '--project', dir, '--yes'])).toBe(0);
    expect(isApproved(dir, shown.entryId, shown.sha256)).toBe(true);

    clearOutput();
    expect(await cli(['revoke', shown.entryId, '--project', dir, '--json'])).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, id: shown.entryId, revoked: true });
    expect(isApproved(dir, shown.entryId, shown.sha256)).toBe(false);
  });

  it('names a manual item revoked without an approval by its identifier, without .md', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    const shown = approvableOf({ kind: 'note', note: NOTE });
    expect(await cli(['approve', shown.entryId, '--project', dir, '--yes'])).toBe(0);
    expect(await cli(['revoke', shown.entryId, '--project', dir])).toBe(0);

    clearOutput();
    expect(await cli(['revoke', shown.entryId, '--project', dir])).toBe(0);
    expect(logs).toEqual([`${shown.entryId} had no approval.`]);
  });

  it('refuses to approve an automatic note by its identifier, and writes nothing', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [LEARNED] });
    const shown = approvableOf({ kind: 'note', note: LEARNED });

    expect(await cli(['approve', shown.entryId, '--project', dir, '--yes'])).toBe(1);
    expect(isApproved(dir, shown.entryId, shown.sha256)).toBe(false);
  });

  it('approving a manual note takes it off the not reviewed list, so a revoke before any start does not bring it back', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    const shown = approvableOf({ kind: 'note', note: NOTE });
    expect((await notReviewedItemsOf(dir, Date.now())).map(item => item.approvable.entryId)).toEqual([shown.entryId]);

    expect(await cli(['approve', shown.entryId, '--project', dir, '--yes'])).toBe(0);
    expect(await cli(['revoke', shown.entryId, '--project', dir])).toBe(0);

    expect(await notReviewedItemsOf(dir, Date.now())).toEqual([]);
  });

  it('a list that cannot be updated after an approval is reported, and the approval stays', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    const shown = approvableOf({ kind: 'note', note: NOTE });
    await notReviewedItemsOf(dir, Date.now());
    // The list becomes a directory, so reading it fails.
    rmSync(transitionStorePath(), { force: true });
    mkdirSync(transitionStorePath(), { recursive: true });

    expect(await cli(['approve', shown.entryId, '--project', dir, '--json', '--yes'])).toBe(1);

    expect(isApproved(dir, shown.entryId, shown.sha256)).toBe(true);
    expect(lastJson()).toMatchObject({ ok: false, approved: true, id: shown.entryId });
    expect(String(lastJson().error)).toContain('not reviewed list not updated');
  });

  it('approving a page does not create the not reviewed list, though a note waits on it', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    const page = createEntry(dir, { title: 'Deploy notes', body: 'Deploy runs on Thursday.' }).id;

    expect(await cli(['approve', page, '--project', dir, '--yes'])).toBe(0);

    expect(isApproved(dir, page, readEntry(dir, page)?.sha256 ?? '')).toBe(true);
    expect(existsSync(transitionStorePath())).toBe(false);
  });

  it('approving a note without OMC_MEMORY=1 writes no not reviewed list', async () => {
    const dir = gitProject();
    await saveMemory(dir, { customNotes: [NOTE] });
    const shown = approvableOf({ kind: 'note', note: NOTE });
    delete process.env.OMC_MEMORY;

    expect(await cli(['approve', shown.entryId, '--project', dir, '--yes'])).toBe(0);

    expect(isApproved(dir, shown.entryId, shown.sha256)).toBe(true);
    expect(existsSync(transitionStorePath())).toBe(false);
  });

  it('without OMC_MEMORY, an approval takes the entry off a stored list, so a revoke and a later start do not show it as not reviewed', async () => {
    const dir = gitProject();
    await saveMemory(dir, { customNotes: [NOTE] });
    const shown = approvableOf({ kind: 'note', note: NOTE });
    expect((await notReviewedItemsOf(dir, Date.now())).map(item => item.approvable.entryId)).toEqual([shown.entryId]);
    delete process.env.OMC_MEMORY;

    expect(await cli(['approve', shown.entryId, '--project', dir, '--yes'])).toBe(0);
    expect(await cli(['revoke', shown.entryId, '--project', dir])).toBe(0);

    process.env.OMC_MEMORY = '1';
    expect(await notReviewedItemsOf(dir, Date.now())).toEqual([]);
  });

  it('approving a page under OMC_MEMORY=1 takes its approval and exits 0, though the not reviewed list cannot be read', async () => {
    const dir = project();
    await saveMemory(dir, { customNotes: [NOTE] });
    const page = createEntry(dir, { title: 'Deploy notes', body: 'Deploy runs on Thursday.' }).id;
    mkdirSync(dirname(transitionStorePath()), { recursive: true });
    writeFileSync(transitionStorePath(), '{ not json');

    expect(await cli(['approve', page, '--project', dir, '--yes'])).toBe(0);

    expect(isApproved(dir, page, readEntry(dir, page)?.sha256 ?? '')).toBe(true);
    expect(errors).toEqual([]);
  });
});

describe('command names', () => {
  it('keeps the history command and adds only its own names', () => {
    const program = new Command();
    const memoryCmd = program.command('memory');
    memoryCmd.command('history <slug>').description('Show the stored versions of a wiki page');

    registerMemoryEntryCommands(memoryCmd);

    expect(memoryCmd.commands.map(command => command.name())).toEqual(['history', 'list', 'show', 'edit', 'undo', 'approve', 'revoke', 'review']);
  });
});

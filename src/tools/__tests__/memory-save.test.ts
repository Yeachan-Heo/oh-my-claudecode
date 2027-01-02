import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { type Approvable, approvableOf } from '../../features/memory/approvable.js';
import { approvalStorePath, approveEntry, isApproved, isGlobalApproved } from '../../features/memory/approvals.js';
import { recordUserRequest } from '../../features/memory/confirmation.js';
import { createEntry, listEntries, readEntry } from '../../features/memory/entries.js';
import { globalWikiOf } from '../../features/memory/global.js';
import { findSimilar, type SimilarEntry } from '../../features/memory/similar.js';
import { getMemoryPath } from '../../hooks/project-memory/storage.js';
import type { CustomNote, UserDirective } from '../../hooks/project-memory/types.js';
import { HISTORY_DIR, historyDirFor, readHistoryRows, sha256Hex } from '../../hooks/wiki/history.js';
import { lintWiki } from '../../hooks/wiki/lint.js';
import { getWikiDir, isPageFilename, readPage, SCHEMA_FILE, type WikiRoot } from '../../hooks/wiki/storage.js';
import { addBlacklistEntry } from '../../lib/memory-guard/blacklist.js';
import { clearWorktreeCache } from '../../lib/worktree-paths.js';
import { memoryEntryTool } from '../memory-entry.js';
import { memorySaveTool } from '../memory-save.js';
import { MEMORY_WRITE_RULE } from '../../../scripts/lib/memory-write-rule.mjs';

// Test doubles: the judgment of similar entries and the write refusal belong to other steps. The Claude Code note folder
// is a test folder. Everything else (entries, lock, consent, approval) is the real code.
const doubles = vi.hoisted(() => ({
  refusal: null as string | null,
  noteDir: '',
  note: { file: 'payment-policy.md', title: 'Payment policy' },
  /** When set, the next judgment returns this: what a caller judged before another write that the test makes first. */
  judged: null as SimilarEntry[] | null,
  /** When set, the next consent check runs it first: a change a test makes between the write and the approval. */
  onConsume: null as (() => void) | null,
  /** The sources the judgment reports as unreadable, as findSimilar adds them to its collector. */
  unavailable: [] as Array<'project-memory' | 'approvals' | 'notepad'>,
  /** When set, findSimilar is the real judgment: the rules, notes and notepad of the project are read from their files. */
  real: false,
}));

vi.mock('../../features/memory/write-gate.js', () => ({
  memoryWriteRefusal: () => doubles.refusal,
}));

vi.mock('../../features/memory/confirmation.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../features/memory/confirmation.js')>();
  return {
    ...actual,
    consumeUserRequest: (root: string, sessionId: string | undefined) => {
      const hook = doubles.onConsume;
      doubles.onConsume = null;
      hook?.();
      return actual.consumeUserRequest(root, sessionId);
    },
  };
});

vi.mock('../../../scripts/lib/native-memory-dir.mjs', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  nativeMemoryDir: () => doubles.noteDir,
}));

vi.mock('../../features/memory/similar.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../features/memory/similar.js')>();
  const entries = await import('../../features/memory/entries.js');
  const fs = await import('fs');
  const path = await import('path');
  const { sha256Hex: hash } = await import('../../hooks/wiki/history.js');
  // Similar means: the same first word of the title. Enough to drive the decisions of the tool.
  const firstWord = (text: string): string => (text.trim().split(/\s+/)[0] ?? '').toLowerCase();
  return {
    findSimilar: (
      project: WikiRoot,
      draft: { title: string; content: string },
      env?: NodeJS.ProcessEnv,
      unavailable?: Set<'project-memory' | 'approvals' | 'notepad'>,
    ) => {
      if (doubles.real) return actual.findSimilar(project, draft, env, unavailable);
      for (const name of doubles.unavailable) unavailable?.add(name);
      const judged = doubles.judged;
      if (judged !== null) {
        doubles.judged = null;
        return judged;
      }
      const head = firstWord(draft.title);
      const wiki = entries
        .listEntries(project)
        .filter(entry => entry.lifecycle === 'active' && firstWord(entry.title) === head)
        .map(entry => ({
          id: entry.id,
          source: 'wiki' as const,
          title: entry.title,
          revision: entry.revision,
          sha256: entry.sha256,
          reason: ['same first word'],
          origin: 'wiki',
          change: `omc memory edit ${entry.id}`,
          replaceable: true,
        }));
      const file = path.join(doubles.noteDir, doubles.note.file);
      const note = typeof project === 'string' && fs.existsSync(file) && firstWord(doubles.note.title) === head
        ? [{
            id: doubles.note.file,
            source: 'native' as const,
            title: doubles.note.title,
            revision: null,
            sha256: hash(fs.readFileSync(file, 'utf8').trim()),
            reason: ['same first word'],
            origin: file,
            change: 'memory_save replaces payment-policy.md',
            replaceable: true,
          }]
        : [];
      return [...wiki, ...note].slice(0, 3);
    },
  };
});

type ToolArgs = Parameters<typeof memorySaveTool.handler>[0];

interface SaveBody {
  status: 'saved' | 'needs_choice' | 'stale_preview';
  id?: string;
  path?: string;
  approved?: boolean;
  approval_error?: string;
  unchanged?: boolean;
  place?: string;
  content?: string;
  commands?: { approve: string; revoke: string };
  replaces?: { source: string; id: string } | null;
  /** The sources that could not be read; the judgment and the save went on without them */
  unavailable?: string[];
  /** Set when the entry went to the global library */
  scope?: 'global';
  /** The links the call made, one per linked id */
  links?: Array<{ to: string; rel: string; added: boolean }>;
  preview?: {
    place: string;
    title: string;
    unavailable?: string[];
    content: string;
    similar: Array<{
      id: string;
      source: string;
      /** The store the similar entry is in */
      scope: 'project' | 'global';
      title: string;
      revision: number | null;
      sha256: string;
      reason: string[];
    }>;
  };
}

interface Outcome {
  isError: boolean;
  text: string;
  body: SaveBody | null;
}

const SESSION = 'memory-save-session-1';
const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_MEMORY', 'OMC_STATE_DIR', 'OMC_WIKI_HISTORY', 'OMC_WIKI_GRAPH', 'OMC_MEMORY_GUARD', 'OMC_ONLY_TOOLS', 'CLAUDE_CODE_SESSION_ID'] as const;

let base: string;
let project: string;
let noteDir: string;
let originalCwd: string;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  originalCwd = process.cwd();
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-save-')));
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(base, 'omc-home');
  process.env.OMC_MEMORY = '1';
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_WIKI_HISTORY;
  delete process.env.OMC_MEMORY_GUARD;
  delete process.env.OMC_ONLY_TOOLS;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  project = join(base, 'project');
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  // The project is the working directory: memory_save trusts the process directory as the repository root.
  process.chdir(project);
  noteDir = join(base, 'claude-memory');
  mkdirSync(noteDir, { recursive: true });
  doubles.noteDir = noteDir;
  doubles.refusal = null;
  doubles.judged = null;
  doubles.onConsume = null;
  doubles.unavailable = [];
  clearWorktreeCache();
  // Only Date is faked: the tests name days in January 2027 and do not depend on the real date.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 15, 12));
});

afterEach(() => {
  // Leave the project directory before it is removed: Windows cannot remove the current directory.
  process.chdir(originalCwd);
  clearWorktreeCache();
  vi.useRealTimers();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  doubles.refusal = null;
  doubles.judged = null;
  doubles.onConsume = null;
  doubles.noteDir = '';
  rmSync(base, { recursive: true, force: true });
});

async function call(args: Omit<ToolArgs, 'workingDirectory'>): Promise<Outcome> {
  const reply = await memorySaveTool.handler({ workingDirectory: project, ...args });
  const text = reply.content[0]?.text ?? '';
  const isError = reply.isError === true;
  return { isError, text, body: isError ? null : (JSON.parse(text) as SaveBody) };
}

/** The .md files of the wiki of the project, sorted, index.md and log.md included; none before the wiki directory exists. A refused or stale call must leave this list as it was. */
function wikiFiles(): string[] {
  const dir = join(project, '.omc', 'wiki');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => name.endsWith('.md')).sort();
}

function writeNote(text: string): void {
  writeFileSync(join(noteDir, doubles.note.file), text);
}

/** Records the remember request of the session for the project: the next save of the session may approve its entry. */
function rememberSession(): void {
  process.env.CLAUDE_CODE_SESSION_ID = SESSION;
  expect(recordUserRequest(project, SESSION, 'remember: test request')).toBe(true);
}

/** Gives a page the recall approval in its frontmatter: the hook shows the summary, and the page file changes. */
function markRecall(path: string, summary: string): void {
  const text = readFileSync(path, 'utf-8');
  writeFileSync(path, text.replace('\n---\n', `\nrecall: true\nrecall_summary: "${summary}"\n---\n`));
}

describe('memory_save entry fields', () => {
  /** The entry a saved outcome names, read back from the project. */
  function savedEntry(outcome: Outcome) {
    const id = outcome.body?.id;
    if (id === undefined) throw new Error(outcome.text);
    const entry = readEntry(project, id);
    if (entry === null) throw new Error(`${id} does not read back`);
    return entry;
  }

  it('saves the type as one tag, with the tags, aliases, source, confidence and moved note', async () => {
    const outcome = await call({
      title: 'Cache TTL',
      content: 'Use 30 seconds.',
      type: 'decision',
      tags: ['cache'],
      aliases: ['TTL rule'],
      source: 'session-7',
      confidence: 'high',
      movedFromNote: 'note:2',
      decided_at: '2027-01-10',
    });

    expect(outcome.isError).toBe(false);
    expect(savedEntry(outcome)).toMatchObject({
      tags: ['type:decision', 'cache'],
      aliases: ['TTL rule'],
      sources: ['session-7', 'moved-note:note:2'],
      confidence: 'high',
      movedFromNote: 'note:2',
    });
  });

  it('an episode is four named parts of the text, and its type is episode', async () => {
    const outcome = await call({
      title: 'Cache miss after deploy',
      episode_situation: 'The deploy cleared the cache',
      episode_action: 'Warmed it by hand',
      episode_outcome: 'Latency back in five minutes',
      episode_preemptive: 'Warm the cache in the deploy script',
      decided_at: '2027-01-10',
    });

    expect(outcome.isError).toBe(false);
    const entry = savedEntry(outcome);
    expect(entry.tags).toEqual(['type:episode']);
    expect(entry.content).toContain('## Situation\n\nThe deploy cleared the cache');
    expect(entry.content).toContain('## Action\n\nWarmed it by hand');
    expect(entry.content).toContain('## Outcome\n\nLatency back in five minutes');
    expect(entry.content).toContain('## Preemptive\n\nWarm the cache in the deploy script');
  });

  it('an episode needs all four parts, and is not given with content; content is needed without one', async () => {
    const before = wikiFiles();
    const partial = await call({ title: 'Cache TTL', episode_situation: 'The deploy cleared the cache' });
    expect(partial.isError).toBe(true);
    expect(partial.text).toContain('an episode needs all four parts');

    const both = await call({
      title: 'Cache TTL',
      content: 'Use 30 seconds.',
      episode_situation: 'a',
      episode_action: 'b',
      episode_outcome: 'c',
      episode_preemptive: 'd',
    });
    expect(both.isError).toBe(true);
    expect(both.text).toContain('not both');

    const none = await call({ title: 'Cache TTL' });
    expect(none.isError).toBe(true);
    expect(none.text).toContain('needs content');
    expect(wikiFiles()).toEqual(before);
  });

  it('refuses an unknown field by its name, a type among the tags, and a type that is not a word, and writes nothing', async () => {
    const before = wikiFiles();

    const unknown = await call({ title: 'Cache TTL', content: 'Use 30 seconds.', tag: 'cache' } as never);
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('unknown field "tag"');

    const typed = await call({ title: 'Cache TTL', content: 'Use 30 seconds.', tags: ['type:decision'] });
    expect(typed.isError).toBe(true);
    expect(typed.text).toContain('set with type');

    const badType = await call({ title: 'Cache TTL', content: 'Use 30 seconds.', type: 'Decision!' });
    expect(badType.isError).toBe(true);
    expect(badType.text).toContain('type');

    expect(wikiFiles()).toEqual(before);
  });

  it('an identical active entry is not written again, and a save that names new fields for it is refused', async () => {
    createEntry(project, { title: 'Cache TTL', body: 'Use 30 seconds.', decidedOn: '2027-01-10' });
    const before = wikiFiles();

    const outcome = await call({ title: 'Cache TTL', content: 'Use 30 seconds.', type: 'decision' });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('change its fields with memory_entry edit');
    expect(wikiFiles()).toEqual(before);
  });

  it('a replacement under the same title keeps the type and the tags it leaves out', async () => {
    const old = createEntry(project, { title: 'Cache TTL', body: 'Use 30 seconds.', tags: ['type:decision', 'cache'], decidedOn: '2027-01-01' });

    const replaced = await call({
      title: 'Cache TTL',
      content: 'Use 60 seconds.',
      replaces: old.id,
      expected_revision: 1,
      decided_at: '2027-01-12',
    });

    expect(replaced.isError).toBe(false);
    expect(replaced.body?.status).toBe('saved');
    expect(readEntry(project, old.id)).toMatchObject({ revision: 2, tags: ['type:decision', 'cache'] });
  });
});

describe('memory_save', () => {
  it('the tool description opens with the one memory write rule', () => {
    expect(memorySaveTool.description.startsWith(MEMORY_WRITE_RULE)).toBe(true);
  });

  it('a preview writes nothing and lists the similar entry with its revision and hash', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    const before = wikiFiles();

    const outcome = await call({ title: 'Payment fees', content: '2 percent late fee', preview: true });

    expect(outcome.isError).toBe(false);
    expect(outcome.body?.status).toBe('needs_choice');
    expect(outcome.body?.preview?.place).toBe(join(project, '.omc', 'wiki'));
    expect(outcome.body?.preview?.similar).toEqual([
      expect.objectContaining({ id: old.id, source: 'wiki', revision: 1, sha256: readEntry(project, old.id)?.sha256 }),
    ]);
    expect(wikiFiles()).toEqual(before);
  });

  it('a preview works while memory writes are refused, and a save is refused with the reason and writes nothing', async () => {
    createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    const before = wikiFiles();
    doubles.refusal = 'Memory writes are off in this session. Turn them on to save again.';

    const preview = await call({ title: 'Payment fees', content: '2 percent', preview: true });
    expect(preview.isError).toBe(false);
    expect(preview.body?.status).toBe('needs_choice');

    const save = await call({ title: 'Payment fees', content: '2 percent', keep_both: true });
    expect(save.isError).toBe(true);
    expect(save.text).toBe(doubles.refusal);
    expect(wikiFiles()).toEqual(before);
  });

  it('a similar entry stops a save that names neither replaces nor keep_both', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    const before = wikiFiles();

    const outcome = await call({ title: 'Payment fees', content: '2 percent late fee' });

    expect(outcome.body?.status).toBe('needs_choice');
    expect(outcome.body?.preview?.similar.map(entry => entry.id)).toEqual([old.id]);
    expect(wikiFiles()).toEqual(before);
    expect(readEntry(project, old.id)?.lifecycle).toBe('active');
  });

  it('keep_both saves the new entry next to the similar one, and neither is replaced', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });

    const outcome = await call({ title: 'Payment fees', content: '2 percent late fee', keep_both: true, decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', replaces: null, approved: false });
    const active = listEntries(project).filter(entry => entry.lifecycle === 'active').map(entry => entry.id);
    expect(active).toEqual([old.id, outcome.body?.id].sort());
  });

  it('replaces with the revision the preview showed supersedes the old entry on the decision day', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });

    const outcome = await call({
      title: 'Payment terms revised',
      content: 'Net 30',
      decided_at: '2027-01-15',
      replaces: old.id,
      expected_revision: 1,
    });

    expect(outcome.body).toMatchObject({ status: 'saved', replaces: { source: 'wiki', id: old.id } });
    const newId = outcome.body?.id ?? '';
    expect(readEntry(project, old.id)).toMatchObject({ lifecycle: 'superseded', validUntil: '2027-01-15', supersededBy: newId });
    expect(readEntry(project, newId)).toMatchObject({ lifecycle: 'active', validFrom: '2027-01-15', supersedes: [old.id] });
  });

  it('a revision the preview did not show writes nothing and returns a new preview', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    const before = wikiFiles();

    const outcome = await call({
      title: 'Payment terms revised',
      content: 'Net 30',
      decided_at: '2027-01-15',
      replaces: old.id,
      expected_revision: 7,
    });

    expect(outcome.body?.status).toBe('stale_preview');
    expect(outcome.body?.preview?.similar).toEqual([expect.objectContaining({ id: old.id, revision: 1 })]);
    expect(wikiFiles()).toEqual(before);
    expect(readEntry(project, old.id)).toMatchObject({ lifecycle: 'active', revision: 1 });
  });

  it('replaces an id that is not similar any more writes nothing and returns a new preview', async () => {
    createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    const before = wikiFiles();

    const outcome = await call({
      title: 'Payment terms revised',
      content: 'Net 30',
      decided_at: '2027-01-15',
      replaces: 'no-such-entry.md',
      expected_revision: 1,
    });

    expect(outcome.body?.status).toBe('stale_preview');
    expect(wikiFiles()).toEqual(before);
  });

  it('two saves of the same text write one entry, and the second one comes back unchanged', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    const shown = await call({ title: 'Payment terms revised', content: 'Net 30', preview: true });
    expect(shown.body?.preview?.similar[0]).toMatchObject({ id: old.id, revision: 1 });
    const args = {
      title: 'Payment terms revised',
      content: 'Net 30',
      decided_at: '2027-01-15',
      replaces: old.id,
      expected_revision: 1,
    };

    // Two processes act on one preview: the first writes, the second finds the same text already active and writes nothing.
    const first = await call(args);
    const second = await call(args);

    expect(first.body?.status).toBe('saved');
    expect(second.body).toMatchObject({ status: 'saved', id: first.body?.id, unchanged: true });
    expect(wikiFiles().filter(isPageFilename)).toHaveLength(2);
    expect(listEntries(project).filter(entry => entry.lifecycle === 'active')).toHaveLength(1);
  });

  it('a save judged before another save replaced the same wiki entry returns stale_preview and writes nothing more', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    // Both callers judge the entry before either of them writes.
    const judged = findSimilar(project, { title: 'Payment terms revised', content: 'Net 30' });
    const first = await call({
      title: 'Payment terms revised',
      content: 'Net 30',
      decided_at: '2027-01-15',
      replaces: old.id,
      expected_revision: 1,
    });
    expect(first.body).toMatchObject({ status: 'saved', replaces: { source: 'wiki', id: old.id } });
    const before = wikiFiles();

    doubles.judged = judged;
    const second = await call({
      title: 'Payment terms by sales',
      content: 'Net 45',
      decided_at: '2027-01-15',
      replaces: old.id,
      expected_revision: 1,
    });

    expect(second.isError).toBe(false);
    expect(second.body?.status).toBe('stale_preview');
    expect(second.body?.preview?.similar.map(entry => entry.id)).toEqual([first.body?.id]);
    expect(wikiFiles()).toEqual(before);
    expect(readEntry(project, old.id)).toMatchObject({ lifecycle: 'superseded', supersededBy: first.body?.id });
  });

  it('replaces together with keep_both is refused and writes nothing', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    const before = wikiFiles();

    const outcome = await call({
      title: 'Payment terms revised',
      content: 'Net 30',
      replaces: old.id,
      expected_revision: 1,
      keep_both: true,
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('not both');
    expect(wikiFiles()).toEqual(before);
  });

  it('a same-title replacement after a preview saves a new version of the same entry and keeps the old one in the history', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    const shown = await call({ title: 'Payment terms', content: 'Net 30', preview: true });
    expect(shown.body?.status).toBe('needs_choice');
    const previewed = shown.body?.preview?.similar[0];
    expect(previewed).toMatchObject({ id: old.id, revision: 1 });

    const outcome = await call({
      title: 'Payment terms',
      content: 'Net 30',
      decided_at: '2027-01-15',
      evidence: 'Signed by finance on 2027-01-15',
      replaces: old.id,
      expected_revision: 1,
      expected_sha256: previewed?.sha256,
    });

    expect(outcome.body).toMatchObject({ status: 'saved', id: old.id, replaces: { source: 'wiki', id: old.id } });
    expect(readEntry(project, old.id)).toMatchObject({
      lifecycle: 'active',
      revision: 2,
      validFrom: '2027-01-15',
      evidence: 'Signed by finance on 2027-01-15',
      content: expect.stringContaining('Net 30'),
    });
    const wiki = getWikiDir(project);
    expect(readHistoryRows(wiki, old.id)).toMatchObject([{ revision: 1, op: 'edit' }]);
    expect(readFileSync(join(historyDirFor(wiki, old.id), '1.md'), 'utf-8')).toContain('Net 14');
    expect(listEntries(project).filter(entry => entry.lifecycle === 'active').map(entry => entry.id)).toEqual([old.id]);
  });

  it('a same-title save judged before another save changed the entry returns stale_preview and keeps the first version', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    // Both callers judge the entry before either of them writes.
    const judged = findSimilar(project, { title: 'Payment terms', content: 'Net 30' });
    const first = await call({
      title: 'Payment terms',
      content: 'Net 30',
      decided_at: '2027-01-15',
      replaces: old.id,
      expected_revision: 1,
    });
    expect(first.body).toMatchObject({ status: 'saved', id: old.id });

    doubles.judged = judged;
    const second = await call({
      title: 'Payment terms',
      content: 'Net 45',
      decided_at: '2027-01-15',
      replaces: old.id,
      expected_revision: 1,
    });

    expect(second.isError).toBe(false);
    expect(second.body?.status).toBe('stale_preview');
    expect(second.body?.preview?.similar).toEqual([expect.objectContaining({ id: old.id, revision: 2 })]);
    expect(readEntry(project, old.id)).toMatchObject({ revision: 2, content: expect.stringContaining('Net 30') });
  });

  it('a same-title save whose file changed by hand after it was judged writes nothing and returns stale_preview', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    const judged = findSimilar(project, { title: 'Payment terms', content: 'Net 30' });
    const path = readEntry(project, old.id)?.path ?? '';
    // The revision in the frontmatter stays 1: only the bytes changed, so the hash is what catches it.
    writeFileSync(path, readFileSync(path, 'utf-8').replace('Net 14', 'Net 15'));

    doubles.judged = judged;
    const outcome = await call({
      title: 'Payment terms',
      content: 'Net 30',
      decided_at: '2027-01-15',
      replaces: old.id,
      expected_revision: 1,
    });

    expect(outcome.body?.status).toBe('stale_preview');
    expect(readEntry(project, old.id)).toMatchObject({ revision: 1, content: expect.stringContaining('Net 15') });
    expect(readEntry(project, old.id)?.content).not.toContain('Net 30');
  });

  it('a blank title is refused and writes nothing', async () => {
    const before = wikiFiles();

    const outcome = await call({ title: '   ', content: 'Net 14' });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('an entry needs a title');
    expect(wikiFiles()).toEqual(before);
  });

  it('a Claude Code note replaced by a name and hash is recorded by path and hash, and the note is not changed', async () => {
    writeNote('Refunds go to the card.\n');
    const noteHash = sha256Hex('Refunds go to the card.');
    const shown = await call({ title: 'Payment policy update', content: 'Refunds go to the original card.', preview: true });
    expect(shown.body?.preview?.similar).toEqual([expect.objectContaining({ id: doubles.note.file, source: 'native', revision: null, sha256: noteHash })]);

    const outcome = await call({
      title: 'Payment refunds',
      content: 'Refunds go to the original card.',
      decided_at: '2027-01-15',
      replaces: doubles.note.file,
      expected_sha256: noteHash,
    });

    expect(outcome.body).toMatchObject({ status: 'saved', replaces: { source: 'native', id: doubles.note.file } });
    const saved = readEntry(project, outcome.body?.id ?? '');
    expect(saved?.replacedNote).toEqual({ path: join(noteDir, doubles.note.file), sha256: noteHash });
    expect(readFileSync(join(noteDir, doubles.note.file), 'utf8')).toBe('Refunds go to the card.\n');
  });

  it('an identical active entry does not retire a Claude Code note by withdrawing it, and names the command that changes the note', async () => {
    createEntry(project, { title: 'Payment plan', body: 'Net 14', decidedOn: '2027-01-10' });
    writeNote('Refunds go to the card.\n');
    const before = wikiFiles();

    const outcome = await call({
      title: 'Payment plan',
      content: 'Net 14',
      decided_at: '2027-01-15',
      replaces: doubles.note.file,
      expected_sha256: sha256Hex('Refunds go to the card.'),
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain(`To retire ${doubles.note.file} too, change it with memory_save replaces payment-policy.md`);
    expect(outcome.text).not.toContain('withdraw');
    expect(readFileSync(join(noteDir, doubles.note.file), 'utf8')).toBe('Refunds go to the card.\n');
    expect(wikiFiles()).toEqual(before);
  });

  it('a note changed after the preview writes nothing and returns a new preview with its new hash', async () => {
    writeNote('Refunds go to the card.\n');
    const oldHash = sha256Hex('Refunds go to the card.');
    const before = wikiFiles();
    writeNote('Refunds go to the card within 30 days.\n');

    const outcome = await call({
      title: 'Payment refunds',
      content: 'Refunds go to the original card.',
      decided_at: '2027-01-15',
      replaces: doubles.note.file,
      expected_sha256: oldHash,
    });

    expect(outcome.body?.status).toBe('stale_preview');
    expect(outcome.body?.preview?.similar).toEqual([
      expect.objectContaining({ id: doubles.note.file, source: 'native', sha256: sha256Hex('Refunds go to the card within 30 days.') }),
    ]);
    expect(wikiFiles()).toEqual(before);
  });

  it('a note judged before another save replaced it returns stale_preview, also under the same title', async () => {
    writeNote('Refunds go to the card.\n');
    const noteHash = sha256Hex('Refunds go to the card.');
    const content = 'Refunds go to the original card.';
    // Both callers judge the note before either of them writes.
    const judged = findSimilar(project, { title: 'Payment policy', content });
    const first = await call({
      title: 'Payment policy',
      content,
      decided_at: '2027-01-15',
      replaces: doubles.note.file,
      expected_sha256: noteHash,
    });
    expect(first.body).toMatchObject({ status: 'saved', replaces: { source: 'native', id: doubles.note.file } });
    const before = wikiFiles();

    doubles.judged = judged;
    const second = await call({
      title: 'Payment policy',
      content,
      decided_at: '2027-01-15',
      replaces: doubles.note.file,
      expected_sha256: noteHash,
    });

    expect(second.isError).toBe(false);
    expect(second.body?.status).toBe('stale_preview');
    expect(wikiFiles()).toEqual(before);
  });

  it('a note that an active entry already replaced is refused under the lock, so a second save writes nothing', async () => {
    writeNote('Refunds go to the card.\n');
    const noteHash = sha256Hex('Refunds go to the card.');
    const args = {
      title: 'Payment refunds',
      content: 'Refunds go to the original card.',
      decided_at: '2027-01-15',
      replaces: doubles.note.file,
      expected_sha256: noteHash,
    };
    const first = await call(args);
    const before = wikiFiles();

    const second = await call({ ...args, title: 'Payment refunds again' });

    expect(first.body?.status).toBe('saved');
    expect(second.body?.status).toBe('stale_preview');
    expect(wikiFiles()).toEqual(before);
  });

  it('the remember request of the session approves the saved entry', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = SESSION;
    expect(recordUserRequest(project, SESSION, 'remember: payments are net 14')).toBe(true);

    const outcome = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', approved: true });
    const id = outcome.body?.id ?? '';
    expect(isApproved(project, id, readEntry(project, id)?.sha256 ?? '')).toBe(true);
  });

  it('without a remember request the saved entry waits for approval', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = SESSION;

    const outcome = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', approved: false });
    const id = outcome.body?.id ?? '';
    expect(isApproved(project, id, readEntry(project, id)?.sha256 ?? '')).toBe(false);
  });

  it('a text with CRLF line ends is approved as the LF text that was written', async () => {
    rememberSession();

    const outcome = await call({ title: 'Payment terms', content: 'Net 14\r\nPaid monthly\r\n', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', approved: true, content: 'Net 14\nPaid monthly\n' });
  });

  it('an identical entry that is already approved comes back approved, and the remember request stays for the next save', async () => {
    rememberSession();
    const first = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-10' });
    expect(first.body).toMatchObject({ status: 'saved', approved: true });
    rememberSession();

    const again = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-15' });
    expect(again.body).toMatchObject({ status: 'saved', unchanged: true, approved: true });

    const other = await call({ title: 'Invoices', content: 'Net 30', decided_at: '2027-01-15' });
    expect(other.body).toMatchObject({ status: 'saved', approved: true });
  });

  it('an identical entry with a recall summary the user has not seen is not approved, and the remember request stays', async () => {
    const first = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-10' });
    markRecall(readEntry(project, first.body?.id ?? '')?.path ?? '', 'Pay by card');
    rememberSession();

    const again = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-15' });
    expect(again.body).toMatchObject({ status: 'saved', unchanged: true, approved: false });

    const other = await call({ title: 'Invoices', content: 'Net 30', decided_at: '2027-01-15' });
    expect(other.body).toMatchObject({ status: 'saved', approved: true });
  });

  it('an identical entry the user approved as it is stays approved when its recall summary differs from the text', async () => {
    const first = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-10' });
    const id = first.body?.id ?? '';
    markRecall(readEntry(project, id)?.path ?? '', 'Pay by card');
    approveEntry(project, id, readEntry(project, id)?.sha256 ?? '');
    expect(readEntry(project, id)?.recallSummary).toBe('Pay by card');
    rememberSession();

    const again = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-15' });
    expect(again.body).toMatchObject({ status: 'saved', unchanged: true, approved: true });

    const other = await call({ title: 'Invoices', content: 'Net 30', decided_at: '2027-01-15' });
    expect(other.body).toMatchObject({ status: 'saved', approved: true });
  });

  it('a same-title replacement clears the recall approval of the replaced page', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    markRecall(readEntry(project, old.id)?.path ?? '', 'Pay by card');
    const shown = await call({ title: 'Payment terms', content: 'Net 30', preview: true });
    const previewed = shown.body?.preview?.similar[0];

    const outcome = await call({
      title: 'Payment terms',
      content: 'Net 30',
      decided_at: '2027-01-15',
      replaces: old.id,
      expected_revision: 1,
      expected_sha256: previewed?.sha256,
    });

    expect(outcome.body).toMatchObject({ status: 'saved', id: old.id });
    const stored = readEntry(project, old.id);
    expect(stored?.recallSummary).toBeUndefined();
    expect(readFileSync(stored?.path ?? '', 'utf-8')).not.toContain('recall');
  });

  it('a page changed between the write and the approval is not approved', async () => {
    rememberSession();
    doubles.onConsume = () => {
      const page = listEntries(project).find(entry => entry.content.includes('Net 14'));
      if (page !== undefined) writeFileSync(page.path, readFileSync(page.path, 'utf-8').replace('Net 14', 'Net 15'));
    };

    const outcome = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', approved: false });
    const id = outcome.body?.id ?? '';
    expect(readEntry(project, id)?.content).toContain('Net 15');
    expect(isApproved(project, id, readEntry(project, id)?.sha256 ?? '')).toBe(false);
  });

  it('a similar entry of the library is marked with its store, so the same title in both stores is two entries', async () => {
    createEntry(globalWikiOf(project), { title: 'Payment terms', body: 'Net 30', decidedOn: '2027-01-10' });
    createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });

    const shown = await call({ title: 'Payment terms revised', content: 'Net 45', preview: true });

    expect(shown.body?.preview?.similar.map(entry => entry.scope)).toEqual(['project', 'global']);
  });

  it('replaces an active entry while the same text is already active under another entry, and writes nothing', async () => {
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    const same = createEntry(project, { title: 'Payment fees', body: 'Net 30', decidedOn: '2027-01-10' });
    const before = wikiFiles();

    const outcome = await call({
      title: 'Payment fees',
      content: 'Net 30',
      decided_at: '2027-01-15',
      replaces: old.id,
      expected_revision: 1,
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain(same.id);
    expect(outcome.text).toContain('memory_entry (action withdraw)');
    expect(wikiFiles()).toEqual(before);
    expect(readEntry(project, old.id)).toMatchObject({ lifecycle: 'active' });
  });

  it('a project entry superseded under a new title is not active, even when the library holds an entry with the same id', async () => {
    const library = createEntry(globalWikiOf(project), { title: 'Payment terms', body: 'Net 30', decidedOn: '2027-01-10' });
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    expect(library.id).toBe(old.id);
    const args = { title: 'Payment fees', content: 'Net 30', decided_at: '2027-01-15', replaces: old.id, expected_revision: 1 };

    const first = await call(args);
    expect(first.body).toMatchObject({ status: 'saved', replaces: { source: 'wiki', id: old.id } });
    expect(readEntry(project, old.id)?.lifecycle).toBe('superseded');

    const again = await call(args);

    expect(again.isError).toBe(false);
    expect(again.body).toMatchObject({ status: 'saved', id: first.body?.id, unchanged: true });
  });
});

describe('memory_save mirrors a file of the project', () => {
  let file: string;

  beforeEach(() => {
    mkdirSync(join(project, 'docs'), { recursive: true });
    file = join(project, 'docs', 'payment-spec.md');
    writeFileSync(file, 'Refunds go to the card.\n');
  });

  it('a save with mirrors keeps the file as a mirror source, and show reports whether the file is there', async () => {
    const outcome = await call({ title: 'Payment spec', content: 'Refunds go to the card.', decided_at: '2027-01-15', mirrors: file });

    expect(outcome.body).toMatchObject({ status: 'saved' });
    const id = outcome.body?.id ?? '';
    expect(readEntry(project, id)?.sources).toEqual([`mirror:${file}`]);

    const shown = await memoryEntryTool.handler({ action: 'show', id, workingDirectory: project });
    expect(shown.content[0]?.text).toContain(`mirror: ${file} (present)`);

    // The file is removed: the entry stays, and show says the file is missing.
    rmSync(file);
    const gone = await memoryEntryTool.handler({ action: 'show', id, workingDirectory: project });
    expect(gone.content[0]?.text).toContain(`mirror: ${file} (missing)`);
  });

  it('a save with mirrors is refused for a file outside the project, a file that is not there, or a link, and writes nothing', async () => {
    const before = wikiFiles();
    const outside = join(base, 'outside.md');
    writeFileSync(outside, 'Refunds go to the card.\n');

    const outsideOutcome = await call({ title: 'Payment spec', content: 'Refunds go to the card.', decided_at: '2027-01-15', mirrors: outside });
    expect(outsideOutcome.isError).toBe(true);
    expect(outsideOutcome.text).toContain('outside the project directory');

    const missing = await call({
      title: 'Payment spec',
      content: 'Refunds go to the card.',
      decided_at: '2027-01-15',
      mirrors: join(project, 'docs', 'gone.md'),
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('does not exist');

    expect(wikiFiles()).toEqual(before);
  });

  it.skipIf(process.platform === 'win32')('a save with mirrors is refused for a link to the file, and the link is not followed', async () => {
    const before = wikiFiles();
    const link = join(project, 'docs', 'link.md');
    symlinkSync(file, link);

    const outcome = await call({ title: 'Payment spec', content: 'Refunds go to the card.', decided_at: '2027-01-15', mirrors: link });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('links are not followed');
    expect(wikiFiles()).toEqual(before);
  });

  it('a source that names a mirror is refused, because a mirror is given as mirrors', async () => {
    const before = wikiFiles();

    const outcome = await call({ title: 'Payment spec', content: 'Refunds go to the card.', decided_at: '2027-01-15', source: `mirror:${file}` });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('given as mirrors');
    expect(wikiFiles()).toEqual(before);
  });
});

describe('memory_save after a stale preview, and with wiki history off', () => {
  it('a retry with the revision of a fresh preview saves under the same id', async () => {
    const old = createEntry(project, { title: 'Cache TTL', body: 'Use 30 seconds.', decidedOn: '2027-01-10' });

    const stale = await call({ title: 'Cache TTL', content: 'Use 60 seconds.', decided_at: '2027-01-12', replaces: old.id, expected_revision: 7 });
    expect(stale.body?.status).toBe('stale_preview');

    const shown = await call({ title: 'Cache TTL', content: 'Use 60 seconds.', decided_at: '2027-01-12', preview: true });
    const fresh = shown.body?.preview?.similar.find(item => item.id === old.id)?.revision ?? -1;
    expect(fresh).toBe(1);

    const retried = await call({
      title: 'Cache TTL',
      content: 'Use 60 seconds.',
      decided_at: '2027-01-12',
      replaces: old.id,
      expected_revision: fresh,
    });
    expect(retried.body).toMatchObject({ status: 'saved', id: old.id, replaces: { source: 'wiki', id: old.id } });
    expect(readEntry(project, old.id)).toMatchObject({ revision: 2 });
  });

  it('with OMC_WIKI_HISTORY=0 a replacement fails with the history reason, and the page stays as it was', async () => {
    const old = createEntry(project, { title: 'Cache TTL', body: 'Use 30 seconds.', decidedOn: '2027-01-10' });
    const bytes = readFileSync(old.path, 'utf-8');
    process.env.OMC_WIKI_HISTORY = '0';

    const outcome = await call({
      title: 'Cache TTL',
      content: 'Use 60 seconds.',
      decided_at: '2027-01-12',
      replaces: old.id,
      expected_revision: 1,
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('OMC_WIKI_HISTORY=1');
    expect(readFileSync(old.path, 'utf-8')).toBe(bytes);
    expect(readEntry(project, old.id)).toMatchObject({ revision: 1, lifecycle: 'active' });
  });
});

describe('memory_save to the global library', () => {
  let library: string;

  beforeEach(() => {
    library = join(base, 'omc-home', 'global-memory', 'wiki');
  });

  /** The .md files of a wiki directory, sorted, index.md and log.md included; none when the directory does not exist. */
  function pagesIn(dir: string): string[] {
    return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.md')).sort() : [];
  }

  /** Records the remember request of this session for the project: the next save of the session is approved once. */
  function rememberRequest(): void {
    process.env.CLAUDE_CODE_SESSION_ID = SESSION;
    expect(recordUserRequest(project, SESSION, 'remember: test request')).toBe(true);
  }

  it('without scope a save goes to the project and the library stays empty', async () => {
    const outcome = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved' });
    expect(outcome.body?.scope).toBeUndefined();
    expect(wikiFiles().filter(isPageFilename)).toHaveLength(1);
    expect(pagesIn(library)).toEqual([]);
  });

  it('a global save is written to the library at once, and without a remember request it waits for approval', async () => {
    const outcome = await call({ title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15', scope: 'global' });

    const id = outcome.body?.id ?? '';
    expect(outcome.body).toMatchObject({
      status: 'saved',
      approved: false,
      unchanged: false,
      scope: 'global',
      place: library,
      content: 'Net 14',
      commands: { approve: `omc memory approve ${id} --global`, revoke: `omc memory revoke ${id} --global` },
    });
    expect(pagesIn(library).filter(isPageFilename)).toEqual([id]);
    expect(existsSync(join(project, '.omc'))).toBe(false);
  });

  it('with the remember request of the session a global save is approved in the library', async () => {
    rememberRequest();

    const outcome = await call({ title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15', scope: 'global' });

    const id = outcome.body?.id ?? '';
    expect(outcome.body).toMatchObject({ status: 'saved', approved: true, scope: 'global' });
    expect(isGlobalApproved(id, readEntry(globalWikiOf(project), id)?.sha256 ?? '')).toBe(true);
  });

  it('one remember request approves one save: a second save of the session waits for approval', async () => {
    rememberRequest();

    const first = await call({ title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15', scope: 'global' });
    const second = await call({ title: 'Invoice terms', content: 'Net 30', decided_at: '2027-01-15', scope: 'global' });

    expect(first.body).toMatchObject({ status: 'saved', approved: true });
    expect(second.body).toMatchObject({ status: 'saved', approved: false });
  });

  it('a similar entry gives needs_choice and does not spend the remember request', async () => {
    rememberRequest();
    const old = createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });

    const shown = await call({ title: 'Payment fees', content: '2 percent late fee', decided_at: '2027-01-15' });
    expect(shown.body?.status).toBe('needs_choice');
    expect(shown.body?.preview?.similar.map(entry => entry.id)).toEqual([old.id]);

    const kept = await call({ title: 'Payment fees', content: '2 percent late fee', decided_at: '2027-01-15', keep_both: true });
    expect(kept.body).toMatchObject({ status: 'saved', approved: true });
  });

  it('an identical active entry is not written again and comes back as unchanged', async () => {
    const first = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-10' });
    const before = wikiFiles();

    const again = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-15' });

    expect(again.body).toMatchObject({ status: 'saved', id: first.body?.id, unchanged: true, replaces: null });
    expect(wikiFiles()).toEqual(before);
  });

  it('an identical active entry does not retire a wiki page of the project silently, and names the withdraw command', async () => {
    createEntry(project, { title: 'Payment terms', body: 'Net 14', decidedOn: '2027-01-10' });
    const old = createEntry(project, { title: 'Payment fees', body: 'Net 30', decidedOn: '2027-01-10' });
    const before = wikiFiles();

    const outcome = await call({
      title: 'Payment terms',
      content: 'Net 14',
      decided_at: '2027-01-15',
      replaces: old.id,
      expected_revision: 1,
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain(`To retire ${old.id} too, withdraw it with memory_entry (action withdraw)`);
    expect(outcome.text).not.toContain('scope global');
    expect(readEntry(project, old.id)).toMatchObject({ lifecycle: 'active' });
    expect(wikiFiles()).toEqual(before);
  });

  it('a damaged approval store after the write keeps the entry and reports the approval error', async () => {
    rememberRequest();
    mkdirSync(dirname(approvalStorePath()), { recursive: true });
    writeFileSync(approvalStorePath(), '{ not json');

    const outcome = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.isError).toBe(false);
    expect(outcome.body).toMatchObject({ status: 'saved', approved: false });
    expect(outcome.body?.approval_error).toContain('damaged');
    expect(wikiFiles().filter(isPageFilename)).toHaveLength(1);
  });

  it('OMC_ONLY_TOOLS=memory makes a save without scope go to the library', async () => {
    process.env.OMC_ONLY_TOOLS = 'memory';

    const outcome = await call({ title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', scope: 'global' });
    expect(pagesIn(library).filter(isPageFilename)).toHaveLength(1);
    expect(wikiFiles()).toEqual([]);
  });

  it('a directory with no project saves without scope to the library, and scope project is refused there', async () => {
    const home = join(base, 'home');

    const reply = await memorySaveTool.handler({ workingDirectory: home, title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });
    const projectReply = await memorySaveTool.handler({ workingDirectory: home, title: 'Invoices', content: 'Net 14', scope: 'project' });

    expect(reply.isError).toBeUndefined();
    expect(JSON.parse(reply.content[0]?.text ?? '')).toMatchObject({ status: 'saved', scope: 'global' });
    expect(pagesIn(library).filter(isPageFilename)).toHaveLength(1);
    expect(projectReply.isError).toBe(true);
    expect(projectReply.content[0]?.text).toContain('scope project needs a project');
    expect(pagesIn(library).filter(isPageFilename)).toHaveLength(1);
    expect(existsSync(join(home, '.omc'))).toBe(false);
  });

  it('a global save spends the remember request, so a project save after it waits for approval', async () => {
    rememberRequest();

    const global = await call({ title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15', scope: 'global' });
    expect(global.body).toMatchObject({ status: 'saved', approved: true, scope: 'global' });

    // The request is spent by the first save, so the project entry after it has no approval.
    const projectSaved = await call({ title: 'Payment terms', content: 'Net 14', decided_at: '2027-01-15' });
    expect(projectSaved.body).toMatchObject({ status: 'saved', approved: false });
    expect(wikiFiles().filter(isPageFilename)).toHaveLength(1);
  });

  it('a global save goes to the OMC_HOME of the session', async () => {
    process.env.OMC_HOME = join(base, 'other-home');

    const shown = await call({ title: 'Invoices', content: 'Net 14', scope: 'global', preview: true });

    expect(shown.body?.preview?.place).toBe(join(base, 'other-home', 'global-memory', 'wiki'));
  });

  it('a global replacement keeps the old version in the library history and names the revision it read', async () => {
    const first = await call({ title: 'Invoices', content: 'Net 14', decided_at: '2027-01-10', scope: 'global' });
    const id = first.body?.id ?? '';

    const shown = await call({ title: 'Invoices revised', content: 'Net 30', scope: 'global' });
    expect(shown.body?.status).toBe('needs_choice');
    expect(shown.body?.preview?.similar).toEqual([expect.objectContaining({ id, source: 'wiki', revision: 1 })]);
    const second = await call({
      title: 'Invoices revised',
      content: 'Net 30',
      decided_at: '2027-01-15',
      scope: 'global',
      replaces: id,
      expected_revision: 1,
    });

    expect(second.body).toMatchObject({ status: 'saved', scope: 'global', replaces: { source: 'wiki', id } });
    expect(readEntry(globalWikiOf(project), id)).toMatchObject({ lifecycle: 'superseded' });
    expect(existsSync(join(library, HISTORY_DIR))).toBe(true);
    expect(existsSync(join(project, '.omc'))).toBe(false);
  });

  it('a global replacement with a stale revision writes nothing and returns a new preview', async () => {
    const first = await call({ title: 'Invoices', content: 'Net 14', decided_at: '2027-01-10', scope: 'global' });
    const id = first.body?.id ?? '';
    const before = pagesIn(library);

    const stale = await call({
      title: 'Invoices revised',
      content: 'Net 30',
      decided_at: '2027-01-15',
      scope: 'global',
      replaces: id,
      expected_revision: 7,
    });

    expect(stale.body?.status).toBe('stale_preview');
    expect(stale.body?.preview?.place).toBe(library);
    expect(pagesIn(library)).toEqual(before);
    expect(readEntry(globalWikiOf(project), id)).toMatchObject({ lifecycle: 'active' });
  });

  it('replaces names an entry of the other library: it is refused with the reason and writes nothing', async () => {
    const lib = createEntry(globalWikiOf(project), { title: 'Payment policy', body: 'Refunds in 14 days', decidedOn: '2027-01-10' });

    const outcome = await call({
      title: 'Payment policy revised',
      content: 'Refunds in 30 days',
      decided_at: '2027-01-15',
      replaces: lib.id,
      expected_revision: 1,
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain(`${lib.id} is in the global library: save with keep_both`);
    expect(pagesIn(library).filter(isPageFilename)).toEqual([lib.id]);
    expect(wikiFiles()).toEqual([]);
  });

  it('a global save that replaces an entry of the project is refused with the project named, and writes nothing', async () => {
    const proj = createEntry(project, { title: 'Payment policy', body: 'Refunds in 14 days', decidedOn: '2027-01-10' });
    const before = wikiFiles();

    const outcome = await call({
      title: 'Payment policy revised',
      content: 'Refunds in 30 days',
      decided_at: '2027-01-15',
      scope: 'global',
      replaces: proj.id,
      expected_revision: 1,
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain(`${proj.id} is in the project: save with keep_both`);
    expect(pagesIn(library)).toEqual([]);
    expect(wikiFiles()).toEqual(before);
    expect(readEntry(project, proj.id)).toMatchObject({ lifecycle: 'active' });
  });

  it('replaces names an entry of the other library while the same text is active here: it is refused and writes nothing', async () => {
    const lib = createEntry(globalWikiOf(project), { title: 'Payment policy', body: 'Refunds in 14 days', decidedOn: '2027-01-10' });
    createEntry(project, { title: 'Payment plan', body: 'Net 14', decidedOn: '2027-01-10' });
    const before = wikiFiles();

    const outcome = await call({
      title: 'Payment plan',
      content: 'Net 14',
      decided_at: '2027-01-15',
      replaces: lib.id,
      expected_revision: 1,
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain(`${lib.id} is in the global library, and this save does not retire it`);
    expect(pagesIn(library).filter(isPageFilename)).toEqual([lib.id]);
    expect(readEntry(globalWikiOf(project), lib.id)).toMatchObject({ lifecycle: 'active' });
    expect(wikiFiles()).toEqual(before);
  });

  it('an identical active entry of the library names the withdraw command with scope global when it retires another library entry', async () => {
    createEntry(globalWikiOf(project), { title: 'Invoices', body: 'Net 14', decidedOn: '2027-01-10' });
    const old = createEntry(globalWikiOf(project), { title: 'Invoices old', body: 'Net 30', decidedOn: '2027-01-10' });

    const outcome = await call({
      title: 'Invoices',
      content: 'Net 14',
      decided_at: '2027-01-15',
      scope: 'global',
      replaces: old.id,
      expected_revision: 1,
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain(`To retire ${old.id} too, withdraw it with memory_entry (action withdraw, scope global)`);
    expect(readEntry(globalWikiOf(project), old.id)).toMatchObject({ lifecycle: 'active' });
    expect(pagesIn(library).filter(isPageFilename)).toHaveLength(2);
  });

  it('the off-record refusal stops a global save, and the preview still works', async () => {
    doubles.refusal = 'Memory write refused: this session is off-record.';

    const refused = await call({ title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15', scope: 'global' });
    const shown = await call({ title: 'Invoices', content: 'Net 14', scope: 'global', preview: true });

    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('off-record');
    expect(shown.body?.status).toBe('needs_choice');
    expect(pagesIn(library)).toEqual([]);
  });

  it('the blacklist of the project applies to a global save and writes nothing', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    addBlacklistEntry(project, { pattern: 'vault-key', kind: 'substring', reason: 'test' });

    const outcome = await call({
      title: 'Vault',
      content: 'The vault-key is kept elsewhere',
      decided_at: '2027-01-15',
      scope: 'global',
    });

    expect(outcome.isError).toBe(true);
    expect(pagesIn(library)).toEqual([]);
  });
});

describe('memory_save with the rules, notes and notepad of the project', () => {
  /** A similar entry of the project memory or of the notepad, as the judgment shows it. It is never replaced by memory_save. */
  function projectEntry(source: 'directive' | 'note' | 'notepad', id: string, change: string): SimilarEntry {
    return {
      id,
      source,
      title: 'Deploy only on Fridays',
      revision: null,
      sha256: sha256Hex('Deploy only on Fridays'),
      reason: ['deploy'],
      origin: 'project-memory.json',
      change,
      replaceable: false,
    };
  }

  /** One rule, one note and one notepad section that resemble the draft. */
  function projectEntries(): SimilarEntry[] {
    return [
      projectEntry('directive', 'dir-1a2b3c4d', 'project_memory_remove_directive id=dir-1a2b3c4d'),
      projectEntry('note', 'note-1700000000000', 'project_memory_write'),
      projectEntry('notepad', 'priority', 'notepad_write_priority'),
    ];
  }

  it('the preview of a rule, a note and a notepad section names where each is kept and the command that changes it', async () => {
    doubles.judged = projectEntries();
    const before = wikiFiles();

    const shown = await call({ title: 'Deploy window', content: 'Deploys go out on Tuesdays.', preview: true });

    expect(shown.body?.status).toBe('needs_choice');
    expect(shown.body?.preview?.similar).toMatchObject([
      { source: 'directive', change: 'project_memory_remove_directive id=dir-1a2b3c4d', replaceable: false },
      { source: 'note', change: 'project_memory_write', replaceable: false },
      { source: 'notepad', change: 'notepad_write_priority', replaceable: false },
    ]);
    expect(wikiFiles()).toEqual(before);
  });

  it('each of them stops a save that names neither replaces nor keep_both, and writes nothing', async () => {
    const before = wikiFiles();
    for (const entry of projectEntries()) {
      doubles.judged = [entry];
      const blocked = await call({ title: 'Deploy window', content: 'Deploys go out on Tuesdays.' });
      expect(blocked.body?.status, entry.source).toBe('needs_choice');
    }
    expect(wikiFiles()).toEqual(before);
  });

  it('keep_both saves beside a rule, and the save replaces nothing', async () => {
    doubles.judged = [projectEntry('directive', 'dir-1a2b3c4d', 'project_memory_remove_directive id=dir-1a2b3c4d')];

    const outcome = await call({ title: 'Deploy window', content: 'Deploys go out on Tuesdays.', keep_both: true, decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', replaces: null, unavailable: [] });
  });

  it('replaces names a rule: it is refused with the command that changes the rule, and writes nothing', async () => {
    doubles.judged = [projectEntry('directive', 'dir-1a2b3c4d', 'project_memory_remove_directive id=dir-1a2b3c4d')];
    const before = wikiFiles();

    const outcome = await call({
      title: 'Deploy window',
      content: 'Deploys go out on Tuesdays.',
      replaces: 'dir-1a2b3c4d',
      expected_revision: 1,
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('project_memory_remove_directive id=dir-1a2b3c4d');
    expect(wikiFiles()).toEqual(before);
  });

  it('a source that could not be read does not stop a save, and the result names it', async () => {
    doubles.unavailable = ['notepad'];

    const outcome = await call({ title: 'Payment fees', content: '2 percent late fee', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', unavailable: ['notepad'] });
  });

  it('the preview names the sources that could not be read', async () => {
    doubles.unavailable = ['project-memory'];

    const shown = await call({ title: 'Payment fees', content: '2 percent late fee', preview: true });

    expect(shown.body?.preview?.unavailable).toEqual(['project-memory']);
  });
});

describe('memory_save against an approved rule or note of the project', () => {
  const RULE = 'Deploy only on Fridays';
  const NOTE_TEXT = 'Cancelling less than 48 hours before arrival costs half the berth fee.';
  const STAMP = Date.UTC(2027, 0, 10);
  const directive: UserDirective = { timestamp: STAMP, directive: RULE, context: '', source: 'explicit', priority: 'normal' };
  const manualNote: CustomNote = { timestamp: STAMP, source: 'manual', category: 'pattern', content: NOTE_TEXT };
  // New decisions that contradict the rule and the note, worded close to the entry they would replace.
  const TUESDAYS = { title: 'Deploy only on Tuesdays', content: 'Deploy only on Tuesdays.', decided_at: '2027-01-15' };
  const FULL_FEE = {
    title: 'Cancellation fee for berth bookings',
    content: 'Cancelling less than 48 hours before arrival costs the full berth fee.',
    decided_at: '2027-01-15',
  };

  beforeEach(() => {
    doubles.real = true;
  });

  afterEach(() => {
    doubles.real = false;
  });

  /** Writes the project memory file of the project with the rules and notes it keeps. */
  function writeMemory(memory: { userDirectives?: UserDirective[]; customNotes?: CustomNote[] }): void {
    const file = getMemoryPath(project);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: '1.0.0', lastScanned: STAMP, projectRoot: project, ...memory }));
  }

  /** Gives this computer's approval to the text of a rule or a note, as the review of the memory gives it. */
  function approve(item: Approvable): void {
    approveEntry(project, item.entryId, item.sha256);
  }

  it('a new decision against an approved rule stops the save and names the rule with its command; keep_both saves beside it', async () => {
    writeMemory({ userDirectives: [directive] });
    approve(approvableOf({ kind: 'directive', directive }));

    const blocked = await call(TUESDAYS);
    expect(blocked.body?.status).toBe('needs_choice');
    const shown = blocked.body?.preview?.similar[0];
    expect(blocked.body?.preview?.similar).toHaveLength(1);
    expect(shown).toMatchObject({
      source: 'directive',
      title: RULE,
      change: expect.stringMatching(/^project_memory_remove_directive id=/),
      replaceable: false,
    });

    const refused = await call({ ...TUESDAYS, replaces: shown?.id ?? '' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`project_memory_remove_directive id=${shown?.id ?? ''}`);

    const kept = await call({ ...TUESDAYS, keep_both: true });
    expect(kept.body).toMatchObject({ status: 'saved', replaces: null });
    expect(readFileSync(getMemoryPath(project), 'utf-8')).toContain(RULE);
  });

  it('a new decision against an approved manual note stops the save and names the note with its command; keep_both saves beside it', async () => {
    writeMemory({ customNotes: [manualNote] });
    approve(approvableOf({ kind: 'note', note: manualNote }));

    const blocked = await call(FULL_FEE);
    expect(blocked.body?.status).toBe('needs_choice');
    const shown = blocked.body?.preview?.similar[0];
    expect(blocked.body?.preview?.similar).toHaveLength(1);
    expect(shown).toMatchObject({ source: 'note', change: 'project_memory_write', replaceable: false });

    const refused = await call({ ...FULL_FEE, replaces: shown?.id ?? '' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('project_memory_write');

    const kept = await call({ ...FULL_FEE, keep_both: true });
    expect(kept.body).toMatchObject({ status: 'saved', replaces: null });
    expect(readFileSync(getMemoryPath(project), 'utf-8')).toContain(NOTE_TEXT);
  });

  it('without this computer approving the rule, the rule is not shown and the decision is saved', async () => {
    writeMemory({ userDirectives: [directive] });

    const shown = await call({ ...TUESDAYS, preview: true });
    expect(shown.body?.preview?.similar).toEqual([]);

    const outcome = await call(TUESDAYS);
    expect(outcome.body?.status).toBe('saved');
    expect(outcome.text).not.toContain(RULE);
    expect(outcome.text).not.toContain('project_memory_remove_directive');
  });

  it('without this computer approving the manual note, the note is not shown and the decision is saved', async () => {
    writeMemory({ customNotes: [manualNote] });

    const shown = await call({ ...FULL_FEE, preview: true });
    expect(shown.body?.preview?.similar).toEqual([]);

    const outcome = await call(FULL_FEE);
    expect(outcome.body?.status).toBe('saved');
    expect(outcome.text).not.toContain('costs half the berth fee');
  });
});

describe('memory_save links', () => {
  /** A saved entry with one active entry to link to, which the links of the call name. */
  function target(): string {
    return createEntry(project, { title: 'Retry budget', body: 'Three retries per request.' }).id;
  }

  it('linked_ids write one link per id with the saved entry, in the kind in upper case and with the evidence quote', async () => {
    const retry = target();

    const outcome = await call({
      title: 'Cache TTL',
      content: 'Use 30 seconds for the cache. Retries reuse it.',
      linked_ids: [retry],
      link_kind: 'causes',
      evidence: 'Use 30 seconds',
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.body).toMatchObject({ status: 'saved', links: [{ to: retry, rel: 'CAUSES', added: true }] });
    const id = outcome.body?.id ?? '';
    expect(readPage(project, id)?.frontmatter.relations).toEqual([
      { rel: 'CAUSES', to: retry, source: 'memory_entry', evidence: 'Use 30 seconds' },
    ]);
  });

  it('a link to an id that is not an active entry refuses the call before any preview, and writes nothing', async () => {
    const retry = target();
    const before = wikiFiles();
    const args = { title: 'Cache TTL', content: 'Use 30 seconds.', linked_ids: [retry, 'missing-entry.md'], link_kind: 'causes', evidence: '30 seconds' };

    const shown = await call({ ...args, preview: true });
    const saved = await call(args);

    expect(shown).toMatchObject({ isError: true });
    expect(shown.text).toContain('missing-entry.md');
    expect(saved).toMatchObject({ isError: true });
    expect(wikiFiles()).toEqual(before);
    expect(readPage(project, retry)?.frontmatter.relations).toBeUndefined();
  });

  it('linked_ids need a kind and a quote that is in the text, and a kind must be a relation name; all are checked before the preview', async () => {
    const retry = target();
    const before = wikiFiles();
    const base = { title: 'Cache TTL', content: 'Use 30 seconds.', linked_ids: [retry], preview: true };

    const missingKind = await call({ ...base, evidence: '30 seconds' });
    const missingQuote = await call({ ...base, link_kind: 'causes' });
    const quoteNotInText = await call({ ...base, link_kind: 'causes', evidence: '60 seconds' });
    const vagueKind = await call({ ...base, link_kind: 'RELATED_TO', evidence: '30 seconds' });
    const phraseKind = await call({ ...base, link_kind: 'is part of', evidence: '30 seconds' });
    const replacedLink = await call({ ...base, link_kind: 'causes', evidence: '30 seconds', replaces: retry });

    expect(missingKind.text).toContain('link_kind');
    expect(missingQuote.text).toContain('evidence');
    expect(quoteNotInText.text).toContain('not in the text');
    expect(vagueKind.text).toContain('not a relation name');
    expect(phraseKind.text).toContain('not a relation name');
    expect(replacedLink.text).toContain('replaces');
    for (const outcome of [missingKind, missingQuote, quoteNotInText, vagueKind, phraseKind, replacedLink]) {
      expect(outcome.isError).toBe(true);
    }
    expect(wikiFiles()).toEqual(before);
  });

  it('a save of a text that is already active is refused for a link: the link is made with memory_entry link', async () => {
    const first = await call({ title: 'Cache TTL', content: 'Use 30 seconds.' });
    const id = first.body?.id ?? '';

    const again = await call({ title: 'Cache TTL', content: 'Use 30 seconds.', linked_ids: [id], link_kind: 'causes', evidence: '30 seconds' });

    expect(again.isError).toBe(true);
    expect(again.text).toContain('already active');
    expect(readPage(project, id)?.frontmatter.relations).toBeUndefined();
  });

  it('a link of a kind the Relations table lacks is not reported by lint, since the link made it', async () => {
    const retry = target();
    writeFileSync(
      join(getWikiDir(project), SCHEMA_FILE),
      '# Schema\n\n## Relations\n\n| Relation | From | To | Notes |\n|---|---|---|---|\n| CAUSES | * | * | The subject led to the target |\n',
    );
    process.env.OMC_WIKI_GRAPH = '1';

    const outcome = await call({
      title: 'Cache TTL',
      content: 'Use 30 seconds for the cache.',
      linked_ids: [retry],
      link_kind: 'supports',
      evidence: '30 seconds',
    });

    expect(outcome.isError).toBe(false);
    expect(lintWiki(project).issues.filter(issue => issue.type === 'relation-invalid')).toEqual([]);
  });

  it('a link the Relations table refuses refuses the call before the entry is written, and writes nothing', async () => {
    const service = createEntry(project, { title: 'Payment service', body: 'Handles payments.', tags: ['service'] }).id;
    const plain = target();
    writeFileSync(
      join(getWikiDir(project), SCHEMA_FILE),
      '# Schema\n\n## Relations\n\n| Relation | From (tag) | To (tag) | Notes |\n|---|---|---|---|\n| CAUSES | incident | service | The incident led to the service |\n',
    );
    const before = wikiFiles();
    const link = { title: 'Cache TTL', content: 'Use 30 seconds for the cache.', evidence: '30 seconds', link_kind: 'causes' };

    const noDomain = await call({ ...link, linked_ids: [service] });
    const noRange = await call({ ...link, tags: ['incident'], linked_ids: [plain] });

    expect(noDomain.isError).toBe(true);
    expect(noDomain.text).toContain('domain: subject page lacks tag incident');
    expect(noRange.isError).toBe(true);
    expect(noRange.text).toContain('range: target page lacks tag service');
    expect(wikiFiles()).toEqual(before);
    expect(listEntries(project).map(entry => entry.title)).not.toContain('Cache TTL');

    const linked = await call({ ...link, tags: ['incident'], linked_ids: [service] });
    expect(linked.isError).toBe(false);
    expect(linked.body).toMatchObject({ status: 'saved', links: [{ to: service, rel: 'CAUSES', added: true }] });
  });

  /** A page with one relations line this version cannot read, as a page edited by hand can have. Its id is the file name of its title. */
  function pageWithUnreadableRelations(title: string): string {
    const id = createEntry(project, { title, body: 'Invoices are sent monthly.' }).id;
    const path = join(getWikiDir(project), id);
    writeFileSync(path, readFileSync(path, 'utf-8').replace('\n---\n', '\nrelations: not json\n---\n'));
    return id;
  }

  /** The page as the judgment shows it when the draft resembles it: the same revision and hash a replacement names. */
  function judgedPage(id: string): SimilarEntry {
    const entry = readEntry(project, id);
    if (entry === null) throw new Error(`no page ${id}`);
    return {
      id,
      source: 'wiki',
      title: entry.title,
      revision: entry.revision,
      sha256: entry.sha256,
      reason: ['same title'],
      origin: getWikiDir(project),
      change: `omc memory edit ${id}`,
      replaceable: true,
    };
  }

  it('a save titled billing.md replaces the page billing.md with an unreadable relations line, and its links are made', async () => {
    const billing = pageWithUnreadableRelations('Billing');
    const retry = target();
    doubles.judged = [judgedPage(billing)];

    const outcome = await call({
      title: 'billing.md',
      content: 'Invoices are sent on the first day of the month.',
      replaces: billing,
      expected_revision: 1,
      linked_ids: [retry],
      link_kind: 'causes',
      evidence: 'Invoices are sent',
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.body).toMatchObject({
      status: 'saved',
      replaces: { source: 'wiki', id: billing },
      links: [{ to: retry, rel: 'CAUSES', added: true }],
    });
    const id = outcome.body?.id ?? '';
    expect(readEntry(project, billing)).toMatchObject({ lifecycle: 'superseded', supersededBy: id });
    expect(readPage(project, id)?.frontmatter.relations).toEqual([
      { rel: 'CAUSES', to: retry, source: 'memory_entry', evidence: 'Invoices are sent' },
    ]);
  });

  it('a replacement under the plain title of a page with an unreadable relations line is refused with linked_ids, and writes nothing', async () => {
    const billing = pageWithUnreadableRelations('Billing');
    const retry = target();
    const path = join(getWikiDir(project), billing);
    const pageText = readFileSync(path, 'utf-8');
    doubles.judged = [judgedPage(billing)];
    const before = wikiFiles();

    const outcome = await call({
      title: 'Billing',
      content: 'Invoices are sent monthly, by post.',
      replaces: billing,
      expected_revision: 1,
      linked_ids: [retry],
      link_kind: 'causes',
      evidence: 'Invoices are sent',
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('not valid JSON');
    expect(wikiFiles()).toEqual(before);
    expect(readFileSync(path, 'utf-8')).toBe(pageText);
    expect(readEntry(project, billing)).toMatchObject({ lifecycle: 'active' });
  });
});

describe('memory_save and memory_entry mirror a file of an entry moved from a note', () => {
  let file: string;
  let moved: string;

  beforeEach(() => {
    mkdirSync(join(project, 'docs'), { recursive: true });
    file = join(project, 'docs', 'retry-spec.md');
    writeFileSync(file, 'Retries reuse the cache.\n');
    moved = createEntry(project, { title: 'Retry rule', body: 'Retries reuse the cache.', movedFromNote: 'note:7' }).id;
  });

  it('a replacement with mirrors keeps the note the entry was moved from', async () => {
    const outcome = await call({
      title: 'Retry rule',
      content: 'Retries reuse the cache for 30 seconds.',
      replaces: moved,
      expected_revision: 1,
      mirrors: file,
      decided_at: '2027-01-15',
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.body).toMatchObject({ status: 'saved', id: moved });
    expect(readEntry(project, moved)).toMatchObject({ movedFromNote: 'note:7', revision: 2 });
    expect(readEntry(project, moved)?.sources).toEqual(expect.arrayContaining(['moved-note:note:7', `mirror:${file}`]));
  });

  it('an edit with mirrors keeps the note the entry was moved from', async () => {
    const edited = await memoryEntryTool.handler({
      action: 'edit', id: moved, mirrors: file, expected_revision: 1, reason: 'mirror the spec', workingDirectory: project,
    });

    expect(edited.isError).toBeUndefined();
    expect(readEntry(project, moved)).toMatchObject({ movedFromNote: 'note:7', revision: 2 });
    expect(readEntry(project, moved)?.sources).toEqual(expect.arrayContaining(['moved-note:note:7', `mirror:${file}`]));
  });
});

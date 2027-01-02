import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, parse } from 'path';
import { approveGlobalEntry } from '../../features/memory/approvals.js';
import { userRequestStorePath } from '../../features/memory/confirmation.js';
import { createEntry, listEntries, readEntry } from '../../features/memory/entries.js';
import { globalWikiOf } from '../../features/memory/global.js';
import { getWikiDir, readPage, type WikiRoot } from '../../hooks/wiki/storage.js';
import { recordRememberRequest } from '../../hooks/memory-recall/bridge.js';
import { addBlacklistEntry } from '../../lib/memory-guard/blacklist.js';
import { clearWorktreeCache, getProjectOmcDir } from '../../lib/worktree-paths.js';
import { memoryEntryTool } from '../memory-entry.js';
import { memorySaveTool } from '../memory-save.js';

// Test doubles: the write refusal belongs to another step, and the similarity judgment is replaced by a rule that matches the
// first word of the title. Entries, the library, the blacklist and the history are the real code.
const doubles = vi.hoisted(() => ({
  refusal: null as string | null,
}));

vi.mock('../../features/memory/write-gate.js', () => ({
  memoryWriteRefusal: () => doubles.refusal,
}));

vi.mock('../../features/memory/similar.js', async () => {
  const entries = await import('../../features/memory/entries.js');
  const firstWord = (text: string): string => (text.trim().split(/\s+/)[0] ?? '').toLowerCase();
  return {
    findSimilar: (root: WikiRoot, draft: { title: string; content: string }) => {
      const head = firstWord(draft.title);
      return entries
        .listEntries(root)
        .filter(entry => entry.lifecycle === 'active' && firstWord(entry.title) === head)
        .map(entry => ({
          id: entry.id,
          source: 'wiki' as const,
          title: entry.title,
          revision: entry.revision,
          sha256: entry.sha256,
          reason: ['same first word'],
        }));
    },
  };
});

type ToolArgs = Parameters<typeof memorySaveTool.handler>[0];

interface SaveBody {
  status: 'saved' | 'needs_choice' | 'stale_preview';
  id?: string;
  approved?: boolean;
  place?: string;
  scope?: 'global';
  reason?: string;
  preview?: {
    place: string;
    similar: Array<{ id: string; scope: 'project' | 'global' }>;
    reason?: string;
  };
}

interface Outcome {
  isError: boolean;
  text: string;
  body: SaveBody | null;
}

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'OMC_HOME',
  'OMC_MEMORY',
  'OMC_STATE_DIR',
  'OMC_MEMORY_GUARD',
  'OMC_ONLY_TOOLS',
  'CLAUDE_CODE_SESSION_ID',
] as const;

let base: string;
let home: string;
let omcHome: string;
let originalCwd: string;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  originalCwd = process.cwd();
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-library-only-')));
  home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  omcHome = join(base, 'omc-home');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = omcHome;
  process.env.OMC_MEMORY = '1';
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_MEMORY_GUARD;
  delete process.env.OMC_ONLY_TOOLS;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  doubles.refusal = null;
  clearWorktreeCache();
  // Only Date is faked: the tests name days in January 2027, which is after the day they run on.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 15, 12));
  // The home directory is the working directory: a call without workingDirectory runs there.
  process.chdir(home);
});

afterEach(() => {
  vi.useRealTimers();
  // Leave the directory before it is removed: Windows cannot remove the current directory.
  process.chdir(originalCwd);
  clearWorktreeCache();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  doubles.refusal = null;
  rmSync(base, { recursive: true, force: true });
});

async function call(workingDirectory: string, args: Omit<ToolArgs, 'workingDirectory'>): Promise<Outcome> {
  const reply = await memorySaveTool.handler({ workingDirectory, ...args });
  const text = reply.content[0]?.text ?? '';
  const isError = reply.isError === true;
  return { isError, text, body: isError ? null : (JSON.parse(text) as SaveBody) };
}

function libraryEntries(): string[] {
  return listEntries(globalWikiOf(home)).map(entry => entry.id).sort();
}

/** Approves the library entry as the user does: neighbors shows only approved entries. Call it after the entry is linked. */
function approveLibrary(id: string): void {
  const sha256 = readEntry(globalWikiOf(home), id)?.sha256;
  if (sha256 === undefined) throw new Error(`no library entry ${id}`);
  approveGlobalEntry(id, sha256);
}

/** Nothing of the home directory is written: no .omc, and the library is the only place. */
function expectNoProjectMemoryIn(directory: string): void {
  expect(existsSync(getProjectOmcDir(directory))).toBe(false);
}

describe('memory_save outside a project', () => {
  it('from the home directory a save without scope goes to the library and the result says why', async () => {
    const outcome = await call(home, {
      title: 'Deploy window',
      content: 'Fridays are closed for deploys',
      decided_at: '2027-01-15',
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.body?.status).toBe('saved');
    expect(outcome.body?.scope).toBe('global');
    expect(outcome.body?.place).toBe(getWikiDir(globalWikiOf(home)));
    expect(outcome.body?.reason).toContain('home directory');
    const id = outcome.body?.id ?? '';
    expect(readEntry(globalWikiOf(home), id)).toMatchObject({ title: 'Deploy window', lifecycle: 'active' });
    expectNoProjectMemoryIn(home);
  });

  it('from a filesystem root a save without scope goes to the library', async () => {
    const root = parse(home).root;
    process.chdir(root);

    const outcome = await call(root, {
      title: 'Backup rule',
      content: 'Backups run at night',
      decided_at: '2027-01-15',
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.body?.status).toBe('saved');
    expect(outcome.body?.scope).toBe('global');
    expect(outcome.body?.place).toBe(getWikiDir(globalWikiOf(home)));
    expect(libraryEntries()).toEqual([outcome.body?.id]);
    expect(existsSync(getProjectOmcDir(root))).toBe(false);
  });

  it('a folder outside git without a workspace and without entries saves to the library, and the folder gets no memory', async () => {
    const folder = join(home, 'notes');
    mkdirSync(folder);
    process.chdir(folder);

    const outcome = await call(folder, {
      title: 'Printer setup',
      content: 'The printer is on the second floor',
      decided_at: '2027-01-15',
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.body?.scope).toBe('global');
    expect(outcome.body?.reason).toContain('outside git');
    expect(libraryEntries()).toEqual([outcome.body?.id]);
    expectNoProjectMemoryIn(folder);
  });

  it('a foreign repository is refused for the default scope and for the library', async () => {
    const other = join(base, 'other-repo');
    mkdirSync(other);
    execFileSync('git', ['init', '-q'], { cwd: other });

    const byDefault = await call(other, { title: 'Deploy', content: 'Ship on Tuesdays', decided_at: '2027-01-15' });
    const byLibrary = await call(other, { title: 'Deploy', content: 'Ship on Tuesdays', decided_at: '2027-01-15', scope: 'global' });

    expect(byDefault.isError).toBe(true);
    expect(byLibrary.isError).toBe(true);
    expect(libraryEntries()).toEqual([]);
    expect(existsSync(getProjectOmcDir(other))).toBe(false);
  });

  it('an explicit project scope from the home directory is refused with the reason and writes nothing', async () => {
    const outcome = await call(home, {
      title: 'Deploy window',
      content: 'Fridays are closed for deploys',
      decided_at: '2027-01-15',
      scope: 'project',
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('in no project');
    expect(outcome.text).toContain('scope global');
    expect(libraryEntries()).toEqual([]);
    expectNoProjectMemoryIn(home);
  });

  it('a library blacklist refuses a save from the home directory and writes nothing', async () => {
    process.env.OMC_MEMORY_GUARD = '1';
    addBlacklistEntry(globalWikiOf(home), { pattern: 'vault-key', kind: 'substring', reason: 'test' });

    const outcome = await call(home, {
      title: 'Vault',
      content: 'The vault-key is kept elsewhere',
      decided_at: '2027-01-15',
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('BLACKLISTED');
    expect(libraryEntries()).toEqual([]);
    expectNoProjectMemoryIn(home);
  });

  it('an off-record refusal stops a library save from the home directory and writes nothing', async () => {
    doubles.refusal = 'Memory write refused: this session is off-record.';

    const outcome = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toBe(doubles.refusal);
    expect(libraryEntries()).toEqual([]);
    expectNoProjectMemoryIn(home);
  });

  it('a similar entry in the library stops a save from the home directory and the preview names the library', async () => {
    const old = createEntry(globalWikiOf(home), { title: 'Payment policy', body: 'Refunds in 14 days', decidedOn: '2027-01-10' });

    const outcome = await call(home, { title: 'Payment fees', content: '2 percent late fee', decided_at: '2027-01-15' });

    expect(outcome.isError).toBe(false);
    expect(outcome.body?.status).toBe('needs_choice');
    expect(outcome.body?.preview?.place).toBe(getWikiDir(globalWikiOf(home)));
    expect(outcome.body?.preview?.reason).toContain('home directory');
    expect(outcome.body?.preview?.similar).toEqual([expect.objectContaining({ id: old.id, scope: 'global' })]);
    expect(libraryEntries()).toEqual([old.id]);
    expectNoProjectMemoryIn(home);
  });

  it('a folder outside git with an entry of its own stops a save to the library, and the entry stays the only one there', async () => {
    const folder = join(home, 'notes');
    mkdirSync(folder);
    process.chdir(folder);
    const own = createEntry(folder, { title: 'Printer setup', body: 'The printer is on the second floor', decidedOn: '2027-01-10' });

    const outcome = await call(folder, {
      title: 'Printer cable',
      content: 'The printer cable is blue',
      decided_at: '2027-01-15',
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.body?.status).toBe('needs_choice');
    expect(outcome.body?.preview?.place).toBe(getWikiDir(globalWikiOf(home)));
    expect(outcome.body?.preview?.reason).toContain('outside git');
    expect(outcome.body?.preview?.similar).toEqual([expect.objectContaining({ id: own.id, scope: 'project' })]);
    expect(libraryEntries()).toEqual([]);
    expect(listEntries(folder).map(entry => entry.id)).toEqual([own.id]);
  });

  it('a folder outside git keeps its own blacklist for a save to the library, and writes nothing', async () => {
    const folder = join(home, 'notes');
    mkdirSync(folder);
    process.chdir(folder);
    process.env.OMC_MEMORY_GUARD = '1';
    addBlacklistEntry(folder, { pattern: 'vault-key', kind: 'substring', reason: 'test' });

    const outcome = await call(folder, {
      title: 'Vault',
      content: 'The vault-key is kept elsewhere',
      decided_at: '2027-01-15',
    });

    expect(outcome.isError).toBe(true);
    expect(outcome.text).toContain('BLACKLISTED');
    expect(libraryEntries()).toEqual([]);
  });

  it('a blacklist of one folder outside git does not refuse a save from another folder, and no .omc appears in the home directory', async () => {
    const first = join(home, 'first');
    const second = join(home, 'second');
    mkdirSync(first);
    mkdirSync(second);
    process.env.OMC_MEMORY_GUARD = '1';
    addBlacklistEntry(first, { pattern: 'vault-key', kind: 'substring', reason: 'test' });
    expect(existsSync(join(getProjectOmcDir(first), 'memory', 'blacklist.json'))).toBe(true);

    process.chdir(second);
    const outcome = await call(second, {
      title: 'Vault',
      content: 'The vault-key is kept elsewhere',
      decided_at: '2027-01-15',
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.body?.status).toBe('saved');
    expect(libraryEntries()).toEqual([outcome.body?.id]);
    expectNoProjectMemoryIn(home);
    expectNoProjectMemoryIn(second);
  });
});

describe('remember request outside a project', () => {
  const remember = (cwd: string, sessionId: string, prompt: string): void => recordRememberRequest({ cwd, sessionId, prompt });

  it('from the home directory a remember request approves the next library save of its session, once', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-home';
    remember(home, 'sess-home', 'Remember this');

    const first = await call(home, { title: 'Deploy window', content: 'Fridays are closed for deploys', decided_at: '2027-01-15' });
    const second = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });

    expect(first.body).toMatchObject({ status: 'saved', approved: true, scope: 'global' });
    expect(second.body).toMatchObject({ status: 'saved', approved: false, scope: 'global' });
    expectNoProjectMemoryIn(home);
  });

  it('a library save of a session with no remember request waits for approval', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-plain';

    const outcome = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', approved: false, scope: 'global' });
  });

  it('a remember request of another session does not approve the library save', async () => {
    remember(home, 'sess-other', 'Remember this');
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-this';

    const outcome = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', approved: false });
  });

  it('a project remember request does not approve a library save at home, and still approves the project library save', async () => {
    const project = join(base, 'project');
    mkdirSync(project);
    execFileSync('git', ['init', '-q'], { cwd: project });
    remember(project, 'sess-project', 'Remember this');
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-project';

    const atHome = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });
    expect(atHome.body).toMatchObject({ status: 'saved', approved: false });

    process.chdir(project);
    const inProject = await call(project, { title: 'Deploy', content: 'Ship on Tuesdays', decided_at: '2027-01-15', scope: 'global' });
    expect(inProject.body).toMatchObject({ status: 'saved', approved: true, scope: 'global' });
  });

  it('a home remember request does not approve a library save from a project, and still approves the one at home', async () => {
    const project = join(base, 'project');
    mkdirSync(project);
    execFileSync('git', ['init', '-q'], { cwd: project });
    remember(home, 'sess-home-cross', 'Remember this');
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-home-cross';

    process.chdir(project);
    const inProject = await call(project, { title: 'Deploy', content: 'Ship on Tuesdays', decided_at: '2027-01-15', scope: 'global' });
    expect(inProject.body).toMatchObject({ status: 'saved', approved: false, scope: 'global' });

    process.chdir(home);
    const atHome = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });
    expect(atHome.body).toMatchObject({ status: 'saved', approved: true, scope: 'global' });
  });

  it('a library mark expires after thirty minutes and does not approve the save', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-late';
    remember(home, 'sess-late', 'Remember this');
    vi.setSystemTime(new Date(2027, 0, 15, 12, 30));

    const outcome = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', approved: false });
  });

  it('a prompt that is not a remember request ends the library mark of its session', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-ended';
    remember(home, 'sess-ended', 'Remember this');
    remember(home, 'sess-ended', 'deploy tylko w czwartek');

    const outcome = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', approved: false });
  });

  it('the off-record refusal stops the save and keeps the mark for the next save of the session', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-off';
    remember(home, 'sess-off', 'Remember this');
    doubles.refusal = 'Memory write refused: this session is off-record.';

    const refused = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });
    expect(refused.isError).toBe(true);
    expect(libraryEntries()).toEqual([]);

    doubles.refusal = null;
    const saved = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });
    expect(saved.body).toMatchObject({ status: 'saved', approved: true });
  });

  it('a folder outside git takes the library mark, and its own memory gets none', async () => {
    const folder = join(home, 'notes');
    mkdirSync(folder);
    process.chdir(folder);
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-folder';
    remember(folder, 'sess-folder', 'Remember this');

    const outcome = await call(folder, { title: 'Printer setup', content: 'The printer is on the second floor', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', approved: true, scope: 'global' });
    expect(libraryEntries()).toEqual([outcome.body?.id]);
    expectNoProjectMemoryIn(folder);
  });

  it('from a folder outside git one remember request approves one save, and a second save with scope project waits', async () => {
    const folder = join(home, 'notes');
    mkdirSync(folder);
    process.chdir(folder);
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-once';
    remember(folder, 'sess-once', 'Remember this');

    const first = await call(folder, { title: 'Printer setup', content: 'The printer is on the second floor', decided_at: '2027-01-15' });
    const second = await call(folder, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15', scope: 'project' });

    expect(first.body).toMatchObject({ status: 'saved', approved: true, scope: 'global' });
    expect(second.body).toMatchObject({ status: 'saved', approved: false });
  });

  it('from a folder outside git one remember request approves one save when the folder memory is saved first', async () => {
    const folder = join(home, 'notes');
    mkdirSync(folder);
    process.chdir(folder);
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-once-reverse';
    remember(folder, 'sess-once-reverse', 'Remember this');

    const first = await call(folder, { title: 'Printer setup', content: 'The printer is on the second floor', decided_at: '2027-01-15', scope: 'project' });
    const second = await call(folder, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });

    expect(first.body).toMatchObject({ status: 'saved', approved: true });
    expect(second.body).toMatchObject({ status: 'saved', approved: false, scope: 'global' });
  });

  it('a prompt sent from a project ends the library mark of its session', async () => {
    const project = join(base, 'project');
    mkdirSync(project);
    execFileSync('git', ['init', '-q'], { cwd: project });
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-leak';
    remember(home, 'sess-leak', 'Remember this');
    remember(project, 'sess-leak', 'deploy tylko w czwartek');

    const outcome = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', approved: false });
  });

  it('a repository that git cannot read makes no library mark', async () => {
    const broken = join(base, 'broken');
    mkdirSync(broken);
    writeFileSync(join(broken, '.git'), `gitdir: ${join(base, 'missing-git-dir')}\n`);
    remember(broken, 'sess-broken', 'Remember this');
    expect(existsSync(userRequestStorePath())).toBe(false);

    process.env.CLAUDE_CODE_SESSION_ID = 'sess-broken';
    const outcome = await call(home, { title: 'Invoices', content: 'Net 14', decided_at: '2027-01-15' });

    expect(outcome.body).toMatchObject({ status: 'saved', approved: false });
  });
});

describe('memory_entry outside a project', () => {
  const entryInput = { title: 'Deploy window', body: 'Fridays are closed', decidedOn: '2027-01-15' };

  it('from the home directory show, list, edit, history and withdraw act on the library and write no .omc', async () => {
    const entry = createEntry(globalWikiOf(home), entryInput);

    const shown = await memoryEntryTool.handler({ action: 'show', id: entry.id, workingDirectory: home });
    const listed = await memoryEntryTool.handler({ action: 'list', workingDirectory: home });
    expect(shown.isError).toBeUndefined();
    expect(shown.content[0]?.text).toContain('Fridays are closed');
    expect(listed.content[0]?.text).toContain(entry.id);

    const edited = await memoryEntryTool.handler({
      action: 'edit',
      id: entry.id,
      content: 'Fridays and Mondays are closed',
      expected_revision: 1,
      reason: 'Calendar change',
      workingDirectory: home,
    });
    expect(edited.isError).toBeUndefined();
    expect(readEntry(globalWikiOf(home), entry.id)?.content).toContain('Mondays');

    const history = await memoryEntryTool.handler({ action: 'history', id: entry.id, workingDirectory: home });
    expect(history.isError).toBeUndefined();

    const withdrawn = await memoryEntryTool.handler({
      action: 'withdraw',
      id: entry.id,
      expected_revision: 2,
      reason: 'No longer true',
      workingDirectory: home,
    });
    expect(withdrawn.isError).toBeUndefined();
    expect(withdrawn.content[0]?.text).toContain('Withdrew');
    expect(readEntry(globalWikiOf(home), entry.id)?.lifecycle).not.toBe('active');
    expectNoProjectMemoryIn(home);
  });

  it('from the home directory scope project is refused with the reason, and a link between library entries works', async () => {
    const entry = createEntry(globalWikiOf(home), entryInput);
    const other = createEntry(globalWikiOf(home), { title: 'Deploy freeze', body: 'Freeze on Fridays.', decidedOn: '2027-01-15' });

    const projectShown = await memoryEntryTool.handler({ action: 'show', id: entry.id, scope: 'project', workingDirectory: home });
    const linked = await memoryEntryTool.handler({
      action: 'link',
      id: entry.id,
      relation: 'causes',
      to: other.id,
      evidence: 'Fridays are closed',
      workingDirectory: home,
    });
    approveLibrary(entry.id);
    approveLibrary(other.id);
    const around = await memoryEntryTool.handler({ action: 'neighbors', id: other.id, workingDirectory: home });

    expect(projectShown.isError).toBe(true);
    expect(projectShown.content[0]?.text).toContain('scope project needs a project');
    expect(linked.isError).toBeUndefined();
    expect(linked.content[0]?.text).toBe(`Linked ${entry.id} -[CAUSES]-> ${other.id}.`);
    expect(around.content[0]?.text).toContain(`hop 1: ${entry.id} -[CAUSES]-> ${other.id}`);
    expect(readEntry(globalWikiOf(home), entry.id)?.content).toContain('Fridays are closed');
    expectNoProjectMemoryIn(home);
  });

  it('from a filesystem root show and list act on the library, and scope project is refused', async () => {
    const root = parse(home).root;
    process.chdir(root);
    const entry = createEntry(globalWikiOf(home), entryInput);

    const shown = await memoryEntryTool.handler({ action: 'show', id: entry.id, workingDirectory: root });
    const listed = await memoryEntryTool.handler({ action: 'list', workingDirectory: root });
    const projectListed = await memoryEntryTool.handler({ action: 'list', scope: 'project', workingDirectory: root });

    expect(shown.content[0]?.text).toContain('Fridays are closed');
    expect(listed.content[0]?.text).toContain(entry.id);
    expect(projectListed.isError).toBe(true);
    expect(projectListed.content[0]?.text).toContain('scope project needs a project');
    expect(existsSync(getProjectOmcDir(root))).toBe(false);
  });

  it('from a folder outside git the default reads the library, and a link between library entries works', async () => {
    const folder = join(home, 'notes');
    mkdirSync(folder);
    process.chdir(folder);
    const entry = createEntry(globalWikiOf(home), entryInput);
    const other = createEntry(globalWikiOf(home), { title: 'Deploy freeze', body: 'Freeze on Fridays.', decidedOn: '2027-01-15' });

    const listed = await memoryEntryTool.handler({ action: 'list', workingDirectory: folder });
    const linked = await memoryEntryTool.handler({
      action: 'link',
      id: entry.id,
      relation: 'causes',
      to: other.id,
      evidence: 'Fridays are closed',
      workingDirectory: folder,
    });

    expect(listed.content[0]?.text).toContain(entry.id);
    expect(linked.isError).toBeUndefined();
    expect(linked.content[0]?.text).toBe(`Linked ${entry.id} -[CAUSES]-> ${other.id}.`);
    expect(existsSync(getProjectOmcDir(folder))).toBe(false);
  });

  it('in an off-record session neighbors of a library entry works, and a link is refused', async () => {
    const OFF_RECORD_REFUSAL = 'Memory writes are off. Turn them on with omc memory on, then start a new session.';
    const first = createEntry(globalWikiOf(home), entryInput);
    const second = createEntry(globalWikiOf(home), { title: 'Deploy freeze', body: 'Freeze on Fridays.', decidedOn: '2027-01-15' });
    const third = createEntry(globalWikiOf(home), { title: 'Deploy rollback', body: 'Roll back by hand.', decidedOn: '2027-01-15' });
    const linked = await memoryEntryTool.handler({
      action: 'link', id: first.id, relation: 'causes', to: second.id, evidence: 'Fridays are closed', workingDirectory: home,
    });
    expect(linked.isError).toBeUndefined();
    approveLibrary(first.id);
    approveLibrary(second.id);
    const before = readPage(globalWikiOf(home), first.id);

    doubles.refusal = OFF_RECORD_REFUSAL;
    const around = await memoryEntryTool.handler({ action: 'neighbors', id: second.id, workingDirectory: home });
    const refused = await memoryEntryTool.handler({
      action: 'link', id: first.id, relation: 'causes', to: third.id, evidence: 'Fridays are closed', workingDirectory: home,
    });

    expect(around.isError).toBeUndefined();
    expect(around.content[0]?.text).toContain(`hop 1: ${first.id} -[CAUSES]-> ${second.id}`);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toBe(OFF_RECORD_REFUSAL);
    expect(readPage(globalWikiOf(home), first.id)).toEqual(before);
  });
});

describe('memory_entry inside a project', () => {
  it('a relation between a project entry and a library entry is refused in either direction, and nothing changes', async () => {
    const project = join(base, 'project');
    mkdirSync(project);
    execFileSync('git', ['init', '-q'], { cwd: project });
    const projectEntry = createEntry(project, { title: 'Project deploy', body: 'Ship on Tuesdays.', decidedOn: '2027-01-15' }).id;
    const libraryEntry = createEntry(globalWikiOf(project), { title: 'Library deploy', body: 'Fridays are closed.', decidedOn: '2027-01-15' }).id;
    const projectBefore = readPage(project, projectEntry);
    const libraryBefore = readPage(globalWikiOf(project), libraryEntry);

    const fromProject = await memoryEntryTool.handler({
      action: 'link', id: projectEntry, relation: 'causes', to: libraryEntry, evidence: 'Ship on Tuesdays.', workingDirectory: project,
    });
    const fromLibrary = await memoryEntryTool.handler({
      action: 'link', scope: 'global', id: libraryEntry, relation: 'causes', to: projectEntry, evidence: 'Fridays are closed.', workingDirectory: project,
    });

    for (const result of [fromProject, fromLibrary]) {
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toBe('A relation between a project entry and a global library entry is refused. Nothing changed.');
    }
    expect(readPage(project, projectEntry)).toEqual(projectBefore);
    expect(readPage(globalWikiOf(project), libraryEntry)).toEqual(libraryBefore);
  });
});

describe('memory_save inside a project', () => {
  it('a save without scope in a project still goes to the project, with no reason', async () => {
    const project = join(base, 'project');
    mkdirSync(project);
    execFileSync('git', ['init', '-q'], { cwd: project });
    process.chdir(project);

    const outcome = await call(project, { title: 'Deploy', content: 'Ship on Tuesdays', decided_at: '2027-01-15' });

    expect(outcome.isError).toBe(false);
    expect(outcome.body?.status).toBe('saved');
    expect(outcome.body?.scope).toBeUndefined();
    expect(outcome.body?.reason).toBeUndefined();
    expect(outcome.body?.place).toBe(join(project, '.omc', 'wiki'));
    expect(libraryEntries()).toEqual([]);
  });
});

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMemoryPath, loadProjectMemory, saveProjectMemory } from '../../../hooks/project-memory/storage.js';
import { isServedByPage, type CustomNote } from '../../../hooks/project-memory/types.js';
import { getWikiDir, writePage } from '../../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiPage } from '../../../hooks/wiki/types.js';
import { atomicWriteJsonSync } from '../../../lib/atomic-write.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../../lib/file-lock.js';
import { approvableOf } from '../approvable.js';
import { approveEntry, revokeApproval } from '../approvals.js';
import { projectStorageKey, registerProject, resolveProject } from '../projects.js';
import { notReviewedItemsOf, notReviewedItemsReadOnlyOf, notReviewedListGapOf, removeNotReviewed, transitionStorePath } from '../transition.js';

// The list's writer is the real one, except for the one call a test makes fail.
vi.mock('../../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  return { ...actual, atomicWriteJsonSync: vi.fn(actual.atomicWriteJsonSync) };
});

// A test makes the wiki unreadable to show that the list reads no wiki page.
const wiki = vi.hoisted(() => ({ broken: false }));
vi.mock('../../../hooks/wiki/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../hooks/wiki/storage.js')>();
  const unreadable = (): never => {
    throw new Error('wiki unreadable');
  };
  return {
    ...actual,
    listPages: (...args: Parameters<typeof actual.listPages>) => (wiki.broken ? unreadable() : actual.listPages(...args)),
    readAllPages: (...args: Parameters<typeof actual.readAllPages>) => (wiki.broken ? unreadable() : actual.readAllPages(...args)),
  };
});

const SAVED_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_STATE_DIR', 'OMC_MEMORY'] as const;
const THURSDAYS = 'Deploy only on Thursdays';
const FRIDAYS = 'Deploy never on Fridays';
const MONDAYS = 'Deploy on Mondays only';
const MOVED_NOTE = 'Deploy notes moved to a page';
const MOVED_PAGE = 'deploy.md';
const MOVED_HASH = createHash('sha256').update(MOVED_NOTE).digest('hex');

let base = '';
let root = '';
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-transition-')));
  const home = join(base, 'home');
  mkdirSync(home);
  for (const key of SAVED_KEYS) saved[key] = process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(base, 'omc');
  delete process.env.OMC_STATE_DIR;
  root = join(base, 'project');
  mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  root = realpathSync.native(root);
  // Registered first, so the first write a start makes is the list's own.
  registerProject(root);
});

afterEach(() => {
  for (const key of SAVED_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(base, { recursive: true, force: true });
});

type Directive = ReturnType<typeof directive>;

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

function directive(id: string, text: string) {
  return { id, timestamp: 1, directive: text, source: 'explicit', priority: 'high' };
}

function manualNote(content: string) {
  return { timestamp: 2, source: 'manual', category: 'deploy', content };
}

/** The texts of the rules and notes the start shows as not reviewed, in order. */
async function notReviewed(): Promise<string[]> {
  return (await notReviewedItemsOf(root, Date.now())).map((item) => item.text);
}

/** The entries of the stored list of this project; none when the list has not been written. */
function storedList(): Array<{ entryId: string; sha256: string }> {
  const file = transitionStorePath();
  if (!existsSync(file)) return [];
  const store = JSON.parse(readFileSync(file, 'utf8')) as {
    projects: Record<string, { pending: Array<{ entryId: string; sha256: string }> }>;
  };
  const project = resolveProject(root);
  if (project === null) throw new Error('the project is not registered');
  return store.projects[projectStorageKey(project)]?.pending ?? [];
}

function approveDirective(item: Directive): void {
  const approvable = approvableOf({ kind: 'directive', directive: item as never });
  approveEntry(root, approvable.entryId, approvable.sha256);
}

describe('notReviewedItemsOf', () => {
  it('a new user: rules written after the first start are hidden until they are approved', async () => {
    expect(await notReviewed()).toEqual([]);
    expect(storedList()).toEqual([]);

    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)], customNotes: [manualNote('Deploy notes fact')] }));
    expect(await notReviewed()).toEqual([]);

    approveDirective(directive('d1', THURSDAYS));
    expect(await notReviewed()).toEqual([]);
  });

  it('an old user: rules the start showed before the first OMC_MEMORY=1 start keep showing as not reviewed, until they are approved', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)], customNotes: [manualNote('Deploy notes fact')] }));

    expect(await notReviewed()).toEqual([THURSDAYS, 'Deploy notes fact']);
    expect(await notReviewed()).toEqual([THURSDAYS, 'Deploy notes fact']);

    approveDirective(directive('d1', THURSDAYS));
    expect(await notReviewed()).toEqual(['Deploy notes fact']);
    expect(storedList().map((entry) => entry.entryId)).toEqual([
      approvableOf({ kind: 'note', note: manualNote('Deploy notes fact') as never }).entryId,
    ]);
  });

  it('an old user whose approval is revoked before any start: the rule does not come back as not reviewed', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS]);
    const approvable = approvableOf({ kind: 'directive', directive: directive('d1', THURSDAYS) as never });

    // What an approval does: the item leaves the list at once, so no start sees it between the approval and the revoke.
    approveDirective(directive('d1', THURSDAYS));
    await removeNotReviewed(root, [approvable.entryId], Date.now());
    expect(revokeApproval(root, approvable.entryId)).toBe(true);

    expect(await notReviewed()).toEqual([]);
  });

  it('a changed rule is hidden, and stays hidden when its old text is written again', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS]);

    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', FRIDAYS)] }));
    expect(await notReviewed()).toEqual([]);
    expect(storedList()).toEqual([]);

    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    expect(await notReviewed()).toEqual([]);
  });

  it('a changed manual note is hidden', async () => {
    await saveProjectMemory(root, projectMemory({ customNotes: [manualNote('Deploy notes fact')] }));
    expect(await notReviewed()).toEqual(['Deploy notes fact']);

    await saveProjectMemory(root, projectMemory({ customNotes: [manualNote('Deploy notes fact, edited')] }));
    expect(await notReviewed()).toEqual([]);
  });

  it('a rejected rule leaves the list and stays hidden', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS), directive('d2', FRIDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS, FRIDAYS]);

    await removeNotReviewed(root, ['d1'], Date.now());

    expect(await notReviewed()).toEqual([FRIDAYS]);
    expect(storedList()).toHaveLength(1);
  });

  it('rejects a rule before the list is stored, and the other rules stay on it', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS), directive('d2', FRIDAYS)] }));
    expect(existsSync(transitionStorePath())).toBe(false);

    await removeNotReviewed(root, ['d1'], Date.now());

    expect(await notReviewed()).toEqual([FRIDAYS]);
  });

  it('shows only rules and manual notes, not wiki pages that wait for approval', async () => {
    writePage(root, {
      filename: 'deploy.md',
      frontmatter: {
        title: 'Deploy',
        tags: [],
        created: '2026-01-02T00:00:00.000Z',
        updated: '2026-01-02T00:00:00.000Z',
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
        recall: true,
        recall_summary: 'Deploy on Thursday',
      },
      content: '\nBody of the page.\n',
    });
    expect(await notReviewed()).toEqual([]);
  });

  /** The page a move made: the note's text, in the lifecycle given. */
  function movedPage(lifecycle?: 'superseded' | 'withdrawn', supersededBy?: string): WikiPage {
    return {
      filename: MOVED_PAGE,
      frontmatter: {
        title: 'Deploy',
        tags: [],
        created: '2026-01-02T00:00:00.000Z',
        updated: '2026-01-02T00:00:00.000Z',
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
        ...(lifecycle === undefined ? {} : { lifecycle }),
        ...(supersededBy === undefined ? {} : { superseded_by: supersededBy }),
      },
      content: `\n${MOVED_NOTE}\n`,
    };
  }

  /** The note as omc memory consolidate leaves it: it names the page and the sha256 of the text that was moved. */
  function movedNote(): CustomNote {
    return { timestamp: 2, source: 'manual', category: 'deploy', content: MOVED_NOTE, moved: { page: MOVED_PAGE, sha256: MOVED_HASH } };
  }

  /** How the page of the move ends: replaced by another page, merged into one (archived), withdrawn, or deleted. */
  const PAGE_ENDINGS: Array<[string, () => void]> = [
    ['replaced by another page', () => {
      writePage(root, movedPage('superseded', 'deploy-fridays.md'));
      writePage(root, { ...movedPage(), filename: 'deploy-fridays.md', content: `\n${FRIDAYS}\n` });
    }],
    ['merged into another page', () => {
      const wikiDir = getWikiDir(root);
      mkdirSync(join(wikiDir, 'archive'), { recursive: true });
      renameSync(join(wikiDir, MOVED_PAGE), join(wikiDir, 'archive', MOVED_PAGE));
    }],
    ['withdrawn', () => {
      writePage(root, movedPage('withdrawn'));
    }],
    ['deleted', () => {
      rmSync(join(getWikiDir(root), MOVED_PAGE));
    }],
  ];

  it.each(PAGE_ENDINGS)('a moved note stays out when its page is %s, and the start does not show it', async (_label, end) => {
    process.env.OMC_MEMORY = '1';
    writePage(root, movedPage());
    await saveProjectMemory(root, projectMemory({ customNotes: [movedNote()] }));

    // The first take happens while the page serves the note: the list keeps it, the start does not show it.
    expect(await notReviewed()).toEqual([]);

    end();

    expect(isServedByPage(root, movedNote())).toBe(true);
    expect(await notReviewed()).toEqual([]);
  });

  it('the move undone gives the note back, and a withdrawn page alone does not', async () => {
    process.env.OMC_MEMORY = '1';
    writePage(root, movedPage('withdrawn'));
    await saveProjectMemory(root, projectMemory({ customNotes: [movedNote()] }));
    expect(await notReviewed()).toEqual([]);

    // What consolidate --undo leaves on the note: the mark is gone, and the text is the one it was.
    await saveProjectMemory(root, projectMemory({ customNotes: [manualNote(MOVED_NOTE)] }));
    expect(await notReviewed()).toEqual([MOVED_NOTE]);
  });

  it('a second computer: its own first start takes its own list, and a rule that arrives later stays hidden', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS]);

    // The second computer has its own OMC state, so the list of the first one is not there.
    process.env.OMC_HOME = join(base, 'omc-second');
    registerProject(root);
    expect(await notReviewed()).toEqual([THURSDAYS]);

    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS), directive('d2', FRIDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS]);
  });

  it('while another holder has the list, a start writes nothing and still shows the items it can read', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    mkdirSync(dirname(transitionStorePath()), { recursive: true });
    // A second holder of the list lock: the start waits for it, gives up, and must not write the list.
    const held = acquireFileLockSync(lockPathFor(transitionStorePath()));
    if (held === null) throw new Error('the test could not hold the list lock');

    try {
      expect(await notReviewed()).toEqual([THURSDAYS]);
      expect(existsSync(transitionStorePath())).toBe(false);
    } finally {
      releaseFileLockSync(held);
    }
  }, 20_000);

  it('a caller that has read the memory and the approvals passes them on, and an approvals read that failed shows nothing', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    const memory = await loadProjectMemory(root);

    expect((await notReviewedItemsReadOnlyOf(root, Date.now(), { memory, approved: new Map() })).map((item) => item.text)).toEqual([THURSDAYS]);
    expect(await notReviewedItemsOf(root, Date.now(), { memory, approved: null })).toEqual([]);
  });

  it('two calls in one process keep the list of the first one: a rule written between them is not taken into it', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS]);

    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS), directive('d2', FRIDAYS)] }));
    const [first, second] = await Promise.all([notReviewedItemsOf(root, Date.now()), notReviewedItemsOf(root, Date.now())]);

    expect(first.map((item) => item.text)).toEqual([THURSDAYS]);
    expect(second.map((item) => item.text)).toEqual([THURSDAYS]);
    expect(storedList()).toHaveLength(1);
  });

  it('an item missing from the memory stays on the list and shows again when it returns', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS), directive('d2', FRIDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS, FRIDAYS]);

    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d2', FRIDAYS)] }));
    expect(await notReviewed()).toEqual([FRIDAYS]);
    expect(storedList()).toHaveLength(2);

    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS), directive('d2', FRIDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS, FRIDAYS]);
  });

  it('a conflicted rule is taken and shown, and stays on the list while it is conflicted', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [{ ...directive('d1', THURSDAYS), conflicted: true, conflict_with: ['d2'] }] }));
    expect(await notReviewed()).toEqual([THURSDAYS]);

    await saveProjectMemory(root, projectMemory({ userDirectives: [{ ...directive('d1', THURSDAYS), conflicted: true, conflict_with: ['d2'] }] }));
    expect(await notReviewed()).toEqual([THURSDAYS]);
    expect(storedList()).toHaveLength(1);
  });

  it('reads no wiki page: an unreadable wiki leaves the rules and the list as they are', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));

    wiki.broken = true;
    try {
      expect(await notReviewed()).toEqual([THURSDAYS]);
    } finally {
      wiki.broken = false;
    }
  });

  it('an unreadable project memory file takes no list and shows nothing', async () => {
    mkdirSync(dirname(getMemoryPath(root)), { recursive: true });
    writeFileSync(getMemoryPath(root), '{ not json');

    expect(await notReviewed()).toEqual([]);
    expect(existsSync(transitionStorePath())).toBe(false);

    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS]);
  });

  it('an unreadable project memory file shows nothing and leaves the stored list as it is', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS]);
    const before = readFileSync(transitionStorePath(), 'utf8');

    writeFileSync(getMemoryPath(root), '{ not json');
    expect(await notReviewed()).toEqual([]);
    expect(readFileSync(transitionStorePath(), 'utf8')).toBe(before);
  });

  it('the read-only variant shows what the writing one shows, and writes nothing', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    expect((await notReviewedItemsReadOnlyOf(root, Date.now())).map((item) => item.text)).toEqual([THURSDAYS]);
    expect(existsSync(transitionStorePath())).toBe(false);

    expect(await notReviewed()).toEqual([THURSDAYS]);
    const before = readFileSync(transitionStorePath(), 'utf8');
    approveDirective(directive('d1', THURSDAYS));

    expect((await notReviewedItemsReadOnlyOf(root, Date.now())).map((item) => item.text)).toEqual([]);
    expect(readFileSync(transitionStorePath(), 'utf8')).toBe(before);
  });

  it('a damaged list is left unchanged and shows nothing', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    mkdirSync(join(transitionStorePath(), '..'), { recursive: true });
    writeFileSync(transitionStorePath(), '{ not json');

    expect(await notReviewed()).toEqual([]);
    expect(readFileSync(transitionStorePath(), 'utf8')).toBe('{ not json');
  });

  it('a list that cannot be written shows the current unapproved items when it is taken for the first time', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    vi.mocked(atomicWriteJsonSync).mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    expect(await notReviewed()).toEqual([THURSDAYS]);
    expect(storedList()).toEqual([]);
  });

  it('a list that cannot be written still shows the items it holds when one of them changes', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS), directive('d2', FRIDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS, FRIDAYS]);

    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS), directive('d2', MONDAYS)] }));
    vi.mocked(atomicWriteJsonSync).mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    expect(await notReviewed()).toEqual([THURSDAYS]);
    expect(storedList()).toHaveLength(2);
  });
});

describe('notReviewedListGapOf', () => {
  // Root and Windows ignore the directory mode or the write bit, so the gap cannot be shown there.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports a list whose directory is read-only, though the list file itself is writable', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS]);
    const dir = dirname(transitionStorePath());
    chmodSync(dir, 0o500);
    try {
      expect(notReviewedListGapOf()?.detail).toContain('cannot be written');
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

describe('not-reviewed list shape', () => {
  const SHA = 'a'.repeat(64);

  // The key under which this project's list is stored.
  function projectKey(): string {
    const project = resolveProject(root);
    if (project === null) throw new Error('the project is not registered');
    return projectStorageKey(project);
  }

  const BROKEN_LISTS: Array<[string, () => unknown]> = [
    ['a wrong schemaVersion', () => ({ schemaVersion: 2, projects: {} })],
    ['no projects object', () => ({ schemaVersion: 1 })],
    ['a projects list instead of an object', () => ({ schemaVersion: 1, projects: [] })],
    ['a list instead of the document', () => []],
    ['a project record that is a list', () => ({ schemaVersion: 1, projects: { [projectKey()]: [] } })],
    ['a project record with no pending list', () => ({ schemaVersion: 1, projects: { [projectKey()]: {} } })],
    ['a pending object instead of a list', () => ({ schemaVersion: 1, projects: { [projectKey()]: { pending: {} } } })],
    ['an empty entry identifier', () => ({ schemaVersion: 1, projects: { [projectKey()]: { pending: [{ entryId: '', sha256: SHA }] } } })],
    ['an uppercase sha256', () => ({ schemaVersion: 1, projects: { [projectKey()]: { pending: [{ entryId: 'deploy-thursday.md', sha256: SHA.toUpperCase() }] } } })],
    ['a pending entry with no sha256', () => ({ schemaVersion: 1, projects: { [projectKey()]: { pending: [{ entryId: 'deploy-thursday.md' }] } } })],
    ['a broken record under a __proto__ key', () => ({ schemaVersion: 1, projects: { ['__proto__']: [] } })],
  ];

  it.each(BROKEN_LISTS)('shows nothing for a list with %s, and leaves it unchanged', async (_label, build) => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    mkdirSync(dirname(transitionStorePath()), { recursive: true });
    const damaged = JSON.stringify(build());
    writeFileSync(transitionStorePath(), damaged);

    expect(await notReviewed()).toEqual([]);
    expect(readFileSync(transitionStorePath())).toEqual(Buffer.from(damaged));
  });

  it('reads a list with unknown keys in the document, the project record and the entries', async () => {
    await saveProjectMemory(root, projectMemory({ userDirectives: [directive('d1', THURSDAYS)] }));
    expect(await notReviewed()).toEqual([THURSDAYS]);

    const list = JSON.parse(readFileSync(transitionStorePath(), 'utf8')) as {
      note?: string;
      projects: Record<string, { note?: string; pending: Array<{ note?: string }> }>;
    };
    list.note = 'kept';
    for (const record of Object.values(list.projects)) {
      record.note = 'kept';
      for (const entry of record.pending) entry.note = 'kept';
    }
    writeFileSync(transitionStorePath(), JSON.stringify(list));

    expect(await notReviewed()).toEqual([THURSDAYS]);
  });
});

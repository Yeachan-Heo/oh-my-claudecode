/**
 * Tests for reads at an earlier record time or world time (OMC_WIKI_HISTORY=1).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { writePage } from '../storage.js';
import { queryWiki } from '../query.js';
import { copyFileSync, mkdirSync, realpathSync, writeFileSync } from 'fs';
import { wikiHistoryTool, wikiListTool, wikiLookupTool, wikiQueryTool, wikiReadIndexTool, wikiReadTool } from '../../../tools/wiki-tools.js';
import { runWikiLifecycle } from '../lifecycle.js';
import { heldDays, worldDayOf } from '../past-time.js';
import { WIKI_SCHEMA_VERSION, type WikiPage } from '../types.js';

const CREATED = '2026-01-10T09:00:00.000Z';
const FIRST_WRITE = '2026-01-10T09:00:00.000Z';
const SECOND_WRITE = '2026-01-20T09:00:00.000Z';

type ReadArgs = { page: string; knownAsOf?: string; asOf?: string; revision?: number };

describe('reads at an earlier time (OMC_WIKI_HISTORY=1)', () => {
  let tempDir: string;
  let originalCwd: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousHistory: string | undefined;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.homedir(), 'wiki-past-time-'));
    originalCwd = process.cwd();
    // The wiki tools resolve the root from the process cwd, so run them inside the temp directory.
    process.chdir(tempDir);
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousHistory = process.env.OMC_WIKI_HISTORY;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_HISTORY = '1';
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    process.chdir(originalCwd);
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHistory === undefined) delete process.env.OMC_WIKI_HISTORY;
    else process.env.OMC_WIKI_HISTORY = previousHistory;
  });

  function writeRate(at: string, body: string, extra: Record<string, unknown> = {}): void {
    vi.setSystemTime(new Date(at));
    writePage(tempDir, {
      filename: 'rate.md',
      frontmatter: {
        title: 'Rate',
        tags: ['rate'],
        created: CREATED,
        updated: at,
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
        ...extra,
      },
      content: `\n# Rate\n\n${body}\n`,
    });
  }

  function readTool(args: ReadArgs) {
    return wikiReadTool.handler(args as Parameters<typeof wikiReadTool.handler>[0]);
  }

  function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
    return result.content.map(part => part.text ?? '').join('\n');
  }

  function indexRead(args: Record<string, unknown>) {
    return wikiReadIndexTool.handler(args as Parameters<typeof wikiReadIndexTool.handler>[0]);
  }

  it('reads a wiki page given by id at the asked time and by revision', async () => {
    writeRate(FIRST_WRITE, 'alpha text');
    writeRate(SECOND_WRITE, 'bravo text');

    const first = textOf(await indexRead({ id: 'wiki:rate', revision: 1 }));
    const at12 = textOf(await indexRead({ id: 'wiki:rate', knownAsOf: '2026-01-12T00:00:00.000Z' }));

    expect(first).toContain('alpha text');
    expect(first).not.toContain('bravo text');
    expect(at12).toContain('**Verdict:** value');
    expect(at12).toContain('alpha text');
  });

  it('refuses time arguments with a memory item id that is not a wiki page', async () => {
    const result = await indexRead({ id: 'note:5', knownAsOf: '2026-01-12T00:00:00.000Z' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('wiki:');
  });

  it('answers with the version recorded at the asked instant', async () => {
    writeRate(FIRST_WRITE, 'alpha text');
    writeRate(SECOND_WRITE, 'bravo text');

    const at12 = textOf(await readTool({ page: 'rate', knownAsOf: '2026-01-12T00:00:00.000Z' }));
    const at21 = textOf(await readTool({ page: 'rate', knownAsOf: '2026-01-21T00:00:00.000Z' }));

    expect(at12).toContain('alpha text');
    expect(at12).not.toContain('bravo text');
    expect(at21).toContain('bravo text');
    expect(at21).toContain('**Verdict:** value');
    expect(at21).toContain('**Coverage:** complete');
  });

  it('gives no version recorded before the last update of a page written before the switch', async () => {
    delete process.env.OMC_WIKI_HISTORY;
    writeRate(SECOND_WRITE, 'bravo text', { created: FIRST_WRITE });
    process.env.OMC_WIKI_HISTORY = '1';

    const before = textOf(await readTool({ page: 'rate', knownAsOf: '2026-01-15T00:00:00.000Z' }));

    expect(before).toContain('**Verdict:** no_recorded_assertion');
    expect(before).not.toContain('bravo text');
  });

  it('gives a withdrawn page its state without its text', async () => {
    writeRate(FIRST_WRITE, 'alpha text');
    writeRate(SECOND_WRITE, 'bravo text', { lifecycle: 'withdrawn' });

    const result = await readTool({ page: 'rate' });

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('**Lifecycle:** withdrawn');
    expect(textOf(result)).not.toContain('bravo text');
  });

  it('names the successor of a superseded page in a plain read', async () => {
    writeRate(SECOND_WRITE, 'bravo text', { lifecycle: 'superseded', superseded_by: 'rate-v2.md' });

    const text = textOf(await readTool({ page: 'rate' }));

    expect(text).toContain('**Lifecycle:** superseded by rate-v2.md');
    expect(text).toContain('bravo text');
  });

  it('lookup answers with the active page when an inactive page has the same title', async () => {
    writeRate(FIRST_WRITE, 'alpha text', { lifecycle: 'superseded', superseded_by: 'rate-v2.md' });
    writePage(tempDir, {
      filename: 'rate-v2.md',
      frontmatter: {
        title: 'Rate',
        tags: ['rate'],
        created: SECOND_WRITE,
        updated: SECOND_WRITE,
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\n# Rate\n\nbravo text\n',
    });

    const result = await wikiLookupTool.handler({ name: 'Rate', workingDirectory: tempDir });

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('bravo text');
    expect(textOf(result)).not.toContain('alpha text');
  });

  it('names the pages a query or a list cannot read at a time the history no longer keeps', async () => {
    for (let i = 0; i < 55; i++) {
      writeRate(new Date(Date.parse(FIRST_WRITE) + i * 60_000).toISOString(), `version ${i}`);
    }
    const knownAsOf = { knownAsOf: FIRST_WRITE };

    const query = textOf(await wikiQueryTool.handler({ query: 'version', ...knownAsOf } as Parameters<typeof wikiQueryTool.handler>[0]));
    const list = textOf(await wikiListTool.handler(knownAsOf as Parameters<typeof wikiListTool.handler>[0]));

    expect(query).toContain('Not retained at this time, so not searched or listed: rate.md');
    expect(list).toContain('Not retained at this time, so not searched or listed: rate.md');
  });

  it('reads a page archived by a merge through its file name', async () => {
    for (const [filename, title, text] of [['keep.md', 'Keep', 'keep text'], ['gone.md', 'Gone', 'gone text']] as const) {
      writePage(tempDir, {
        filename,
        frontmatter: {
          title,
          tags: [title.toLowerCase()],
          created: CREATED,
          updated: CREATED,
          sources: [],
          links: [],
          category: 'reference',
          confidence: 'medium',
          schemaVersion: WIKI_SCHEMA_VERSION,
        },
        content: `\n# ${title}\n\n${text}\n`,
      });
    }
    vi.setSystemTime(new Date('2026-01-12T09:00:00.000Z'));
    runWikiLifecycle(tempDir, {
      action: 'merge',
      page: 'keep.md',
      other: 'gone.md',
      expectedRevision: 1,
      requestId: 'req-merge-gone',
      reason: 'same',
    });

    const history = textOf(await wikiHistoryTool.handler({ page: 'gone.md' }));
    const at = textOf(await readTool({ page: 'gone.md', knownAsOf: '2026-01-11T09:00:00.000Z' }));

    expect(history).toContain('revision 1');
    expect(at).toContain('gone text');
  });

  it('reports no recorded assertion and a gap before the retained history', async () => {
    writeRate(FIRST_WRITE, 'alpha text');
    writeRate(SECOND_WRITE, 'bravo text');

    const text = textOf(await readTool({ page: 'rate', knownAsOf: '2026-01-09T00:00:00.000Z' }));

    expect(text).toContain('**Verdict:** no_recorded_assertion');
    expect(text).toContain('before_retained_history');
    expect(text).toContain('**Coverage:** incomplete');
  });

  it('reads a stored revision by its number', async () => {
    writeRate(FIRST_WRITE, 'alpha text');
    writeRate(SECOND_WRITE, 'bravo text');

    const first = textOf(await readTool({ page: 'rate', revision: 1 }));
    const second = textOf(await readTool({ page: 'rate', revision: 2 }));

    expect(first).toContain('alpha text');
    expect(second).toContain('bravo text');
  });

  it('answers ended when the asked world time is after valid_until', async () => {
    writeRate(FIRST_WRITE, 'alpha text', { valid_until: '2026-02-01T00:00:00.000Z' });

    const after = textOf(await readTool({ page: 'rate', asOf: '2026-02-05T00:00:00.000Z' }));
    const during = textOf(await readTool({ page: 'rate', asOf: '2026-01-15T00:00:00.000Z' }));

    expect(after).toContain('**Verdict:** ended');
    expect(during).toContain('**Verdict:** value');
  });

  it('answers withdrawn for a version recorded as withdrawn, and value for the one before it', async () => {
    writeRate(FIRST_WRITE, 'alpha text');
    writeRate(SECOND_WRITE, 'alpha text', { lifecycle: 'withdrawn', lifecycle_reason: 'wrong source' });

    const before = textOf(await readTool({ page: 'rate', knownAsOf: '2026-01-12T00:00:00.000Z' }));
    const after = textOf(await readTool({ page: 'rate', knownAsOf: '2026-01-21T00:00:00.000Z' }));

    expect(before).toContain('**Verdict:** value');
    expect(after).toContain('**Verdict:** withdrawn');
  });

  it('reports not_retained inside a folded range of the history', async () => {
    for (let i = 0; i < 53; i++) {
      writeRate(new Date(Date.parse(FIRST_WRITE) + i * 60_000).toISOString(), `version ${i}`);
    }

    const text = textOf(await readTool({ page: 'rate', knownAsOf: FIRST_WRITE }));

    expect(text).toContain('**Verdict:** not_retained');
    expect(text).toContain('retention_window');
  });

  it('refuses a time read with the switch off', async () => {
    writeRate(FIRST_WRITE, 'alpha text');
    delete process.env.OMC_WIKI_HISTORY;

    const result = await readTool({ page: 'rate', knownAsOf: '2026-01-12T00:00:00.000Z' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('OMC_WIKI_HISTORY=1');
  });

  it('reads a history file only inside the wiki for a page name with path parts', async () => {
    writeRate(FIRST_WRITE, 'first text');
    mkdirSync(path.join(tempDir, 'x'), { recursive: true });
    writeFileSync(path.join(tempDir, 'x', 'index.jsonl'), `${JSON.stringify({ revision: 1, recordedAt: FIRST_WRITE, supersededAt: SECOND_WRITE, sha256: 'decoy' })}\n`);

    const result = await wikiHistoryTool.handler({ page: '../../../x' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).not.toContain('revision 1');
  });

  it('refuses in wiki_history a name with path parts even when the wiki has a page that name reads to', async () => {
    writeRate(FIRST_WRITE, 'first text');
    writePage(tempDir, {
      filename: 'x.md',
      frontmatter: {
        title: 'X',
        tags: [],
        created: CREATED,
        updated: FIRST_WRITE,
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\n# X\n\nx text\n',
    });
    expect(textOf(await wikiHistoryTool.handler({ page: 'x' }))).toContain('revision 1');

    const result = await wikiHistoryTool.handler({ page: '../../../x' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('Wiki page not found: ../../../x');
  });

  it('refuses a time argument that is not an ISO date, in wiki_read', async () => {
    writeRate(FIRST_WRITE, 'first text');

    const result = await readTool({ page: 'rate', asOf: '1' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Not a date: 1');
  });

  it('says in the wiki_list heading which time each argument gives', async () => {
    writeRate(FIRST_WRITE, 'first text');

    const result = await wikiListTool.handler({ asOf: '2026-01-15T00:00:00.000Z' } as Parameters<typeof wikiListTool.handler>[0]);

    expect(textOf(result)).toContain('valid at 2026-01-15T00:00:00.000Z');
    expect(textOf(result)).toContain('as known now');
  });

  it('queries the pages as they were recorded at the asked instant', () => {
    writeRate(FIRST_WRITE, 'alpha text');
    writeRate(SECOND_WRITE, 'bravo text');

    const at12 = queryWiki(tempDir, 'alpha', { knownAsOf: '2026-01-12T00:00:00.000Z' });
    const at21 = queryWiki(tempDir, 'alpha', { knownAsOf: '2026-01-21T00:00:00.000Z' });

    expect(at12).toHaveLength(1);
    expect(at21).toHaveLength(0);
  });

  it('reads the other pages at an earlier time when a page file has path parts in its name', () => {
    writeRate(FIRST_WRITE, 'alpha text');
    // writePage refuses such a name; the copy is a page file of the wiki all the same.
    copyFileSync(path.join(tempDir, '.omc', 'wiki', 'rate.md'), path.join(tempDir, '.omc', 'wiki', 'release..notes.md'));

    const at12 = queryWiki(tempDir, 'alpha', { knownAsOf: '2026-01-12T00:00:00.000Z' });

    expect(at12.map(match => match.page.frontmatter.title)).toEqual(['Rate']);
  });
});

describe('world-time days of a version', () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fsp.mkdtemp(path.join(realpathSync.native(os.tmpdir()), 'past-time-days-'));
  });

  afterEach(async () => {
    await fsp.rm(tempRoot, { recursive: true, force: true });
  });

  /** A local noon: its local day is the same in every time zone. */
  const noon = (day: string): string => {
    const [year, month, date] = day.split('-').map(Number);
    return new Date(year, month - 1, date, 12).toISOString();
  };

  function version(frontmatter: Partial<WikiPage['frontmatter']>): WikiPage {
    return {
      filename: 'decision.md',
      frontmatter: {
        title: 'Decision',
        tags: [],
        created: noon('2026-01-10'),
        updated: noon('2026-01-10'),
        sources: [],
        links: [],
        category: 'decision',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
        ...frontmatter,
      },
      content: '\n# Decision\n\nText.\n',
    };
  }

  it('reads a stored date as it is and a timestamp on its local day', () => {
    expect(worldDayOf('2026-03-10')).toBe('2026-03-10');
    expect(worldDayOf(noon('2026-03-10'))).toBe('2026-03-10');
  });

  it('gives no day for text that is not a real date', () => {
    expect(worldDayOf('2026-02-30')).toBeNull();
    expect(worldDayOf('soon')).toBeNull();
  });

  it('holds a version from its valid_from to its valid_until, whatever the replacement day says', () => {
    const held = heldDays(tempRoot, version({ valid_from: '2026-03-10', valid_until: '2026-04-01' }), noon('2026-03-20'));

    expect(held).toEqual({ from: '2026-03-10', until: '2026-04-01' });
  });

  it('holds a version with no valid_from from its creation day', () => {
    expect(heldDays(tempRoot, version({}), null)).toEqual({ from: '2026-01-10', until: null });
  });

  it('ends a version that is no longer the current file on the day it was replaced', () => {
    const held = heldDays(tempRoot, version({ valid_from: '2026-03-01' }), noon('2026-03-20'));

    expect(held).toEqual({ from: '2026-03-01', until: '2026-03-20' });
  });

  it('gives no days when the start of the version cannot be read', () => {
    expect(heldDays(tempRoot, version({ created: 'not a date' }), null)).toBeNull();
  });
});

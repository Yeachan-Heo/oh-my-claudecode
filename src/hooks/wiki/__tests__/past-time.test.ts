/**
 * Tests for reads at an earlier record time or world time (OMC_WIKI_HISTORY=1).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import { writePage } from '../storage.js';
import { queryWiki } from '../query.js';
import { wikiReadIndexTool, wikiReadTool } from '../../../tools/wiki-tools.js';
import { WIKI_SCHEMA_VERSION } from '../types.js';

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

  it('queries the pages as they were recorded at the asked instant', () => {
    writeRate(FIRST_WRITE, 'alpha text');
    writeRate(SECOND_WRITE, 'bravo text');

    const at12 = queryWiki(tempDir, 'alpha', { knownAsOf: '2026-01-12T00:00:00.000Z' });
    const at21 = queryWiki(tempDir, 'alpha', { knownAsOf: '2026-01-21T00:00:00.000Z' });

    expect(at12).toHaveLength(1);
    expect(at21).toHaveLength(0);
  });
});

/**
 * Tests for `omc memory history <slug> [--as-of] [--known-as-of]` (OMC_WIKI_HISTORY=1).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fsp from 'fs/promises';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import path from 'path';
import os from 'os';
import { memoryHistoryCommand } from '../memory.js';
import { globalWikiOf } from '../../../features/memory/global.js';
import { writePage, type GlobalWiki } from '../../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION } from '../../../hooks/wiki/types.js';

describe('omc memory history', () => {
  let tempDir: string;
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;
  let previousHistory: string | undefined;

  beforeEach(async () => {
    tempDir = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'memory-history-cli-')));
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    previousHistory = process.env.OMC_WIKI_HISTORY;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    process.env.OMC_WIKI_HISTORY = '1';
    writePage(tempDir, {
      filename: 'rate.md',
      frontmatter: {
        title: 'Rate',
        tags: ['rate'],
        created: '2026-01-10T09:00:00.000Z',
        updated: '2026-01-10T09:00:00.000Z',
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\n# Rate\n\nfirst text\n',
    });
    writePage(tempDir, {
      filename: 'rate.md',
      frontmatter: {
        title: 'Rate',
        tags: ['rate'],
        created: '2026-01-10T09:00:00.000Z',
        updated: '2026-01-20T09:00:00.000Z',
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
      },
      content: '\n# Rate\n\nsecond text\n',
    });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHistory === undefined) delete process.env.OMC_WIKI_HISTORY;
    else process.env.OMC_WIKI_HISTORY = previousHistory;
  });

  function writeTwoVersions(filename: string, title: string): void {
    for (const [updated, text] of [['2026-01-10T09:00:00.000Z', 'first text'], ['2026-01-20T09:00:00.000Z', 'second text']] as const) {
      writePage(tempDir, {
        filename,
        frontmatter: {
          title,
          tags: [],
          created: '2026-01-10T09:00:00.000Z',
          updated,
          sources: [],
          links: [],
          category: 'reference',
          confidence: 'medium',
          schemaVersion: WIKI_SCHEMA_VERSION,
        },
        content: `\n# ${title}\n\n${text}\n`,
      });
    }
  }

  function capture() {
    const lines: string[] = [];
    const errors: string[] = [];
    return {
      lines,
      errors,
      logger: {
        log: (message?: unknown) => lines.push(String(message)),
        error: (message?: unknown) => errors.push(String(message)),
      },
    };
  }

  it('lists the stored versions of a page, newest first', async () => {
    const out = capture();

    const code = await memoryHistoryCommand(tempDir, 'rate', {}, out.logger);

    expect(code).toBe(0);
    const text = out.lines.join('\n');
    expect(text).toContain('revision 2 (current)');
    expect(text).toContain('revision 1 recorded 2026-01-10T09:00:00.000Z');
    expect(text.indexOf('revision 2')).toBeLessThan(text.indexOf('revision 1'));
  });

  it('prints the verdict for a read at a record time before the first version', async () => {
    const out = capture();

    const code = await memoryHistoryCommand(tempDir, 'rate', { knownAsOf: '2026-01-09T00:00:00.000Z' }, out.logger);

    expect(code).toBe(0);
    const text = out.lines.join('\n');
    expect(text).toContain('**Verdict:** no_recorded_assertion');
    expect(text).toContain('before_retained_history');
  });

  it('prints the text of the version a record time selects', async () => {
    const out = capture();

    const code = await memoryHistoryCommand(tempDir, 'rate', { knownAsOf: '2026-01-15T00:00:00.000Z' }, out.logger);

    expect(code).toBe(0);
    const text = out.lines.join('\n');
    expect(text).toContain('**Verdict:** value | **Revision:** 1');
    expect(text).toContain('first text');
    expect(text).not.toContain('second text');
  });

  it('refuses with the switch off', async () => {
    delete process.env.OMC_WIKI_HISTORY;
    const out = capture();

    const code = await memoryHistoryCommand(tempDir, 'rate', {}, out.logger);

    expect(code).toBe(1);
    expect(out.errors.join('\n')).toContain('OMC_WIKI_HISTORY=1');
  });

  it('reports a missing page with exit code 1', async () => {
    const out = capture();

    const code = await memoryHistoryCommand(tempDir, 'missing', {}, out.logger);

    expect(code).toBe(1);
    expect(out.errors.join('\n')).toContain('missing.md');
  });

  it('answers ended for a world time after valid_until', async () => {
    writePage(tempDir, {
      filename: 'lease.md',
      frontmatter: {
        title: 'Lease',
        tags: ['lease'],
        created: '2026-01-10T09:00:00.000Z',
        updated: '2026-01-10T09:00:00.000Z',
        sources: [],
        links: [],
        category: 'reference',
        confidence: 'medium',
        schemaVersion: WIKI_SCHEMA_VERSION,
        valid_until: '2026-02-01T00:00:00.000Z',
      },
      content: '\n# Lease\n\nbody\n',
    });
    const out = capture();

    const code = await memoryHistoryCommand(tempDir, 'lease', { asOf: '2026-03-01T00:00:00.000Z' }, out.logger);

    expect(code).toBe(0);
    expect(out.lines.join('\n')).toContain('**Verdict:** ended');
  });

  it('refuses a page name with path parts and reads no history file outside the wiki', async () => {
    await fsp.mkdir(path.join(tempDir, 'x'), { recursive: true });
    await fsp.writeFile(path.join(tempDir, 'x', 'index.jsonl'), `${JSON.stringify({ revision: 1, recordedAt: '2026-01-10T09:00:00.000Z', supersededAt: '2026-01-20T09:00:00.000Z', sha256: 'decoy' })}\n`);
    await fsp.writeFile(path.join(tempDir, 'x', '1.md'), 'DECOY CONTENT');
    const cases: Array<{ asOf?: string; knownAsOf?: string }> = [{}, { knownAsOf: '2026-01-15T00:00:00.000Z' }];
    for (const options of cases) {
      const out = capture();

      const code = await memoryHistoryCommand(tempDir, '../../../x', options, out.logger);

      expect(code).toBe(1);
      expect(out.errors.join('\n')).toContain('Wiki page not found');
      const printed = [...out.lines, ...out.errors].join('\n');
      expect(printed).not.toContain('decoy');
      expect(printed).not.toContain('DECOY CONTENT');
    }
  });

  it('refuses a name with path parts even when the wiki has a page that name reads to', async () => {
    writeTwoVersions('x.md', 'X');
    const out = capture();

    const code = await memoryHistoryCommand(tempDir, '../../../x', {}, out.logger);

    expect(code).toBe(1);
    expect(out.errors.join('\n')).toContain('Wiki page not found: ../../../x');
    expect(out.lines.join('\n')).not.toContain('revision');
  });

  it('reads the history of a page whose filename is the name given without .md', async () => {
    writeTwoVersions('my_page.md', 'My page');
    const out = capture();

    const code = await memoryHistoryCommand(tempDir, 'my_page', {}, out.logger);

    expect(code).toBe(0);
    expect(out.lines.join('\n')).toContain('revision 2 (current)');
  });

  it('refuses an as-of value that is not an ISO date', async () => {
    const out = capture();

    const code = await memoryHistoryCommand(tempDir, 'rate', { asOf: '1' }, out.logger);

    expect(code).toBe(1);
    expect(out.errors.join('\n')).toContain('Not a date: 1');
  });
});

describe('omc memory history --global', () => {
  let base: string;
  let project: string;
  let library: GlobalWiki;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_WIKI_HISTORY']) saved.set(key, process.env[key]);
    base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'memory-history-global-')));
    const home = path.join(base, 'home');
    mkdirSync(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_HOME = path.join(base, 'omc-home');
    process.env.OMC_WIKI_HISTORY = '1';
    project = path.join(base, 'project');
    mkdirSync(project);
    library = globalWikiOf(project);
  });

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    saved.clear();
    rmSync(base, { recursive: true, force: true });
  });

  function writeLibraryVersions(): void {
    for (const [updated, text] of [['2026-01-10T09:00:00.000Z', 'first text'], ['2026-01-20T09:00:00.000Z', 'second text']] as const) {
      writePage(library, {
        filename: 'rate.md',
        frontmatter: {
          title: 'Rate',
          tags: [],
          created: '2026-01-10T09:00:00.000Z',
          updated,
          sources: [],
          links: [],
          category: 'reference',
          confidence: 'medium',
          schemaVersion: WIKI_SCHEMA_VERSION,
        },
        content: `\n# Rate\n\n${text}\n`,
      });
    }
  }

  function capture() {
    const lines: string[] = [];
    const errors: string[] = [];
    return {
      lines,
      errors,
      logger: {
        log: (message?: unknown) => lines.push(String(message)),
        error: (message?: unknown) => errors.push(String(message)),
      },
    };
  }

  it('lists the stored versions of a page in the global library, newest first', async () => {
    writeLibraryVersions();
    const out = capture();

    const code = await memoryHistoryCommand(library, 'rate', {}, out.logger);

    expect(code).toBe(0);
    const text = out.lines.join('\n');
    expect(text).toContain('revision 2 (current)');
    expect(text).toContain('revision 1 recorded 2026-01-10T09:00:00.000Z');
    expect(text.indexOf('revision 2')).toBeLessThan(text.indexOf('revision 1'));
  });

  it('prints the text a record time selects from the global library history', async () => {
    writeLibraryVersions();
    const out = capture();

    const code = await memoryHistoryCommand(library, 'rate', { knownAsOf: '2026-01-15T00:00:00.000Z' }, out.logger);

    expect(code).toBe(0);
    const text = out.lines.join('\n');
    expect(text).toContain('**Verdict:** value | **Revision:** 1');
    expect(text).toContain('first text');
    expect(text).not.toContain('second text');
  });

  it('does not find a library page in the project wiki', async () => {
    writeLibraryVersions();
    const out = capture();

    const code = await memoryHistoryCommand(project, 'rate', {}, out.logger);

    expect(code).toBe(1);
    expect(out.errors.join('\n')).toContain('Wiki page not found: rate.md');
    expect(out.lines.join('\n')).not.toContain('revision');
  });
});

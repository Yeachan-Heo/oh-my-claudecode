/**
 * Import of gbrain pages into the project wiki: the preview, the limit, the resume from the state file, a changed page, the loop guard,
 * a state file that cannot be read, paging past an incomplete row, a title held by another page, and a run of failing reads. The gbrain
 * command is a fake that answers `list` and `get` from files; `list` answers the page that follows a `--updated-after` cursor from its own file.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importGbrainPages } from '../gbrain-import.js';
import { ingestKnowledge } from '../../../hooks/wiki/ingest.js';
import { addBlacklistEntry } from '../../../lib/memory-guard/blacklist.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { deletePage, listPages, readPage, resolvePageFilename } from '../../../hooks/wiki/storage.js';

const FAKE_GBRAIN = `#!/bin/sh
printf '%s\\n' "$*" >> "$GBRAIN_LOG"
case "$1" in
  list)
    after=""
    while [ $# -gt 0 ]; do
      if [ "$1" = "--updated-after" ]; then after="$2"; fi
      shift
    done
    if [ -z "$after" ]; then cat "$GBRAIN_DIR/list.json"; else cat "$GBRAIN_DIR/after-$after.json"; fi
    ;;
  get) cat "$GBRAIN_DIR/$2.json" ;;
  *) exit 2 ;;
esac
`;

let root: string;
let project: string;
let fakeDir: string;
let bin: string;
let log: string;

function listing(rows: Array<{ slug: string; updated: string; type?: string; title?: string }>): void {
  writeFileSync(join(fakeDir, 'list.json'), JSON.stringify(rows.map(row => ({
    slug: row.slug,
    type: row.type ?? 'person',
    title: row.title ?? row.slug,
    updated_at_iso: row.updated,
  }))));
}

function pageFile(slug: string, compiledTruth: string, timeline = '', title = slug): void {
  writeFileSync(join(fakeDir, `${slug}.json`), JSON.stringify({
    slug,
    type: 'person',
    title,
    compiled_truth: compiledTruth,
    timeline,
    tags: ['team'],
    frontmatter: {},
  }));
}

function calls(): string[] {
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function wikiTitles(): string[] {
  return listPages(project);
}

/** The text of every wiki page of the project, in one string. */
function wikiText(): string {
  return listPages(project).map(name => readPage(project, name)?.content ?? '').join('\n');
}

const stateFile = (): string => join(project, '.omc', 'state', 'memory-import', 'gbrain.json');

const at = (minute: number): string => new Date(Date.UTC(2026, 11, 1) + minute * 60_000).toISOString();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-gbrain-import-'));
  project = join(root, 'project');
  mkdirSync(project);
  // A git repository gives the fixture its own state root, as in the other memory tests.
  execFileSync('git', ['init', '-q', project]);
  fakeDir = join(root, 'fake');
  mkdirSync(fakeDir);
  bin = join(root, 'gbrain');
  log = join(root, 'calls.log');
  writeFileSync(bin, FAKE_GBRAIN);
  chmodSync(bin, 0o755);
  vi.stubEnv('GBRAIN_LOG', log);
  vi.stubEnv('GBRAIN_DIR', fakeDir);
  listing([
    { slug: 'people-ana', updated: '2026-12-01T10:00:00.000Z' },
    { slug: 'deals-acme', updated: '2026-12-02T10:00:00.000Z' },
    { slug: 'omc/obs/source/1', updated: '2026-12-03T10:00:00.000Z' },
  ]);
  pageFile('people-ana', 'Ana runs the platform team.', '- 2026-12-01: joined');
  pageFile('deals-acme', 'Acme is in negotiation.');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const base = () => ({ projectRoot: project, bin, ownPrefix: 'omc' });

describe('importGbrainPages', () => {
  it('stops at a page on the memory blacklist and neither writes nor records it', async () => {
    vi.stubEnv('OMC_MEMORY_GUARD', '1');
    addBlacklistEntry(project, { pattern: 'in negotiation', kind: 'substring', reason: 'test' });
    await expect(importGbrainPages({ ...base(), apply: true })).rejects.toThrow(/^BLACKLISTED:bl-[0-9a-f]{8} in import item import:gbrain:\S+ "deals-acme"$/);
    expect(wikiText()).toContain('Ana runs the platform team.');
    expect(wikiText()).not.toContain('Acme');
    // Only the page written before the refusal is recorded.
    expect(JSON.parse(readFileSync(stateFile(), 'utf8')).keys).toHaveLength(1);
  });

  it('previews without writing: 2 new, 1 own export, no wiki page', async () => {
    const report = await importGbrainPages({ ...base(), apply: false });
    expect(report).toMatchObject({ listed: 3, fresh: 2, own: 1, wikiPagesWritten: 0 });
    expect(calls()).toEqual(['list --json --sort updated_asc --limit 100']);
    expect(wikiTitles()).toEqual([]);
  });

  it('applies up to the limit, then the next run takes the next page', async () => {
    const first = await importGbrainPages({ ...base(), apply: true, limit: 1 });
    expect(first.wikiPagesWritten).toBe(1);
    expect(wikiTitles()).toHaveLength(1);
    const second = await importGbrainPages({ ...base(), apply: true, limit: 1 });
    expect(second.wikiPagesWritten).toBe(1);
    expect(wikiTitles()).toHaveLength(2);
    const third = await importGbrainPages({ ...base(), apply: true, limit: 1 });
    expect(third.wikiPagesWritten).toBe(0);
    expect(third.fresh).toBe(0);
  });

  it('replaces its own page when gbrain changes it, and does not append a copy', async () => {
    await importGbrainPages({ ...base(), apply: true });
    pageFile('people-ana', 'Ana now leads the team.');
    listing([
      { slug: 'people-ana', updated: '2026-12-09T10:00:00.000Z' },
      { slug: 'deals-acme', updated: '2026-12-02T10:00:00.000Z' },
      { slug: 'omc/obs/source/1', updated: '2026-12-03T10:00:00.000Z' },
    ]);
    const again = await importGbrainPages({ ...base(), apply: true });
    expect(again.wikiPagesWritten).toBe(1);
    expect(again.fresh).toBe(1);
    expect(wikiTitles()).toHaveLength(2);
    const ana = readPage(project, resolvePageFilename(project, 'people-ana'));
    expect(ana?.content).toContain('Ana now leads the team.');
    expect(ana?.content).not.toContain('Ana runs the platform team.');
    expect(ana?.content).not.toContain('## Update');
  });

  it('keeps the sections added after the import when gbrain changes the page, and replaces only the gbrain part', async () => {
    await importGbrainPages({ ...base(), apply: true });
    ingestKnowledge(project, { title: 'people-ana', content: 'Ana led the Q4 review.', tags: ['review'], category: 'reference', sources: ['session-2'] });
    pageFile('people-ana', 'Ana now leads the team.');
    listing([
      { slug: 'people-ana', updated: '2026-12-09T10:00:00.000Z' },
      { slug: 'deals-acme', updated: '2026-12-02T10:00:00.000Z' },
      { slug: 'omc/obs/source/1', updated: '2026-12-03T10:00:00.000Z' },
    ]);
    const again = await importGbrainPages({ ...base(), apply: true });
    expect(again.wikiPagesWritten).toBe(1);
    const ana = readPage(project, resolvePageFilename(project, 'people-ana'));
    expect(ana?.content).toContain('Ana now leads the team.');
    expect(ana?.content).not.toContain('Ana runs the platform team.');
    expect(ana?.content).toContain('## Update');
    expect(ana?.content.split('Ana led the Q4 review.')).toHaveLength(2);
  });

  it('writes a gbrain page beside a page of the same title that someone else wrote', async () => {
    ingestKnowledge(project, { title: 'Ana', content: 'Written by hand.', tags: ['manual'], category: 'reference', sources: ['manual'] });
    pageFile('people-ana', 'Ana runs the platform team.', '', 'Ana');
    listing([{ slug: 'people-ana', updated: '2026-12-01T10:00:00.000Z', title: 'Ana' }]);
    const report = await importGbrainPages({ ...base(), apply: true });
    expect(report.wikiPagesWritten).toBe(1);
    expect(wikiTitles()).toHaveLength(2);
    const manual = readPage(project, resolvePageFilename(project, 'Ana'));
    expect(manual?.content).toContain('Written by hand.');
    expect(manual?.content).not.toContain('Ana runs the platform team.');
    expect(manual?.frontmatter.tags).toEqual(['manual']);
    expect(wikiText()).toContain('Ana runs the platform team.');
  });

  it('keeps two gbrain pages with one title apart', async () => {
    pageFile('ana-one', 'First Ana page.', '', 'Ana');
    pageFile('ana-two', 'Second Ana page.', '', 'Ana');
    listing([
      { slug: 'ana-one', updated: '2026-12-01T10:00:00.000Z', title: 'Ana' },
      { slug: 'ana-two', updated: '2026-12-01T11:00:00.000Z', title: 'Ana' },
    ]);
    const report = await importGbrainPages({ ...base(), apply: true });
    expect(report.wikiPagesWritten).toBe(2);
    expect(wikiTitles()).toHaveLength(2);
    expect(wikiText()).toContain('First Ana page.');
    expect(wikiText()).toContain('Second Ana page.');
  });

  it('never reads a page under the export prefix, in any letter case', async () => {
    listing([{ slug: 'OMC/Obs/x', updated: '2026-12-03T10:00:00.000Z' }]);
    const report = await importGbrainPages({ ...base(), apply: true });
    expect(report.own).toBe(1);
    expect(calls().some(line => line.startsWith('get '))).toBe(false);
  });

  it('keeps listing past a full page that holds an incomplete row', async () => {
    const rows: Array<Record<string, unknown>> = [{ slug: 'page-000', type: 'person', title: 'Incomplete' }];
    for (let i = 1; i < 100; i += 1) {
      const slug = `page-${String(i).padStart(3, '0')}`;
      rows.push({ slug, type: 'person', title: slug, updated_at_iso: at(i) });
      pageFile(slug, `Text ${i}.`);
    }
    writeFileSync(join(fakeDir, 'list.json'), JSON.stringify(rows));
    writeFileSync(join(fakeDir, `after-${at(99)}.json`), JSON.stringify([
      { slug: 'page-100', type: 'person', title: 'page-100', updated_at_iso: at(100) },
    ]));
    pageFile('page-100', 'Text 100.');
    const report = await importGbrainPages({ ...base(), apply: true });
    expect(report.listed).toBe(100);
    expect(report.wikiPagesWritten).toBe(100);
    expect(calls().filter(line => line.includes('--updated-after'))).toHaveLength(1);
  });

  it('stops after five gbrain get failures in a row, and records none of them', async () => {
    const rows = ['a', 'b', 'c', 'd', 'e', 'f'].map((letter, index) => ({ slug: `missing-${letter}`, updated: at(index + 1) }));
    listing(rows);
    await expect(importGbrainPages({ ...base(), apply: true })).rejects.toThrow('gbrain get failed 5 times in a row');
    expect(calls().filter(line => line.startsWith('get '))).toHaveLength(5);
    expect(existsSync(stateFile())).toBe(false);
    expect(wikiTitles()).toEqual([]);
  });

  describe('private blocks', () => {
    /** The name and text of every file the import wrote: pages, index, log and state. */
    function storedText(): string {
      const files = readdirSync(getOmcRoot(project), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
      return files.map(entry => `${entry.name}\n${readFileSync(join(entry.parentPath, entry.name), 'utf8')}`).join('\n');
    }

    function onePage(compiledTruth: string, timeline = '', title = 'Ana'): void {
      pageFile('people-ana', compiledTruth, timeline, title);
      listing([{ slug: 'people-ana', updated: '2026-12-01T10:00:00.000Z', title }]);
    }

    it('are kept out of the page, its title, its links, the index and the log with OMC_PRIVATE_TAGS=1', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      onePage(
        'Ana runs the team. <private>Hidden body, see [[Hidden Link]].</private>',
        '- joined\n- <private>hidden event</private>',
        'Ana <private>hidden title</private>',
      );
      const report = await importGbrainPages({ ...base(), apply: true });
      expect(report.wikiPagesWritten).toBe(1);
      const page = readPage(project, resolvePageFilename(project, 'Ana'));
      expect(page?.content).toContain('Ana runs the team.');
      expect(page?.content).toContain('## Timeline\n\n- joined');
      expect(page?.frontmatter.links).toEqual([]);
      expect(storedText()).not.toMatch(/hidden|private>/i);
    });

    it('are removed when they start in the compiled truth and end in the timeline', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      onePage('Ana runs the team. <private>hidden start', 'hidden end</private>\n- joined');
      await importGbrainPages({ ...base(), apply: true });
      expect(wikiText()).toContain('Ana runs the team.\n\n## Timeline\n\n- joined');
      expect(storedText()).not.toMatch(/hidden|private>/i);
    });

    it('are kept out of the type line', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      onePage('Ana runs the team.');
      const file = join(fakeDir, 'people-ana.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), type: 'person<private>hidden [[X]]</private>' }));
      await importGbrainPages({ ...base(), apply: true });
      expect(wikiText()).toContain('Type: person\n');
      expect(storedText()).not.toMatch(/hidden|private>/i);
    });

    it('leave the title of the listing when nothing is left of the title of the page', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      onePage('Ana runs the team.', '', '<private>hidden title</private>');
      listing([{ slug: 'people-ana', updated: '2026-12-01T10:00:00.000Z', title: 'Ana <private>hidden title</private>' }]);
      await importGbrainPages({ ...base(), apply: true });
      expect(readPage(project, resolvePageFilename(project, 'Ana'))?.frontmatter.title.trim()).toBe('Ana');
      expect(storedText()).not.toMatch(/hidden|private>/i);
    });

    it('clear the page of an earlier import when the whole page turns private, and keep its updates', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      onePage('Hidden body.', '- hidden event');
      await importGbrainPages({ ...base(), apply: true });
      ingestKnowledge(project, { title: 'Ana', content: 'A local update.', tags: [], category: 'reference', sources: [] });
      pageFile('people-ana', '<private>Hidden body.</private>', '<private>- hidden event</private>', 'Ana');
      listing([{ slug: 'people-ana', updated: '2026-12-05T10:00:00.000Z', title: 'Ana' }]);
      const report = await importGbrainPages({ ...base(), apply: true });
      expect(report).toMatchObject({ wikiPagesWritten: 1, skippedEmpty: 0 });
      expect(wikiText()).toContain('A local update.');
      expect(storedText()).not.toMatch(/hidden|private>/i);
    });

    it('are cleared from the page of an earlier import when the title turns private too', async () => {
      onePage('Hidden body.');
      await importGbrainPages({ ...base(), apply: true });
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      pageFile('people-ana', 'Open part. <private>Hidden body.</private>', '', '<private>Ana</private>');
      listing([{ slug: 'people-ana', updated: '2026-12-05T10:00:00.000Z', title: '<private>Ana</private>' }]);
      await importGbrainPages({ ...base(), apply: true });
      expect(wikiTitles()).toEqual([resolvePageFilename(project, 'people-ana')]);
      expect(readPage(project, wikiTitles()[0])).toMatchObject({ frontmatter: { title: 'people-ana' }, content: expect.stringContaining('Open part.') });
      expect(wikiText()).not.toMatch(/hidden|private>/i);

      pageFile('people-ana', '<private>Hidden body.</private>', '', '<private>Ana</private>');
      listing([{ slug: 'people-ana', updated: '2026-12-06T10:00:00.000Z', title: '<private>Ana</private>' }]);
      expect(await importGbrainPages({ ...base(), apply: true })).toMatchObject({ wikiPagesWritten: 1, skippedEmpty: 0 });
      expect(wikiText()).not.toContain('Open part.');
    });

    it('are cleared from a page under its title and slug, also once the plain title is free', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      ingestKnowledge(project, { title: 'Ana', content: 'Written by hand.', tags: [], category: 'reference', sources: [] });
      onePage('Hidden body.');
      await importGbrainPages({ ...base(), apply: true });
      deletePage(project, resolvePageFilename(project, 'Ana'));
      pageFile('people-ana', '<private>Hidden body.</private>', '', 'Ana');
      listing([{ slug: 'people-ana', updated: '2026-12-05T10:00:00.000Z', title: 'Ana' }]);
      await importGbrainPages({ ...base(), apply: true });
      expect(wikiTitles()).toEqual([resolvePageFilename(project, 'Ana')]);
      expect(wikiText()).not.toMatch(/hidden/i);
    });

    it('are cleared from every earlier page, also when only the listing title or text past the length limit is private', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      const importAs = async (minute: number, title: string, listed: string, text: string): Promise<void> => {
        pageFile('people-ana', text, '', title);
        listing([{ slug: 'people-ana', updated: at(minute), title: listed }]);
        expect(await importGbrainPages({ ...base(), apply: true })).toMatchObject({ wikiPagesWritten: 1 });
      };
      await importAs(1, 'First', 'First', 'Hidden body.');
      await importAs(2, 'Second', 'Second', 'Hidden body.');
      expect(wikiTitles()).toHaveLength(2);
      await importAs(3, '', 'Third <private>name</private>', 'Open.');
      expect(wikiTitles()).toEqual([resolvePageFilename(project, 'Third')]);
      await importAs(4, 'Fourth', 'Fourth', `${'long '.repeat(4000)}<private>end</private>`);
      expect(wikiTitles()).toEqual([resolvePageFilename(project, 'Fourth')]);
      expect(wikiText()).not.toMatch(/hidden/i);
    });

    it('are not kept for a local update when the gbrain page holds an update heading itself', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      const text = 'Open.\n\n---\n\n## Update (2026-01-01)\n\nHidden update.';
      onePage(text);
      await importGbrainPages({ ...base(), apply: true });
      ingestKnowledge(project, { title: 'Ana', content: 'A local update.', tags: [], category: 'reference', sources: [] });
      pageFile('people-ana', `<private>${text}</private>`, '', 'Ana');
      listing([{ slug: 'people-ana', updated: at(9000), title: 'Ana' }]);
      await importGbrainPages({ ...base(), apply: true });
      expect(wikiText()).toContain('A local update.');
      expect(wikiText()).not.toMatch(/hidden/i);
    });

    it('are kept out when they span two tags', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      onePage('Ana runs the team.');
      const file = join(fakeDir, 'people-ana.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), tags: ['people', '<private>hidden', 'hidden too</private>'] }));
      await importGbrainPages({ ...base(), apply: true });
      expect(wikiText()).toContain('Tags: people');
      expect(storedText()).not.toMatch(/hidden|private>/i);
    });

    it('in a slug leave the page out, and it counts as not read', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      listing([{ slug: 'ana<private>hidden</private>', updated: '2026-12-01T10:00:00.000Z', title: 'Ana' }]);
      expect(await importGbrainPages({ ...base(), apply: true })).toMatchObject({ failed: 1, wikiPagesWritten: 0 });
      expect(wikiTitles()).toEqual([]);
    });

    it('are kept out of the tags line', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      onePage('Ana runs the team.');
      const file = join(fakeDir, 'people-ana.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), tags: ['team', 'lead<private>hidden</private>'] }));
      await importGbrainPages({ ...base(), apply: true });
      expect(wikiText()).toContain('Tags: team, lead\n');
    });

    it('are removed before a long page is cut', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      onePage(`<private>${'hidden '.repeat(3000)}</private>Ana runs the team.`);
      await importGbrainPages({ ...base(), apply: true });
      expect(wikiText()).toContain('Ana runs the team.');
      expect(wikiText()).not.toContain('[truncated]');
    });

    it('leave the slug as the title when nothing else is left of the title', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      onePage('Ana runs the team.', '', ' <private>hidden title</private> ');
      await importGbrainPages({ ...base(), apply: true });
      expect(readPage(project, resolvePageFilename(project, 'people-ana'))?.frontmatter.title).toBe('people-ana');
      expect(storedText()).not.toMatch(/hidden|private>/i);
    });

    it('make a page empty when nothing else is in it, and the page is not read again', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      onePage('<private>hidden body</private>', '<private>hidden event</private>');
      const report = await importGbrainPages({ ...base(), apply: true });
      expect(report).toMatchObject({ wikiPagesWritten: 0, skippedEmpty: 1 });
      expect(wikiTitles()).toEqual([]);
      const again = await importGbrainPages({ ...base(), apply: true });
      expect(again).toMatchObject({ known: 1, fresh: 0, skippedEmpty: 0 });
      expect(calls().filter(line => line.startsWith('get '))).toHaveLength(1);
    });

    it('do not make an unchanged page new again', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      onePage('Ana runs the team. <private>hidden</private>');
      await importGbrainPages({ ...base(), apply: true });
      expect(await importGbrainPages({ ...base(), apply: true })).toMatchObject({ known: 1, fresh: 0, wikiPagesWritten: 0 });
    });

    it('are not checked against the blacklist, since they are not stored', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', '1');
      vi.stubEnv('OMC_MEMORY_GUARD', '1');
      addBlacklistEntry(project, { pattern: 'in negotiation', kind: 'substring', reason: 'test' });
      onePage('Ana runs the team. <private>in negotiation</private>');
      expect((await importGbrainPages({ ...base(), apply: true })).wikiPagesWritten).toBe(1);
    });

    it('stay in the page and the title without the variable', async () => {
      vi.stubEnv('OMC_PRIVATE_TAGS', undefined);
      onePage('Ana. <private>kept body</private>', '- <private>kept event</private>', 'Ana <private>kept title</private>');
      const report = await importGbrainPages({ ...base(), apply: true });
      expect(report.wikiPagesWritten).toBe(1);
      expect(wikiText().trim()).toBe(
        '# Ana <private>kept title</private>\n\nSlug: people-ana\nType: person\nTags: team\n\n'
        + 'Ana. <private>kept body</private>\n\n## Timeline\n\n- <private>kept event</private>',
      );
    });
  });

  it('moves an unreadable state file aside and starts from nothing', async () => {
    mkdirSync(join(project, '.omc', 'state', 'memory-import'), { recursive: true });
    writeFileSync(stateFile(), '{not json');
    const report = await importGbrainPages({ ...base(), apply: true, limit: 1 });
    expect(report.wikiPagesWritten).toBe(1);
    const aside = readdirSync(join(project, '.omc', 'state', 'memory-import')).filter(name => name.startsWith('gbrain.json.corrupt-'));
    expect(aside).toHaveLength(1);
  });

  it('leaves an unreadable state file alone in a preview', async () => {
    mkdirSync(join(project, '.omc', 'state', 'memory-import'), { recursive: true });
    writeFileSync(stateFile(), '{not json');
    await importGbrainPages({ ...base(), apply: false });
    expect(readFileSync(stateFile(), 'utf8')).toBe('{not json');
  });
});

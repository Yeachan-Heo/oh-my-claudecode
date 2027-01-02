/**
 * Import of gbrain pages into the project wiki: the preview, the limit, the resume from the state file, a changed page, the loop guard,
 * a state file that cannot be read, paging past an incomplete row, a title held by another page, and a run of failing reads. The gbrain
 * command is a fake that answers `list` and `get` from files; `list` answers the page that follows a `--updated-after` cursor from its own file.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importGbrainPages } from '../gbrain-import.js';
import { ingestKnowledge } from '../../../hooks/wiki/ingest.js';
import { addBlacklistEntry } from '../../../lib/memory-guard/blacklist.js';
import { listPages, readPage, resolvePageFilename } from '../../../hooks/wiki/storage.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';

// The cursor file name keeps only characters a Windows file name can hold: a colon in the update time would name a stream, not a file.
const afterName = (updated: string): string => `after-${updated.replace(/[^0-9A-Za-z.-]/g, '_')}.json`;

// A Node script, so one fake runs on every platform: POSIX through its shebang, Windows through the package-bin shim below.
const FAKE_GBRAIN = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const dir = process.env.GBRAIN_DIR;
appendFileSync(process.env.GBRAIN_LOG, args.join(' ') + '\\n');
function answer(file) {
  try {
    process.stdout.write(readFileSync(file));
  } catch {
    process.stderr.write('no fixture: ' + file + '\\n');
    process.exit(1);
  }
}
if (args[0] === 'list') {
  const at = args.indexOf('--updated-after');
  answer(at === -1 ? join(dir, 'list.json') : join(dir, 'after-' + args[at + 1].replace(/[^0-9A-Za-z.-]/g, '_') + '.json'));
} else if (args[0] === 'get') {
  answer(join(dir, args[1] + '.json'));
} else {
  process.exit(2);
}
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
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-gbrain-import-')));
  project = join(root, 'project');
  mkdirSync(project);
  // A git repository gives the fixture its own state root, as in the other memory tests.
  execFileSync('git', ['init', '-q', project]);
  fakeDir = join(root, 'fake');
  mkdirSync(fakeDir);
  log = join(root, 'calls.log');
  if (process.platform === 'win32') {
    // An installed gbrain is a package bin behind a .cmd shim; the product starts its script through node.
    bin = join(root, 'gbrain.cmd');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ bin: { gbrain: 'gbrain.cjs' } }));
    writeFileSync(join(root, 'gbrain.cjs'), FAKE_GBRAIN);
    writeFileSync(bin, '@node "%~dp0\\gbrain.cjs" %*\r\n');
  } else {
    bin = join(root, 'gbrain');
    writeFileSync(bin, FAKE_GBRAIN);
    chmodSync(bin, 0o755);
  }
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
    // The first page is full: 100 rows, one incomplete, 98 own exports that are never read, and a last complete row that is an ordinary page.
    const rows: Array<Record<string, unknown>> = [{ slug: 'page-000', type: 'person', title: 'Incomplete' }];
    for (let i = 1; i < 99; i += 1) {
      rows.push({ slug: `omc/export-${String(i).padStart(3, '0')}`, type: 'person', title: 'Own export', updated_at_iso: at(i) });
    }
    rows.push({ slug: 'page-099', type: 'person', title: 'page-099', updated_at_iso: at(99) });
    writeFileSync(join(fakeDir, 'list.json'), JSON.stringify(rows));
    writeFileSync(join(fakeDir, afterName(at(99))), JSON.stringify([
      { slug: 'page-100', type: 'person', title: 'page-100', updated_at_iso: at(100) },
    ]));
    pageFile('page-099', 'Text 99.');
    pageFile('page-100', 'Text 100.');
    const report = await importGbrainPages({ ...base(), apply: true });
    expect(report).toMatchObject({ listed: 100, own: 98, fresh: 2, wikiPagesWritten: 2 });
    expect(calls()).toEqual([
      'list --json --sort updated_asc --limit 100',
      `list --json --sort updated_asc --limit 100 --updated-after ${at(99)} --updated-after-slug page-099`,
      'get page-099 --json',
      'get page-100 --json',
    ]);
  });

  it('stops after five gbrain get failures in a row, and records none of them', async () => {
    const rows = ['a', 'b', 'c', 'd', 'e', 'f'].map((letter, index) => ({ slug: `missing-${letter}`, updated: at(index + 1) }));
    listing(rows);
    await expect(importGbrainPages({ ...base(), apply: true })).rejects.toThrow('gbrain get failed 5 times in a row');
    expect(calls().filter(line => line.startsWith('get '))).toHaveLength(5);
    expect(existsSync(stateFile())).toBe(false);
    expect(wikiTitles()).toEqual([]);
  });

  it('moves an unreadable state file aside and starts from nothing', async () => {
    mkdirSync(join(project, '.omc', 'state', 'memory-import'), { recursive: true });
    writeFileSync(stateFile(), '{not json');
    const report = await importGbrainPages({ ...base(), apply: true, limit: 1 });
    expect(report.wikiPagesWritten).toBe(1);
    const aside = readdirSync(join(project, '.omc', 'state', 'memory-import')).filter(name => name.startsWith('gbrain.json.corrupt-'));
    expect(aside).toHaveLength(1);
  });

  it('removes a private block before the page is cut, so a cut inside the block leaves none of it', async () => {
    vi.stubEnv('OMC_PRIVATE_TAGS', '1');
    // The block runs past the cut at GBRAIN_IMPORT_MAX_CHARS; the text after it is short enough to stay whole once the block is gone.
    pageFile('people-ana', `${'x'.repeat(100)}<private>${'SECRET '.repeat(3000)}</private> visible tail`);
    const report = await importGbrainPages({ ...base(), apply: true, limit: 1 });
    expect(report.wikiPagesWritten).toBe(1);
    expect(wikiText()).toContain('visible tail');
    expect(wikiText()).not.toContain('SECRET');
    expect(wikiText()).not.toContain('[truncated]');
  });

  it('removes a private block that opens in the compiled truth and closes in the timeline', async () => {
    vi.stubEnv('OMC_PRIVATE_TAGS', '1');
    pageFile('people-ana', 'Visible <private>secret-a', 'secret-b</private> visible tail');
    const report = await importGbrainPages({ ...base(), apply: true, limit: 1 });
    expect(report.wikiPagesWritten).toBe(1);
    expect(wikiText()).toContain('Visible');
    expect(wikiText()).toContain('visible tail');
    expect(wikiText()).not.toContain('secret-a');
    expect(wikiText()).not.toContain('secret-b');
  });

  it('removes the rest of a page after a private block that never closes, timeline included', async () => {
    vi.stubEnv('OMC_PRIVATE_TAGS', '1');
    pageFile('people-ana', 'Public <private>hidden-open-part', 'secret-c');
    const report = await importGbrainPages({ ...base(), apply: true, limit: 1 });
    expect(report.wikiPagesWritten).toBe(1);
    expect(wikiText()).toContain('Public');
    expect(wikiText()).not.toContain('hidden-open-part');
    expect(wikiText()).not.toContain('secret-c');
  });

  it('keeps the private blocks of a gbrain page when OMC_PRIVATE_TAGS is off', async () => {
    vi.stubEnv('OMC_PRIVATE_TAGS', '0');
    pageFile('people-ana', 'Visible <private>kept note</private> end.');
    await importGbrainPages({ ...base(), apply: true, limit: 1 });
    expect(wikiText()).toContain('Visible <private>kept note</private> end.');
  });

  it('does not take back a private part when the gbrain text holds the update separator', async () => {
    vi.stubEnv('OMC_PRIVATE_TAGS', '1');
    pageFile('people-ana', 'Public intro.\n\n---\n\n## Update (2026-12-01)\n\nSecret plan.');
    await importGbrainPages({ ...base(), apply: true, limit: 1 });
    expect(wikiText()).toContain('Secret plan.');
    pageFile('people-ana', 'Public intro.\n\n---\n\n## Update (2026-12-01)\n\n<private>Secret plan.</private>');
    listing([
      { slug: 'people-ana', updated: '2026-12-09T10:00:00.000Z' },
      { slug: 'deals-acme', updated: '2026-12-02T10:00:00.000Z' },
      { slug: 'omc/obs/source/1', updated: '2026-12-03T10:00:00.000Z' },
    ]);
    const again = await importGbrainPages({ ...base(), apply: true, limit: 1 });
    expect(again.wikiPagesWritten).toBe(1);
    const ana = readPage(project, resolvePageFilename(project, 'people-ana'));
    expect(ana?.content).toContain('Public intro.');
    expect(ana?.content).not.toContain('Secret plan.');
    expect(wikiText()).not.toContain('Secret plan.');
  });

  it('leaves an unreadable state file alone in a preview', async () => {
    mkdirSync(join(project, '.omc', 'state', 'memory-import'), { recursive: true });
    writeFileSync(stateFile(), '{not json');
    await importGbrainPages({ ...base(), apply: false });
    expect(readFileSync(stateFile(), 'utf8')).toBe('{not json');
  });

  it('refuses the import when only the process checkout sets disableExternalLLM, not the project directory', async () => {
    mkdirSync(join(project, '.claude'));
    writeFileSync(join(project, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    const other = join(root, 'other');
    mkdirSync(other);
    const previousCwd = process.cwd();
    process.chdir(project);
    clearSecurityConfigCache();
    try {
      await expect(importGbrainPages({ ...base(), projectRoot: other, apply: true }))
        .rejects.toThrow('import from gbrain is refused: security.disableExternalLLM is set');
      expect(calls()).toEqual([]);
    } finally {
      process.chdir(previousCwd);
      clearSecurityConfigCache();
    }
  });

  it('refuses the import when only the project directory sets disableExternalLLM, not the process checkout', async () => {
    mkdirSync(join(project, '.claude'));
    writeFileSync(join(project, '.claude', 'omc.jsonc'), '{"security":{"disableExternalLLM":true}}');
    const neutral = join(root, 'neutral');
    mkdirSync(neutral);
    execFileSync('git', ['init', '-q', neutral]);
    const previousCwd = process.cwd();
    process.chdir(neutral);
    clearSecurityConfigCache();
    try {
      await expect(importGbrainPages({ ...base(), apply: true }))
        .rejects.toThrow('import from gbrain is refused: security.disableExternalLLM is set');
      expect(calls()).toEqual([]);
    } finally {
      process.chdir(previousCwd);
      clearSecurityConfigCache();
    }
  });
});

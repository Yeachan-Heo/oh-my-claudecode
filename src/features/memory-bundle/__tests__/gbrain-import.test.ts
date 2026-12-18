/**
 * Import of gbrain pages into the project wiki: the preview, the limit, the resume from the state file, a changed page, the loop guard,
 * and a state file that cannot be read. The gbrain command is a fake that answers `list` and `get` from files.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importGbrainPages } from '../gbrain-import.js';
import { listPages } from '../../../hooks/wiki/storage.js';

const FAKE_GBRAIN = `#!/bin/sh
printf '%s\\n' "$*" >> "$GBRAIN_LOG"
case "$1" in
  list) cat "$GBRAIN_DIR/list.json" ;;
  get) cat "$GBRAIN_DIR/$2.json" ;;
  *) exit 2 ;;
esac
`;

let root: string;
let project: string;
let fakeDir: string;
let bin: string;
let log: string;

function listing(rows: Array<{ slug: string; updated: string; type?: string }>): void {
  writeFileSync(join(fakeDir, 'list.json'), JSON.stringify(rows.map(row => ({
    slug: row.slug,
    type: row.type ?? 'person',
    title: row.slug,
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

const stateFile = (): string => join(project, '.omc', 'state', 'memory-import', 'gbrain.json');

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
  pageFile('omc/obs/source/1', 'an own export');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const base = () => ({ projectRoot: project, bin, ownPrefix: 'omc' });

describe('importGbrainPages', () => {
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

  it('imports a page again when its update time in gbrain changes', async () => {
    await importGbrainPages({ ...base(), apply: true });
    listing([
      { slug: 'people-ana', updated: '2026-12-09T10:00:00.000Z' },
      { slug: 'deals-acme', updated: '2026-12-02T10:00:00.000Z' },
      { slug: 'omc/obs/source/1', updated: '2026-12-03T10:00:00.000Z' },
    ]);
    const again = await importGbrainPages({ ...base(), apply: true });
    expect(again.wikiPagesWritten).toBe(1);
    expect(again.fresh).toBe(1);
  });

  it('never reads a page under the export prefix, in any letter case', async () => {
    listing([{ slug: 'OMC/Obs/x', updated: '2026-12-03T10:00:00.000Z' }]);
    const report = await importGbrainPages({ ...base(), apply: true });
    expect(report.own).toBe(1);
    expect(calls().some(line => line.startsWith('get '))).toBe(false);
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

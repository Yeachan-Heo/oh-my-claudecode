/**
 * The memory CLI commands that touch gbrain and the publish queue, run for real against a temporary project:
 * `memory import --from gbrain` (the refused flag pair, a gbrain that keeps failing), `memory publish drain` (the switches gate the queue)
 * and `memory publish obsidian` (every page, in batches, into the project folder). The gbrain command is a fake shell script.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ingestKnowledge } from '../../../hooks/wiki/ingest.js';
import { getWikiDir, listPages } from '../../../hooks/wiki/storage.js';
import { listPublishQueue, projectSegment, publishQueueDir } from '../../../features/memory-publish/queue.js';
import { memoryImportFromCommand } from '../memory-bundle.js';
import { memoryPublishDrainCommand, memoryPublishObsidianCommand } from '../memory-publish.js';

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
  put) cat > /dev/null; printf '{}' ;;
  *) exit 2 ;;
esac
`;

let root: string;
let project: string;
let fakeDir: string;
let bin: string;
let log: string;

function listing(slugs: string[]): void {
  writeFileSync(join(fakeDir, 'list.json'), JSON.stringify(slugs.map((slug, index) => ({
    slug,
    type: 'person',
    title: slug,
    updated_at_iso: `2026-12-01T10:${String(index).padStart(2, '0')}:00.000Z`,
  }))));
}

function calls(): string[] {
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
}

/** Writes one entry of the publish queue, as the stores do when publishing is on. */
function queueEntry(): void {
  const dir = publishQueueDir(project);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${Date.now()}-aaaaaaaaaaaa.json`), JSON.stringify({
    project,
    key: 'auth.md',
    kind: 'wiki',
    title: 'Auth',
    body: 'Token rules.',
    tags: [],
    sources: [],
    created: new Date().toISOString(),
    sinks: ['gbrain'],
  }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-memory-cli-'));
  project = join(root, 'project');
  mkdirSync(project);
  // A git repository gives the project its own state root, as in the other memory tests.
  execFileSync('git', ['init', '-q', project]);
  fakeDir = join(root, 'fake');
  mkdirSync(fakeDir);
  bin = join(root, 'gbrain');
  log = join(root, 'calls.log');
  writeFileSync(bin, FAKE_GBRAIN);
  chmodSync(bin, 0o755);
  vi.stubEnv('GBRAIN_LOG', log);
  vi.stubEnv('GBRAIN_DIR', fakeDir);
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('OMC_GBRAIN_BIN', bin);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('memory import --from gbrain', () => {
  it('refuses --apply together with --dry-run and writes nothing', async () => {
    listing(['people-ana']);
    writeFileSync(join(fakeDir, 'people-ana.json'), JSON.stringify({ slug: 'people-ana', title: 'Ana', compiled_truth: 'Text.' }));
    const code = await memoryImportFromCommand('gbrain', { project, env: process.env, apply: true, dryRun: true, all: true });
    expect(code).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('--apply and --dry-run cannot be given together');
    expect(listPages(project)).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it('takes in every page with --all and returns 0', async () => {
    listing(['people-ana', 'deals-acme']);
    writeFileSync(join(fakeDir, 'people-ana.json'), JSON.stringify({ slug: 'people-ana', title: 'Ana', compiled_truth: 'Ana runs the team.' }));
    writeFileSync(join(fakeDir, 'deals-acme.json'), JSON.stringify({ slug: 'deals-acme', title: 'Acme', compiled_truth: 'Acme deal.' }));
    const code = await memoryImportFromCommand('gbrain', { project, env: process.env, apply: true, all: true });
    expect(code).toBe(0);
    expect(listPages(project)).toHaveLength(2);
  });

  it('exits 1 when gbrain keeps failing to read pages', async () => {
    listing(['missing-a', 'missing-b', 'missing-c', 'missing-d', 'missing-e', 'missing-f']);
    const code = await memoryImportFromCommand('gbrain', { project, env: process.env, apply: true, all: true });
    expect(code).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('gbrain get failed 5 times in a row');
    expect(calls().filter(line => line.startsWith('get '))).toHaveLength(5);
  });
});

describe('memory publish drain', () => {
  beforeEach(() => {
    queueEntry();
    vi.stubEnv('OMC_MEMORY_PUBLISH_GBRAIN', '1');
  });

  it('sends nothing while OMC_MEMORY_PUBLISH is off, and keeps the entry queued', async () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH', '0');
    const code = await memoryPublishDrainCommand({ project });
    expect(code).toBe(0);
    expect(calls()).toEqual([]);
    expect(listPublishQueue(project)).toHaveLength(1);
    expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe('published 0, skipped 0');
  });

  it('sends nothing to a project that OMC_MEMORY_PUBLISH_EXCLUDE names, and keeps the entry queued', async () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', basename(project));
    const code = await memoryPublishDrainCommand({ project });
    expect(code).toBe(0);
    expect(calls()).toEqual([]);
    expect(listPublishQueue(project)).toHaveLength(1);
  });

  it('sends the queued entry to gbrain when publishing is on for the project', async () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    const code = await memoryPublishDrainCommand({ project });
    expect(code).toBe(0);
    expect(calls().some(line => line.startsWith('put '))).toBe(true);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it('sends the entry of --project, not of the process cwd', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    vi.spyOn(process, 'cwd').mockReturnValue(elsewhere);
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    const code = await memoryPublishDrainCommand({ project });
    expect(code).toBe(0);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it('refuses a home directory under OMC_MEMORY=1: exit 1 with the reason, and creates no state', async () => {
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    const code = await memoryPublishDrainCommand({ project: root });
    expect(code).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('Memory location refused:');
    expect(calls()).toEqual([]);
    expect(existsSync(join(root, '.omc'))).toBe(false);
  });
});

describe('memory publish obsidian', () => {
  let vault: string;

  beforeEach(() => {
    vault = join(root, 'vault');
    mkdirSync(join(vault, '.obsidian'), { recursive: true });
  });

  it('publishes every wiki page of the project into its project folder, in batches of 100', async () => {
    for (let i = 1; i <= 101; i += 1) {
      const name = String(i).padStart(3, '0');
      ingestKnowledge(project, { title: `Note ${name}`, content: `Body ${name}.`, tags: [], category: 'reference', sources: [] });
    }
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project });
    expect(code).toBe(0);
    const folder = join(vault, 'OMC', 'laptop', projectSegment(project));
    expect(readdirSync(folder).filter(name => name.endsWith('.md'))).toHaveLength(101);
    expect(JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])).created).toHaveLength(101);
  });

  it('refuses more than 100 pages named with --pages, and writes nothing', async () => {
    const names = Array.from({ length: 101 }, (_, index) => `note-${index}.md`).join(',');
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project, pages: names });
    expect(code).toBe(1);
    expect(existsSync(join(vault, 'OMC'))).toBe(false);
  });

  it('publishes the wiki of the git repository from a subdirectory of it', async () => {
    const subdir = join(project, 'packages', 'api');
    mkdirSync(subdir, { recursive: true });
    ingestKnowledge(project, { title: 'Auth', content: 'Token rules.', tags: [], category: 'reference', sources: [] });
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project: subdir });
    expect(code).toBe(0);
    expect(JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])).created).toHaveLength(1);
    const folder = join(vault, 'OMC', 'laptop', projectSegment(project));
    expect(readdirSync(folder).filter(name => name.endsWith('.md'))).toHaveLength(1);
  });

  it('a --project outside git is that directory, not the repository of the process cwd', async () => {
    ingestKnowledge(project, { title: 'Auth', content: 'Token rules.', tags: [], category: 'reference', sources: [] });
    const outside = join(root, 'outside');
    mkdirSync(outside);
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project: outside });
    expect(code).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls.at(-1)?.[0])).toContain('the project has no wiki pages to publish');
    expect(existsSync(join(vault, 'OMC'))).toBe(false);
  });

  it('skips a page without readable frontmatter when --pages is not given, and still fails on it when it is named', async () => {
    ingestKnowledge(project, { title: 'Auth', content: 'Token rules.', tags: [], category: 'reference', sources: [] });
    writeFileSync(join(getWikiDir(project), 'broken.md'), '# Hand-written page without frontmatter\n');
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project });
    expect(code).toBe(0);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('skipped broken.md');
    expect(JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])).created).toHaveLength(1);
    const named = await memoryPublishObsidianCommand({ vault, source: 'laptop', project, pages: 'broken.md' });
    expect(named).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls.at(-1)?.[0])).toContain('no readable wiki page broken.md');
  });

  it('refuses a home directory under OMC_MEMORY=1: exit 1 with the reason, and writes no vault folder or state', async () => {
    vi.stubEnv('OMC_MEMORY', '1');
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project: root });
    expect(code).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('Memory location refused:');
    expect(existsSync(join(vault, 'OMC'))).toBe(false);
    expect(existsSync(join(root, '.omc'))).toBe(false);
  });
});

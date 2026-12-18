/**
 * The drain as the worker runs it: sinks built from the environment, the source id kept under the home directory, and a stored wiki page
 * ending up as an Obsidian note.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writePage } from '../../../hooks/wiki/storage.js';
import { listPublishQueue } from '../queue.js';
import { runMemoryPublishDrain } from '../run.js';

vi.mock('../drainer.js', async importOriginal => ({ ...(await importOriginal<typeof import('../drainer.js')>()), startPublishDrain: () => {} }));

let root: string;
let home: string;
let vault: string;
let project: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-publish-run-'));
  home = join(root, 'home');
  vault = join(root, 'vault');
  project = join(root, 'project');
  mkdirSync(home);
  mkdirSync(join(vault, '.obsidian'), { recursive: true });
  mkdirSync(project);
  execFileSync('git', ['init', '-q', project]);
  vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
  vi.stubEnv('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT', vault);
  vi.stubEnv('HOME', home);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function storePage(): void {
  writePage(project, {
    filename: 'auth.md',
    frontmatter: { title: 'Auth', tags: ['auth'], created: '2026-12-18T00:00:00.000Z', updated: '2026-12-18T00:00:00.000Z', sources: [], links: [], category: 'reference', confidence: 'high', schemaVersion: 1 },
    content: 'Tokens live in cookies.\n',
  });
}

describe('runMemoryPublishDrain', () => {
  it('turns a stored page into an Obsidian note under the source id from the home directory', async () => {
    storePage();
    const report = await runMemoryPublishDrain(project, process.env);
    expect(report.published).toBe(1);
    const sourceId = readFileSync(join(home, '.omc', 'memory-publish-source-id'), 'utf8').trim();
    expect(sourceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(existsSync(join(vault, 'OMC', sourceId, 'auth.md'))).toBe(true);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it('keeps the queue and reports the stop when the vault is refused', async () => {
    rmSync(join(vault, '.obsidian'), { recursive: true });
    storePage();
    const report = await runMemoryPublishDrain(project, process.env);
    expect(report.stopped.obsidian).toMatch(/\.obsidian/);
    expect(listPublishQueue(project)).toHaveLength(1);
  });
});

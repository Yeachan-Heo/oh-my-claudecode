/**
 * The drain as the worker runs it: sinks built from the environment, the source id kept in the global OMC state root, a stored wiki page
 * ending up as an Obsidian note in its project folder, and a drain process started from the source module.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getProcessStartIdentitySync } from '../../../platform/index.js';
import { writePage } from '../../../hooks/wiki/storage.js';
import { claimDrain, drainPidFile, publishRunModulePath, releaseDrain } from '../drainer.js';
import { listPublishQueue, projectSegment, publishQueueDir } from '../queue.js';
import { runMemoryPublishDrain, runMemoryPublishDrainProcess } from '../run.js';

vi.mock('../drainer.js', async importOriginal => ({ ...(await importOriginal<typeof import('../drainer.js')>()), startPublishDrain: () => {} }));

// A hook that runs once, right after the first pass has taken its list of entries: an entry written then must be drained by the same process.
const passes = vi.hoisted(() => ({ afterStart: undefined as (() => void) | undefined }));
vi.mock('../drain.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../drain.js')>();
  return {
    ...actual,
    drainPublishQueue: (...args: Parameters<typeof actual.drainPublishQueue>) => {
      const pass = actual.drainPublishQueue(...args);
      const hook = passes.afterStart;
      passes.afterStart = undefined;
      hook?.();
      return pass;
    },
  };
});

const DRAINER_SOURCE = fileURLToPath(new URL('../drainer.ts', import.meta.url));

let root: string;
let home: string;
let vault: string;
let project: string;

function makeProject(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-publish-run-'));
  home = join(root, 'home');
  vault = join(root, 'vault');
  project = join(root, 'project');
  mkdirSync(home);
  mkdirSync(join(vault, '.obsidian'), { recursive: true });
  makeProject(project);
  vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
  vi.stubEnv('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT', vault);
  vi.stubEnv('HOME', home);
  vi.stubEnv('OMC_HOME', join(root, 'omc'));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function storePage(dir = project, filename = 'auth.md'): void {
  writePage(dir, {
    filename,
    frontmatter: { title: 'Auth', tags: ['auth'], created: '2026-12-18T00:00:00.000Z', updated: '2026-12-18T00:00:00.000Z', sources: [], links: [], category: 'reference', confidence: 'high', schemaVersion: 1 },
    content: 'Tokens live in cookies.\n',
  });
}

function sourceId(): string {
  return readFileSync(join(root, 'omc', 'state', 'memory-publish-source-id'), 'utf8').trim();
}

/** A child process that loads the drain from the module the drainer names and runs it, as the detached drain does. */
function runDrainChild(dir: string): Promise<number | null> {
  const script = `import(${JSON.stringify(pathToFileURL(publishRunModulePath(DRAINER_SOURCE)).href)})`
    + `.then(m => m.runMemoryPublishDrainProcess(${JSON.stringify(dir)}))`
    + `.catch(error => { console.error(error); process.exit(1); });`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], {
      cwd: process.cwd(),
      env: { ...process.env },
      stdio: 'ignore',
    });
    child.on('error', reject);
    child.on('exit', code => resolve(code));
  });
}

describe('runMemoryPublishDrain', () => {
  it.each([runMemoryPublishDrain, runMemoryPublishDrainProcess])('reads the exclude list from the environment it is given: %o', async drain => {
    storePage();
    const [name] = listPublishQueue(project);
    const file = join(publishQueueDir(project), name);
    const sibling = join(root, 'sibling');
    makeProject(sibling);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), project: sibling }));
    await drain(project, { ...process.env, OMC_MEMORY_PUBLISH_EXCLUDE: 'sibling' });
    expect(listPublishQueue(project)).toEqual([name]);
    await drain(project, process.env);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it('turns a stored page into an Obsidian note in its project folder under the source id from the global OMC state root', async () => {
    storePage();
    const report = await runMemoryPublishDrain(project, process.env);
    expect(report.published).toBe(1);
    expect(sourceId()).toMatch(/^[0-9a-f-]{36}$/);
    expect(existsSync(join(vault, 'OMC', sourceId(), projectSegment(project), 'auth.md'))).toBe(true);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it('keeps the queue and reports the stop when the vault is refused', async () => {
    rmSync(join(vault, '.obsidian'), { recursive: true });
    storePage();
    const report = await runMemoryPublishDrain(project, process.env);
    expect(report.stopped.obsidian).toMatch(/\.obsidian/);
    expect(listPublishQueue(project)).toHaveLength(1);
  });

  it('leaves the entries of a project that is excluded from publishing queued', async () => {
    storePage();
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', project);
    const report = await runMemoryPublishDrain(project, process.env);
    expect(report.published).toBe(0);
    expect(listPublishQueue(project)).toHaveLength(1);
  });

  it('keeps two projects with one name apart in Obsidian', async () => {
    const other = join(root, 'other', 'project');
    makeProject(other);
    storePage(project);
    storePage(other);
    await runMemoryPublishDrain(project, process.env);
    await runMemoryPublishDrain(other, process.env);
    expect(projectSegment(project)).not.toBe(projectSegment(other));
    expect(existsSync(join(vault, 'OMC', sourceId(), projectSegment(project), 'auth.md'))).toBe(true);
    expect(existsSync(join(vault, 'OMC', sourceId(), projectSegment(other), 'auth.md'))).toBe(true);
  });
});

describe('the drain process', () => {
  it('publishes a queued page from a real drain process that loads the source module', async () => {
    storePage();
    expect(listPublishQueue(project)).toHaveLength(1);
    expect(await runDrainChild(project)).toBe(0);
    expect(listPublishQueue(project)).toEqual([]);
    expect(existsSync(join(vault, 'OMC', sourceId(), projectSegment(project), 'auth.md'))).toBe(true);
  }, 120_000);
});

describe('runMemoryPublishDrainProcess', () => {
  it('drains an entry written while a pass runs, before it releases the drain role', async () => {
    storePage(project, 'auth.md');
    passes.afterStart = () => storePage(project, 'billing.md');
    await runMemoryPublishDrainProcess(project, process.env);
    expect(listPublishQueue(project)).toEqual([]);
    expect(existsSync(join(vault, 'OMC', sourceId(), projectSegment(project), 'billing.md'))).toBe(true);
  });

  it('ends when a sink stops, and leaves its entries queued', async () => {
    rmSync(join(vault, '.obsidian'), { recursive: true });
    storePage();
    await runMemoryPublishDrainProcess(project, process.env);
    expect(listPublishQueue(project)).toHaveLength(1);
  });
});

describe('the drain role', () => {
  it('is taken once and released', () => {
    expect(claimDrain(project)).toBe(true);
    expect(claimDrain(project)).toBe(false);
    releaseDrain(project);
    expect(claimDrain(project)).toBe(true);
    releaseDrain(project);
  });

  it('is taken over from a lock whose pid is dead', () => {
    expect(claimDrain(project)).toBe(true);
    releaseDrain(project);
    writeFileSync(drainPidFile(project), JSON.stringify({ pid: 2147483646, identity: null }));
    expect(claimDrain(project)).toBe(true);
    releaseDrain(project);
  });

  it.skipIf(getProcessStartIdentitySync(process.pid) === null)('is taken over from a lock whose pid now belongs to another process', () => {
    expect(claimDrain(project)).toBe(true);
    releaseDrain(project);
    writeFileSync(drainPidFile(project), JSON.stringify({ pid: process.pid, identity: 'ticks:1' }));
    expect(claimDrain(project)).toBe(true);
    releaseDrain(project);
  });
});

describe('publishRunModulePath', () => {
  it('names run next to the drainer in dist and in source, and the dist module beside each bridge bundle', () => {
    expect(publishRunModulePath(join('/pkg', 'dist', 'features', 'memory-publish', 'drainer.js'))).toBe(join('/pkg', 'dist', 'features', 'memory-publish', 'run.js'));
    expect(publishRunModulePath(join('/pkg', 'src', 'features', 'memory-publish', 'drainer.ts'))).toBe(join('/pkg', 'src', 'features', 'memory-publish', 'run.ts'));
    expect(publishRunModulePath(join('/pkg', 'bridge', 'cli.cjs'))).toBe(join('/pkg', 'dist', 'features', 'memory-publish', 'run.js'));
    expect(publishRunModulePath(join('/pkg', 'bridge', 'mcp-server.cjs'))).toBe(join('/pkg', 'dist', 'features', 'memory-publish', 'run.js'));
  });

  it('points at the source module that exists in the repository', () => {
    expect(existsSync(publishRunModulePath(DRAINER_SOURCE))).toBe(true);
  });
});

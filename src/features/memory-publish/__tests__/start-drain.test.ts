/**
 * The drain start with nothing stubbed: startPublishDrain spawns the real detached process with the environment the worker gives it, and
 * that process loads the drain from the source module under tsx and publishes the queued page to an Obsidian vault. The working directory
 * of the process is the project, so tsx is named by its absolute loader, not by a bare `--import tsx`.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { drainLogFile, drainPidFile, startPublishDrain } from '../drainer.js';
import { listPublishQueue, projectSegment, publishQueueDir, type PublishEntry } from '../queue.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const TSX_LOADER = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');

let root: string;
let home: string;
let vault: string;
let project: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-start-drain-'));
  home = join(root, 'home');
  vault = join(root, 'vault');
  project = join(root, 'project');
  mkdirSync(home);
  mkdirSync(join(vault, '.obsidian'), { recursive: true });
  mkdirSync(project);
  // A git repository gives the fixture its own state root, as in the other memory publish tests.
  execFileSync('git', ['init', '-q', project]);
  env = {
    ...process.env,
    HOME: home,
    OMC_HOME: join(root, 'omc'),
    OMC_MEMORY_PUBLISH: '1',
    OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT: vault,
    OMC_MEMORY_PUBLISH_GBRAIN: '',
    OMC_MEMORY_PUBLISH_NOTION: '',
    OMC_MEMORY_PUBLISH_EXCLUDE: '',
    NODE_OPTIONS: `--import ${pathToFileURL(TSX_LOADER).href}`,
  };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** One queued wiki page, written the way the queue hook writes it. */
function queuePage(): void {
  const entry: PublishEntry = {
    project,
    key: 'auth.md',
    kind: 'wiki',
    title: 'Auth',
    body: 'Tokens live in cookies.\n',
    tags: ['auth'],
    sources: [],
    created: '2026-12-18T00:00:00.000Z',
    sinks: ['obsidian'],
  };
  const dir = publishQueueDir(project);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${String(Date.now()).padStart(13, '0')}-${'a'.repeat(12)}.json`), `${JSON.stringify(entry)}\n`);
}

function logText(): string {
  return existsSync(drainLogFile(project)) ? readFileSync(drainLogFile(project), 'utf8') : '';
}

/** Waits until the queue is empty and the drain has released its role, or fails with the drain log. */
async function waitForDrain(timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (listPublishQueue(project).length > 0 || existsSync(drainPidFile(project))) {
    if (Date.now() > until) throw new Error(`the drain did not finish; drain.log:\n${logText()}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

/** The queued page is in the vault, and the drain log has no failure. */
function expectPublished(): void {
  const sourceId = readFileSync(join(root, 'omc', 'state', 'memory-publish-source-id'), 'utf8').trim();
  expect(existsSync(join(vault, 'OMC', sourceId, projectSegment(project), 'auth.md'))).toBe(true);
  expect(logText()).not.toMatch(/drain failed|could not start/);
}

describe('startPublishDrain', () => {
  it('starts a real drain process that publishes the queued page with the environment it was given', async () => {
    expect(existsSync(TSX_LOADER)).toBe(true);
    queuePage();
    startPublishDrain(project, env);
    await waitForDrain(90_000);
    expectPublished();
  }, 120_000);

  it('takes over a pending lock older than 60 s whose pid now belongs to a live process', async () => {
    expect(existsSync(TSX_LOADER)).toBe(true);
    // A live process that is not the drain: the pid the stale pending lock names has been reused.
    const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      if (foreign.pid === undefined) throw new Error('the foreign process did not start');
      mkdirSync(dirname(drainPidFile(project)), { recursive: true });
      writeFileSync(drainPidFile(project), `${JSON.stringify({ pid: foreign.pid, identity: null, pending: true, since: Date.now() - 61_000 })}\n`);
      queuePage();
      startPublishDrain(project, env);
      await waitForDrain(90_000);
      expectPublished();
    } finally {
      foreign.kill();
    }
  }, 120_000);
});

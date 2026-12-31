import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { secretsDir, setSecret } from '../../../../scripts/lib/secret-store.mjs';
import { writePage } from '../../wiki/storage.js';
import type { WikiPage } from '../../wiki/types.js';
import { recallHandlePath, runRecallWorker, startRecallWorker } from '../async.js';

// spawn is replaced by a fake child. Its stdin runs fake.onStdinEnd synchronously when the prompt is written, which is the
// moment a worker that has just started reads its prompt. The test reads the handle at that moment, so the result does not
// depend on timing or on the speed of the machine.
const fake = vi.hoisted(() => ({
  pid: 424242,
  onStdinEnd: (_data: string): void => undefined,
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const child = {
    pid: fake.pid,
    stdin: { on: () => undefined, end: (data: string) => fake.onStdinEnd(data) },
    on: () => undefined,
    unref: () => undefined,
  };
  return { ...actual, spawn: () => child };
});

let root = '';

afterEach(() => {
  if (root !== '') rmSync(root, { recursive: true, force: true });
  root = '';
  fake.onStdinEnd = (_data: string): void => undefined;
});

describe('startRecallWorker records the worker pid before the prompt is written', () => {
  it('the worker finds its own pid in the handle when it reads the prompt', () => {
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'recall-order-')));
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    const handle = recallHandlePath(root, 'order-1');
    // What the worker sees when its prompt arrives: the pid in the handle, and the run id in the prompt it reads.
    const seen: { pid: unknown; runId: unknown } = { pid: 'not read', runId: 'not read' };
    fake.onStdinEnd = (data: string) => {
      seen.pid = JSON.parse(readFileSync(handle, 'utf-8')).pid;
      seen.runId = JSON.parse(data).runId;
    };
    const runId = startRecallWorker({
      root,
      sessionId: 'order-1',
      prompt: 'jak cofnąć deploy?',
      workerScript: path.join(root, 'unused-worker.mjs'),
      env: {},
    });
    expect(seen.runId).toBe(runId);
    expect(seen.pid).toBe(fake.pid);
  });
});

const SECRET = 'violet-meadow-9137';
const PROMPT = 'jak ustaliliśmy wcześniej, kiedy robimy deploy?';

function approvedPage(summary: string): WikiPage {
  return {
    filename: 'deploy.md',
    content: 'Deploy notes in full.',
    frontmatter: {
      title: 'Deploy',
      tags: [],
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-01T00:00:00.000Z',
      sources: [],
      links: [],
      category: 'decision',
      confidence: 'high',
      schemaVersion: 1,
      recall: true,
      recall_summary: summary,
    },
  };
}

// Runs one worker over a project whose approved page has the summary, with the secret store readable or corrupt, and returns
// the items the worker settled in the handle.
async function workerItems(summary: string, store: 'readable' | 'corrupt'): Promise<Array<{ text: string; preview: string }>> {
  const saved: Record<string, string | undefined> = {
    HOME: process.env.HOME,
    OMC_HOME: process.env.OMC_HOME,
    OMC_ENABLE_TOOLS: process.env.OMC_ENABLE_TOOLS,
    OMC_DISABLE_TOOLS: process.env.OMC_DISABLE_TOOLS,
  };
  const homeDir = await fsp.mkdtemp(path.join(os.homedir(), 'async-mask-home-'));
  const project = await fsp.mkdtemp(path.join(os.homedir(), 'async-mask-root-'));
  try {
    process.env.HOME = homeDir;
    process.env.OMC_HOME = path.join(homeDir, 'omc-home');
    process.env.OMC_ENABLE_TOOLS = 'secrets';
    delete process.env.OMC_DISABLE_TOOLS;
    const dir = secretsDir(process.env);
    await fsp.mkdir(dir, { recursive: true });
    if (store === 'readable') setSecret(dir, { name: 'DEPLOY', value: SECRET });
    else await fsp.writeFile(path.join(dir, 'store.json'), '{not json');
    writePage(project, approvedPage(summary));
    const runId = startRecallWorker({
      root: project,
      sessionId: 'mask-1',
      prompt: PROMPT,
      workerScript: path.join(project, 'unused-worker.mjs'),
      env: {},
    });
    await runRecallWorker({ root: project, sessionId: 'mask-1', prompt: PROMPT, runId });
    const handle = JSON.parse(readFileSync(recallHandlePath(project, 'mask-1'), 'utf-8')) as { items: Array<{ text: string; preview: string }> };
    return handle.items;
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fsp.rm(project, { recursive: true, force: true });
    await fsp.rm(homeDir, { recursive: true, force: true });
  }
}

describe('runRecallWorker masks approved items as the synchronous recall does', () => {
  it('settles the item with the stored secret masked in its text and preview', async () => {
    const items = await workerItems(`Deploy ${SECRET} Thursday`, 'readable');
    expect(items).toHaveLength(1);
    expect(items[0].text).toContain('[REDACTED]');
    expect(items[0].text).not.toContain(SECRET);
    expect(items[0].text).not.toContain('violet');
    expect(items[0].preview).not.toContain('violet');
  });

  it('settles no item when the secret store cannot be read, as the synchronous recall injects nothing', async () => {
    expect(await workerItems(`Deploy ${SECRET} Thursday`, 'corrupt')).toEqual([]);
  });
});

import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync } from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { secretsDir, setSecret } from '../../../../scripts/lib/secret-store.mjs';
import { approveEntry, approveGlobalEntry } from '../../../features/memory/approvals.js';
import { readEntry } from '../../../features/memory/entries.js';
import { globalWikiOf } from '../../../features/memory/global.js';
import { saveProjectMemory } from '../../project-memory/storage.js';
import { writePage } from '../../wiki/storage.js';
import type { WikiPage } from '../../wiki/types.js';
import { recallHandlePath, runRecallWorker, startRecallWorker } from '../async.js';
import {
  commitSessionStartMemory, recallAsyncCancel, recallAsyncDeliver, recallAsyncRun, recallAsyncStart, recallAsyncWait, sessionStartMemory,
} from '../bridge.js';
import { sha256Of } from '../candidates.js';
import type { ModelRunner } from '../selector.js';
import { readState, writeState } from '../state.js';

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
  vi.restoreAllMocks();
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
      cwd: root,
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

// The environment the worker reads. A run sets what it needs and every other name is unset, so no run depends on the machine.
const ENV_NAMES = [
  'HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_ENABLE_TOOLS', 'OMC_DISABLE_TOOLS', 'OMC_MEMORY', 'OMC_MEMORY_RECALL', 'OMC_MEMORY_RECALL_DELIVERY',
  'OMC_MEMORY_RECALL_GATE', 'OMC_MEMORY_SELECTOR', 'OMC_PRIVATE_TAGS', 'OMC_MEMORY_EXTERNAL_CONFIG', 'OMC_TEST_CMEM_TOKEN',
];
const RUN_SESSION = 'worker-run-1';

function approvedPage(summary: string, filename = 'deploy.md', title = 'Deploy'): WikiPage {
  return {
    filename,
    content: 'Deploy notes in full.',
    frontmatter: {
      title,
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

// Approves a written page as memory_save does: with the sha256 of the whole file. Under OMC_MEMORY=1 a page waits for this.
function approveSaved(project: string, filename: string): void {
  const entry = readEntry(project, filename);
  if (entry === null) throw new Error(`no entry ${filename}`);
  approveEntry(project, filename, entry.sha256);
}

// Runs body in a fresh home directory and a fresh project, with its own HOME, USERPROFILE and OMC_HOME, under the given environment,
// and restores the environment after. The home directory is in no project: a prompt typed there reads the library alone.
async function inFreshDirs<T>(env: Record<string, string>, body: (homeDir: string, project: string) => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const name of ENV_NAMES) saved[name] = process.env[name];
  const homeDir = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'async-mask-home-')));
  const project = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'async-mask-root-')));
  try {
    for (const name of ENV_NAMES) delete process.env[name];
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.OMC_HOME = path.join(homeDir, 'omc-home');
    Object.assign(process.env, env);
    return await body(homeDir, project);
  } finally {
    for (const name of ENV_NAMES) {
      const value = saved[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fsp.rm(project, { recursive: true, force: true });
    await fsp.rm(homeDir, { recursive: true, force: true });
  }
}

// Runs body in a fresh project, under the environment inFreshDirs gives.
function inProject<T>(env: Record<string, string>, body: (project: string) => Promise<T>): Promise<T> {
  return inFreshDirs(env, (_homeDir, project) => body(project));
}

// Runs one worker over a project whose approved page has the summary, with the secret store readable or corrupt, and returns
// the items the worker settled in the handle.
async function workerItems(summary: string, store: 'readable' | 'corrupt'): Promise<Array<{ text: string; preview: string }>> {
  return inProject({ OMC_ENABLE_TOOLS: 'secrets' }, async (project) => {
    const dir = secretsDir(process.env);
    await fsp.mkdir(dir, { recursive: true });
    if (store === 'readable') setSecret(dir, { name: 'DEPLOY', value: SECRET });
    else await fsp.writeFile(path.join(dir, 'store.json'), '{not json');
    writePage(project, approvedPage(summary));
    const runId = startRecallWorker({
      cwd: project,
      root: project,
      sessionId: 'mask-1',
      prompt: PROMPT,
      workerScript: path.join(project, 'unused-worker.mjs'),
      env: {},
    });
    await runRecallWorker({ cwd: project, root: project, sessionId: 'mask-1', prompt: PROMPT, runId });
    const handle = JSON.parse(readFileSync(recallHandlePath(project, 'mask-1'), 'utf-8')) as { items: Array<{ text: string; preview: string }> };
    return handle.items;
  });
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

interface WorkerRun {
  prompt: string;
  env?: Record<string, string>;
  pages?: WikiPage[];
  directives?: unknown[];
  /** Wiki ids injected in the last turn, each with the text it was shown with: they are within the dedupe window. */
  injected?: Array<{ id: string; text: string }>;
  runModel?: ModelRunner;
}

interface SettledItem {
  id: string;
  text: string;
}

function projectMemory(project: string, userDirectives: unknown[]) {
  return {
    version: '1.0.0',
    lastScanned: Date.now(),
    projectRoot: project,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives,
  } as never;
}

// Runs one worker for the prompt over the given pages, directives and injected ids, and returns the items it settled.
async function runWorker(run: WorkerRun): Promise<SettledItem[]> {
  return inProject(run.env ?? {}, async (project) => {
    for (const page of run.pages ?? []) {
      writePage(project, page);
      if (run.env?.OMC_MEMORY === '1') approveSaved(project, page.filename);
    }
    if (run.directives) await saveProjectMemory(project, projectMemory(project, run.directives));
    if (run.injected) {
      const state = readState(project, RUN_SESSION);
      for (const item of run.injected) {
        state.injected[item.id] = { turn: state.turn, sha256: sha256Of(item.text), preview: item.text };
      }
      writeState(project, RUN_SESSION, state);
    }
    const runId = startRecallWorker({
      cwd: project,
      root: project,
      sessionId: RUN_SESSION,
      prompt: run.prompt,
      workerScript: path.join(project, 'unused-worker.mjs'),
      env: {},
    });
    await runRecallWorker({ cwd: project, root: project, sessionId: RUN_SESSION, prompt: run.prompt, runId, runModel: run.runModel });
    const handle = JSON.parse(readFileSync(recallHandlePath(project, RUN_SESSION), 'utf-8')) as { items: SettledItem[] };
    return handle.items;
  });
}

const ids = (items: SettledItem[]): string[] => items.map(item => item.id);

const GERMAN_QUESTION = 'Wann ist das Deployment-Fenster?';
const JAPANESE_QUESTION = 'デプロイはいつ行われますか';
const UNRELATED_PROMPT = 'Welche Farbe hat mein Fahrrad?';
const LOCAL = { OMC_MEMORY: '1' };

const DEPLOYMENT_WINDOW = 'Das Deployment-Fenster ist donnerstags von 14 bis 16 Uhr.';

function pages(): WikiPage[] {
  return [
    approvedPage(DEPLOYMENT_WINDOW, 'deployment-window.md', 'Deployment window'),
    approvedPage('デプロイは木曜日の14時から16時までです。', 'deploy-hours.md', 'デプロイの時間帯'),
    approvedPage('The coffee machine is in the kitchen on the second floor.', 'coffee.md', 'Coffee machine'),
  ];
}

describe('runRecallWorker with the local gate (OMC_MEMORY=1)', () => {
  it('settles the German entry for a German question, which is not a question about the past', async () => {
    expect(ids(await runWorker({ prompt: GERMAN_QUESTION, env: LOCAL, pages: pages() }))).toEqual(['wiki:deployment-window']);
  });

  it('settles the Japanese entry for a Japanese question', async () => {
    expect(ids(await runWorker({ prompt: JAPANESE_QUESTION, env: LOCAL, pages: pages() }))).toEqual(['wiki:deploy-hours']);
  });

  it('settles nothing for a prompt that shares no word with any entry', async () => {
    expect(await runWorker({ prompt: UNRELATED_PROMPT, env: LOCAL, pages: pages() })).toEqual([]);
  });

  it('calls neither the selector model nor the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const runModel = vi.fn(async (): Promise<string | null> => '{"ids":[]}');
    const items = await runWorker({
      prompt: GERMAN_QUESTION,
      env: { ...LOCAL, OMC_MEMORY_SELECTOR: 'model' },
      pages: pages(),
      runModel,
    });
    expect(ids(items)).toEqual(['wiki:deployment-window']);
    expect(runModel).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('leaves out a directive, which the session start already shows', async () => {
    const directives = [{ id: 'd1', timestamp: 1, directive: 'Deployment window is Thursday only', source: 'explicit', priority: 'high' }];
    expect(await runWorker({ prompt: GERMAN_QUESTION, env: LOCAL, directives })).toEqual([]);
    // The same directive is settled by the always gate, which does not leave directives out: the exclusion is the local gate's.
    const always = await runWorker({ prompt: GERMAN_QUESTION, env: { OMC_MEMORY_RECALL_GATE: 'always' }, directives });
    expect(always.map(item => item.text)).toEqual(['Deployment window is Thursday only']);
  });

  it('leaves out an entry that was injected with its current text within the dedupe window', async () => {
    const injected = [{ id: 'wiki:deployment-window', text: DEPLOYMENT_WINDOW }];
    expect(await runWorker({ prompt: GERMAN_QUESTION, env: LOCAL, pages: pages(), injected })).toEqual([]);
  });

  it('settles an entry again when its text changed since it was injected, and leaves it out while the text is unchanged', async () => {
    const older = [{ id: 'wiki:deployment-window', text: 'Das Deployment-Fenster ist donnerstags, 14 bis 16.' }];
    expect(ids(await runWorker({ prompt: GERMAN_QUESTION, env: LOCAL, pages: pages(), injected: older }))).toEqual(['wiki:deployment-window']);
    const current = [{ id: 'wiki:deployment-window', text: DEPLOYMENT_WINDOW }];
    expect(await runWorker({ prompt: GERMAN_QUESTION, env: LOCAL, pages: pages(), injected: current })).toEqual([]);
  });

  it('settles no entry beyond the first three, so an injected one does not bring in the fourth', async () => {
    // The slots carry the words of the question, so each one is an entry the question names: the test checks their order.
    const slotText = (n: number): string => `Das Deployment-Fenster ist donnerstags, Slot ${n}.`;
    const slots = Array.from({ length: 5 }, (_, i) => approvedPage(slotText(i + 1), `slot-${i + 1}.md`, `Deployment window slot ${i + 1}`));
    const prompt = 'Wann ist das Deployment-Fenster?';
    const top = ids(await runWorker({ prompt, env: LOCAL, pages: slots }));
    expect(top).toHaveLength(3);
    const [first, ...rest] = top;
    const injected = [{ id: first, text: slotText(Number(first.replace('wiki:slot-', ''))) }];
    expect(ids(await runWorker({ prompt, env: LOCAL, pages: slots, injected }))).toEqual(rest);
  });

  it('settles both entries that share the topic word of a question', async () => {
    const both = [
      approvedPage('Deploy staging notes.', 'deploy-staging.md', 'Deploy staging'),
      approvedPage('Deploy production notes.', 'deploy-production.md', 'Deploy production'),
    ];
    expect(ids(await runWorker({ prompt: 'Kiedy robimy deploy?', env: LOCAL, pages: both })).sort()).toEqual(['wiki:deploy-production', 'wiki:deploy-staging']);
  });
});

describe('runRecallWorker keeps the escalate and always gates', () => {
  it('escalate serves only a question about the past', async () => {
    const escalate = { OMC_MEMORY_RECALL_GATE: 'escalate' };
    expect(await runWorker({ prompt: GERMAN_QUESTION, env: escalate, pages: pages() })).toEqual([]);
    expect(ids(await runWorker({ prompt: 'Remember the deployment window?', env: escalate, pages: pages() }))).toEqual([
      'wiki:deployment-window',
    ]);
  });

  it('always serves a prompt that is not a question about the past', async () => {
    expect(ids(await runWorker({ prompt: GERMAN_QUESTION, env: { OMC_MEMORY_RECALL_GATE: 'always' }, pages: pages() }))).toEqual([
      'wiki:deployment-window',
    ]);
  });
});

describe('runRecallWorker keeps a switch of the working directory out of the background', () => {
  // One worker of a past question, run from a subdirectory of a project whose external service is on. Returns its model calls.
  async function modelCalls(switchInWorkdir: boolean): Promise<number> {
    return inProject({ OMC_MEMORY: '1', OMC_MEMORY_SELECTOR: 'model' }, async (project) => {
      // The configuration lies beside the project, not in it.
      const file = path.join(process.env.HOME ?? '', 'external-memory.json');
      await fsp.writeFile(file, JSON.stringify({
        provider: { type: 'claude-mem', baseUrl: 'http://127.0.0.1:9', tokenEnv: 'OMC_TEST_CMEM_TOKEN' },
        scope: { userId: 'user' },
        autoRecall: { repositoryRoot: project },
      }));
      Object.assign(process.env, { OMC_MEMORY_EXTERNAL_CONFIG: file, OMC_TEST_CMEM_TOKEN: 'cmem-token' });
      const cwd = path.join(project, 'packages', 'app');
      await fsp.mkdir(cwd, { recursive: true });
      if (switchInWorkdir) {
        await fsp.mkdir(path.join(cwd, '.claude'), { recursive: true });
        await fsp.writeFile(path.join(cwd, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
      }
      writePage(project, approvedPage('Deployment window is Thursday from 14 to 16.'));
      approveSaved(project, 'deploy.md');
      const runModel = vi.fn(async (): Promise<string | null> => '{"ids":[]}');
      const runId = startRecallWorker({
        cwd, root: project, sessionId: RUN_SESSION, prompt: PROMPT, workerScript: path.join(project, 'unused-worker.mjs'), env: {},
      });
      await runRecallWorker({ cwd, root: project, sessionId: RUN_SESSION, prompt: PROMPT, runId, runModel });
      return runModel.mock.calls.length;
    });
  }

  it('calls the model for a past question when no switch forbids the external service', async () => {
    expect(await modelCalls(false)).toBe(1);
  });

  it('calls no model when a switch in the working directory alone forbids the external service', async () => {
    expect(await modelCalls(true)).toBe(0);
  });
});

describe('a prompt in the home directory, which is in no project', () => {
  const SID = 'home-worker-1';
  const HOME_ENV = { OMC_MEMORY: '1', OMC_MEMORY_RECALL: 'on', OMC_MEMORY_RECALL_DELIVERY: 'async' };
  const HOME_PROMPT = 'What is the deploy schedule on Thursday?';
  const RULE = 'Ship on Thursday everywhere.';
  const DRAFT = 'Ship on Thursday from a draft.';
  const WORKER_SCRIPT = path.join(process.cwd(), 'scripts', 'lib', 'memory-recall-worker.mjs');
  const BUILD_BRIDGE = path.join(process.cwd(), 'scripts', 'build-memory-recall-bridge.mjs');

  // The worker file loads dist/hooks/memory-recall-bridge.cjs, which the repository does not contain: build it from the current source.
  beforeAll(() => {
    execFileSync(process.execPath, [BUILD_BRIDGE], { cwd: process.cwd(), stdio: 'ignore', timeout: 120_000 });
  }, 120_000);

  /** Writes a page of the library, which belongs to no project. */
  function writeLibrary(home: string, page: WikiPage): void {
    writePage(globalWikiOf(home), page);
  }

  /** Approves a library page by the sha256 of its file, as the library approval does. */
  function approveLibrary(home: string, filename: string): void {
    const entry = readEntry(globalWikiOf(home), filename);
    if (entry === null) throw new Error(`no library entry ${filename}`);
    approveGlobalEntry(filename, entry.sha256);
  }

  /** Settles the worker of one prompt in the home directory and returns the items of its handle. */
  async function homeItems(home: string, prompt: string): Promise<SettledItem[]> {
    const runId = startRecallWorker({
      cwd: home, root: null, sessionId: SID, prompt, workerScript: path.join(home, 'unused-worker.mjs'), env: {},
    });
    await runRecallWorker({ cwd: home, root: null, sessionId: SID, prompt, runId });
    const handle = JSON.parse(readFileSync(recallHandlePath(null, SID), 'utf-8')) as { items: SettledItem[] };
    return handle.items;
  }

  /**
   * Starts the prompt through the hook's functions. The fake child runs the worker when its prompt is written, so the handle settles
   * before the hook waits for it.
   */
  async function startHomePrompt(home: string, prompt: string) {
    const workers: Promise<void>[] = [];
    fake.onStdinEnd = (data: string) => {
      const request = JSON.parse(data) as { cwd: string; sessionId: string; prompt: string; runId: string };
      workers.push(recallAsyncRun(request));
    };
    const target = { cwd: home, sessionId: SID };
    const runId = recallAsyncStart({ ...target, prompt, workerScript: path.join(home, 'unused-worker.mjs'), env: {} });
    await Promise.all(workers);
    return { target, runId };
  }

  it('settles the approved library entry for a prompt in the home directory, and not an unapproved one', async () => {
    await inFreshDirs(HOME_ENV, async (home) => {
      writeLibrary(home, approvedPage(RULE, 'rule.md', 'Schedule rule'));
      writeLibrary(home, approvedPage('Ship on Thursday from a draft.', 'draft.md', 'Schedule draft'));
      approveLibrary(home, 'rule.md');
      expect(ids(await homeItems(home, HOME_PROMPT))).toEqual(['global:rule']);
    });
  });

  it('keeps the handle of a home prompt in global-memory/state', async () => {
    await inFreshDirs(HOME_ENV, async (home) => {
      writeLibrary(home, approvedPage(RULE, 'rule.md', 'Schedule rule'));
      approveLibrary(home, 'rule.md');
      await homeItems(home, HOME_PROMPT);
      expect(recallHandlePath(null, SID).startsWith(path.join(home, 'omc-home', 'global-memory', 'state') + path.sep)).toBe(true);
      expect(existsSync(recallHandlePath(null, SID))).toBe(true);
    });
  });

  it('answers the async hook with the approved library entry, once', async () => {
    await inFreshDirs(HOME_ENV, async (home) => {
      writeLibrary(home, approvedPage(RULE, 'rule.md', 'Schedule rule'));
      approveLibrary(home, 'rule.md');
      const { target, runId } = await startHomePrompt(home, HOME_PROMPT);
      expect(await recallAsyncWait({ ...target, runId, waitMs: 1000 })).toEqual({ ready: true });
      expect(recallAsyncDeliver(target) ?? '').toContain(RULE);
      expect(recallAsyncDeliver(target)).toBeNull();
    });
  });

  it('delivers no library entry whose page was removed after the worker settled the handle', async () => {
    await inFreshDirs(HOME_ENV, async (home) => {
      writeLibrary(home, approvedPage(RULE, 'rule.md', 'Schedule rule'));
      approveLibrary(home, 'rule.md');
      const { target, runId } = await startHomePrompt(home, HOME_PROMPT);
      expect(await recallAsyncWait({ ...target, runId, waitMs: 1000 })).toEqual({ ready: true });
      // A purge removes the page; the handle was written before it, and it still names the page.
      unlinkSync(path.join(globalWikiOf(home).wikiDir, 'rule.md'));
      expect(readFileSync(recallHandlePath(null, SID), 'utf-8')).toContain(RULE);

      expect(recallAsyncDeliver(target)).toBeNull();
    });
  });

  it('settles the approved library entry through the real worker file, whose root is null, and not the unapproved one', async () => {
    await inFreshDirs(HOME_ENV, async (home) => {
      writeLibrary(home, approvedPage(RULE, 'rule.md', 'Schedule rule'));
      writeLibrary(home, approvedPage(DRAFT, 'draft.md', 'Schedule draft'));
      approveLibrary(home, 'rule.md');
      // The fake child runs the real worker file with the prompt it is given, as the detached child would read it from stdin.
      fake.onStdinEnd = (data: string) => {
        execFileSync(process.execPath, [WORKER_SCRIPT], {
          input: data, cwd: home, env: { ...process.env, OMC_RECALL_WORKER: '1' }, stdio: ['pipe', 'ignore', 'ignore'],
        });
      };
      const target = { cwd: home, sessionId: SID };
      const runId = recallAsyncStart({ ...target, prompt: HOME_PROMPT, workerScript: WORKER_SCRIPT, env: {} });
      expect(await recallAsyncWait({ ...target, runId, waitMs: 1000 })).toEqual({ ready: true });
      const handle = JSON.parse(readFileSync(recallHandlePath(null, SID), 'utf-8')) as { items: SettledItem[] };
      expect(ids(handle.items)).toEqual(['global:rule']);
      expect(JSON.stringify(handle)).not.toContain('from a draft');
    });
  });

  it('does not repeat in the first prompt an entry the session start showed in the home directory', async () => {
    await inFreshDirs(HOME_ENV, async (home) => {
      writeLibrary(home, approvedPage(RULE, 'rule.md', 'Schedule rule'));
      writeLibrary(home, approvedPage(DRAFT, 'draft.md', 'Schedule draft'));
      approveLibrary(home, 'rule.md');
      const start = await sessionStartMemory({ cwd: home, sessionId: SID });
      if (start === null) throw new Error('no start answer');
      const startText = start.blocks.map(block => block.text).join('\n');
      expect(startText).toContain(RULE);
      expect(startText).not.toContain('from a draft');
      expect(start.shown.map(item => item.id)).toEqual(['global:rule']);
      commitSessionStartMemory({ cwd: home, sessionId: SID, shown: start.shown });
      const { target, runId } = await startHomePrompt(home, HOME_PROMPT);
      expect(await recallAsyncWait({ ...target, runId, waitMs: 1000 })).toEqual({ ready: true });
      expect(recallAsyncDeliver(target)).toBeNull();
    });
  });

  it('drops the handle of a home prompt when the next prompt is not served', async () => {
    await inFreshDirs(HOME_ENV, async (home) => {
      writeLibrary(home, approvedPage(RULE, 'rule.md', 'Schedule rule'));
      approveLibrary(home, 'rule.md');
      const { target, runId } = await startHomePrompt(home, HOME_PROMPT);
      recallAsyncCancel(target);
      expect(existsSync(recallHandlePath(null, SID))).toBe(false);
      expect(await recallAsyncWait({ ...target, runId, waitMs: 0 })).toEqual({ ready: false });
      expect(recallAsyncDeliver(target)).toBeNull();
    });
  });

  it('keeps a project prompt as it was: its handle stays in the project, and global-memory/state is not written', async () => {
    await inProject(LOCAL, async (project) => {
      writePage(project, approvedPage(DEPLOYMENT_WINDOW, 'deploy.md', 'Deployment window'));
      approveSaved(project, 'deploy.md');
      const runId = startRecallWorker({
        cwd: project, root: project, sessionId: SID, prompt: GERMAN_QUESTION, workerScript: path.join(project, 'unused-worker.mjs'), env: {},
      });
      await runRecallWorker({ cwd: project, root: project, sessionId: SID, prompt: GERMAN_QUESTION, runId });
      expect(existsSync(recallHandlePath(project, SID))).toBe(true);
      expect(existsSync(path.join(process.env.OMC_HOME ?? '', 'global-memory', 'state'))).toBe(false);
    });
  });
});

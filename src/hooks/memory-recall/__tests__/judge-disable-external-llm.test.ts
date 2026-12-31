/**
 * security.disableExternalLLM and the recall hook. A judge or a reranker at a remote address is refused and behaves as when it
 * is not set: no request, and recall answers from the approved items and the pointers. An external memory service at a remote
 * address gets no request, and recall answers as it does when that service fails. A literal loopback address works, and
 * without the switch nothing changes. The switch is read from the working directory, from its worktree root and from the project
 * file of the recall root.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { realpathSync } from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { writePage } from '../../wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../wiki/types.js';
import { runRecall } from '../recall.js';
import { askJudge, judgeConfigFrom } from '../judge.js';
import { refreshMemoryIndex } from '../bridge.js';
import { searchMemoryWiki } from '../../wiki/memory-index.js';
import { memoryEgress } from '../../../lib/external-policy.js';
import { startFakeService, writeProviderFiles, type FakeService } from '../../../lib/memory-provider/__tests__/fake-memory-service.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';

const SESSION = 'session-disable-external-llm';
const PAST_PROMPT = 'jak ustaliliśmy wcześniej, kiedy robimy deploy?';
// Shares no word with the approved page, so only the free page can be recalled.
const UNAPPROVED_PROMPT = 'jak ustaliliśmy wcześniej, kiedy robimy checklist?';
const ON = { OMC_MEMORY_RECALL: 'on' };
const REMOTE_JUDGE = 'https://judge.example/v1/chat';
const REMOTE_RERANK = 'https://rerank.example/v1';
const REMOTE_MEMORY = 'https://memory.example.test';
const REMOTE_EMBED = 'https://embeddings.example.test/v1';
const APPROVED = 'Deploy tylko w czwartek po 14:00';
const FREE = 'Deploy checklist notes in full.';
/** Variables that decide the security switch and the embedding endpoint; each test starts without them. */
const CLEARED_ENV = ['OMC_SECURITY', 'OMC_EMBED_URL', 'OMC_EMBED_MODEL'] as const;

let root: string;
let home: string;
// The provider configuration lives beside the working directory, not in it: a file inside the project of the working directory is refused.
let admin: string;
let savedHome: string | undefined;
let savedUserProfile: string | undefined;
let savedIndex: string | undefined;
let savedEnv: Record<string, string | undefined> = {};
let service: FakeService | null = null;

function wikiPage(filename: string, title: string, content: string, extra: Partial<WikiPageFrontmatter> = {}): WikiPage {
  return {
    filename,
    content,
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
      ...extra,
    },
  };
}

/** One approved page (recall_summary, shares one word with the prompt) and one free page that only a judge can pick. */
function seedPages(): void {
  writePage(root, wikiPage('deploy.md', 'Deploy', 'Deploy notes in full.', { recall: true, recall_summary: APPROVED }));
  writePage(root, wikiPage('checklist.md', 'Deploy checklist', FREE, { recall: true }));
}

/** Writes the project file that turns the switch on for `dir` (the recall root by default), as a user would. */
async function setSwitch(on: boolean, dir: string = root): Promise<void> {
  if (!on) return;
  await fsp.mkdir(path.join(dir, '.claude'), { recursive: true });
  await fsp.writeFile(path.join(dir, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
}

/** Makes the process run in `dir`, as a session started there does. The security cache is cleared for the new directory. */
function runningIn(dir: string): void {
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  clearSecurityConfigCache();
}

function judgeAnswer(relevant: number[]): Response {
  const verdicts = relevant.map(n => ({ n, verdict: 'relevant' }));
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ verdicts }) } }] }));
}

function rerankAnswer(): Response {
  return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }));
}

/** One vector per input, as an embedding endpoint answers a request. */
function embeddingAnswer(init: RequestInit | undefined): Response {
  const inputs = (JSON.parse(String(init?.body)) as { input: string[] }).input;
  return new Response(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: [1, 0] })) }));
}

// The working directory of the session is the project itself unless a test moves it: the switch is read from it and from its worktree root.
async function recall(env: NodeJS.ProcessEnv, prompt: string = PAST_PROMPT, cwd: string = root): Promise<string | null> {
  const result = await runRecall({ cwd, root, utilityRoot: root, sessionId: SESSION, prompt, env, now: Date.now() });
  return result.context;
}

beforeEach(async () => {
  // Projects that write OMC state live under the home directory, not under the system temp directory.
  root = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'recall-disable-root-')));
  home = realpathSync.native(await fsp.mkdtemp(path.join(os.homedir(), 'recall-disable-home-')));
  admin = realpathSync.native(await fsp.mkdtemp(path.join(os.tmpdir(), 'recall-disable-admin-')));
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  savedIndex = process.env.OMC_MEMORY_INDEX;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_MEMORY_INDEX = '1';
  savedEnv = Object.fromEntries(CLEARED_ENV.map(key => [key, process.env[key]]));
  for (const key of CLEARED_ENV) delete process.env[key];
  // The process runs in a neutral directory; the session directory is passed to recall, and it is the project unless a test moves it.
  runningIn(home);
});

afterEach(async () => {
  if (service) await service.close();
  service = null;
  vi.restoreAllMocks();
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
  if (savedIndex === undefined) delete process.env.OMC_MEMORY_INDEX;
  else process.env.OMC_MEMORY_INDEX = savedIndex;
  for (const key of CLEARED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  clearSecurityConfigCache();
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.rm(home, { recursive: true, force: true });
  await fsp.rm(admin, { recursive: true, force: true });
});

describe('disableExternalLLM and the judge', () => {
  it('with no approved hit, a refused judge gives the free page as a pointer by its title, and sends no request', async () => {
    await setSwitch(true);
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => judgeAnswer([1]));

    const context = await recall({ ...ON, OMC_MEMORY_JUDGE_URL: REMOTE_JUDGE }, UNAPPROVED_PROMPT);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(context).not.toContain(APPROVED);
    expect(context).not.toContain(FREE);
    expect(context).toContain('Deploy checklist');
  });

  it('sends the judge no request at a remote address, and the approved item is still recalled', async () => {
    await setSwitch(true);
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => judgeAnswer([1]));

    const context = await recall({ ...ON, OMC_MEMORY_JUDGE_URL: REMOTE_JUDGE });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(context).toContain(APPROVED);
    expect(context).not.toContain(FREE);
  });

  it('calls the judge at a remote address when the switch is not set, as before', async () => {
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => judgeAnswer([1]));

    const context = await recall({ ...ON, OMC_MEMORY_JUDGE_URL: REMOTE_JUDGE });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(context).toContain(FREE);
  });

  it('still calls a judge at the literal loopback address with the switch set', async () => {
    await setSwitch(true);
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => judgeAnswer([1]));

    const context = await recall({ ...ON, OMC_MEMORY_JUDGE_URL: 'http://127.0.0.1:9/judge' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(context).toContain(FREE);
  });
});

describe('disableExternalLLM and the reranker', () => {
  it('sends the reranker no request at a remote address, and the approved item is still recalled', async () => {
    await setSwitch(true);
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => rerankAnswer());

    const context = await recall({ ...ON, OMC_MEMORY_RERANK_URL: REMOTE_RERANK });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(context).toContain(APPROVED);
    expect(context).not.toContain(FREE);
  });

  it('calls the reranker at a remote address when the switch is not set, as before', async () => {
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => rerankAnswer());

    const context = await recall({ ...ON, OMC_MEMORY_RERANK_URL: REMOTE_RERANK });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(context).toContain(FREE);
  });
});

describe('disableExternalLLM and the external memory search', () => {
  it('sends no search to a remote provider, and the approved item is still recalled', async () => {
    await setSwitch(true);
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"results":[]}'));
    const env = { ...ON, ...writeProviderFiles(admin, REMOTE_MEMORY, { autoRecall: { repositoryRoot: root, timeoutMs: 1500 } }) };

    const context = await recall(env);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(context).toContain(APPROVED);
  });

  it('searches a provider at the literal loopback address with the switch set', async () => {
    await setSwitch(true);
    service = await startFakeService(() => ({ status: 200, body: '{"results":[]}' }));
    const env = { ...ON, ...writeProviderFiles(admin, service.origin, { autoRecall: { repositoryRoot: root, timeoutMs: 1500 } }) };

    await recall(env);

    expect(service.requests).toHaveLength(1);
  });

  it('searches a remote provider when the switch is not set, as before', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"results":[]}'));
    const env = { ...ON, ...writeProviderFiles(admin, REMOTE_MEMORY, { autoRecall: { repositoryRoot: root, timeoutMs: 1500 } }) };

    await recall(env);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('disableExternalLLM and the project directory', () => {
  it('applies the switch of the project root when the session runs in a subdirectory: judge and provider get no request', async () => {
    const app = path.join(root, 'packages', 'app');
    await fsp.mkdir(app, { recursive: true });
    await setSwitch(true);
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => judgeAnswer([1]));
    const env = { ...ON, ...writeProviderFiles(admin, REMOTE_MEMORY, { autoRecall: { repositoryRoot: root, timeoutMs: 1500 } }) };

    const context = await recall({ ...env, OMC_MEMORY_JUDGE_URL: REMOTE_JUDGE }, PAST_PROMPT, app);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(context).toContain(APPROVED);
    expect(context).not.toContain(FREE);
  });

  it('applies the switch of the project root when the session runs in a subdirectory: no remote embedding request', async () => {
    const app = path.join(root, 'packages', 'app');
    await fsp.mkdir(app, { recursive: true });
    await setSwitch(true);
    seedPages();
    process.env.OMC_EMBED_URL = REMOTE_EMBED;
    process.env.OMC_EMBED_MODEL = 'text-embedding-3-small';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"data":[]}'));

    const context = await recall(ON, PAST_PROMPT, app);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(context).toContain(APPROVED);
  });

  it('applies a switch that is only in the working directory to the judge, the reranker and the provider', async () => {
    const app = path.join(root, 'packages', 'app');
    await setSwitch(true, app);
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => judgeAnswer([1]));
    const providerEnv = writeProviderFiles(admin, REMOTE_MEMORY, { autoRecall: { repositoryRoot: root, timeoutMs: 1500 } });

    await recall({ ...ON, OMC_MEMORY_JUDGE_URL: REMOTE_JUDGE }, PAST_PROMPT, app);
    await recall({ ...ON, OMC_MEMORY_RERANK_URL: REMOTE_RERANK }, PAST_PROMPT, app);
    await recall({ ...ON, ...providerEnv }, PAST_PROMPT, app);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('applies a switch that is only in the working directory to the embedding endpoint: no remote embedding request', async () => {
    const app = path.join(root, 'packages', 'app');
    await setSwitch(true, app);
    seedPages();
    process.env.OMC_EMBED_URL = REMOTE_EMBED;
    process.env.OMC_EMBED_MODEL = 'text-embedding-3-small';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"data":[]}'));

    const context = await recall(ON, PAST_PROMPT, app);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(context).toContain(APPROVED);
  });

  it('calls a judge at the literal address [::1] with the switch set', async () => {
    await setSwitch(true);
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => judgeAnswer([1]));

    const context = await recall({ ...ON, OMC_MEMORY_JUDGE_URL: 'http://[::1]:9/judge' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(context).toContain(FREE);
  });

  it('calls a reranker at the literal address 127.0.0.1 with the switch set', async () => {
    await setSwitch(true);
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => rerankAnswer());

    const context = await recall({ ...ON, OMC_MEMORY_RERANK_URL: 'http://127.0.0.1:9' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(context).toContain(FREE);
  });

  it('with the switch set, a remote judge is not configured and a local reranker still works', async () => {
    await setSwitch(true);
    seedPages();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => rerankAnswer());

    const context = await recall({ ...ON, OMC_MEMORY_JUDGE_URL: REMOTE_JUDGE, OMC_MEMORY_RERANK_URL: 'http://127.0.0.1:9' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('http://127.0.0.1:9/rerank');
    expect(context).toContain(FREE);
  });
});

describe('disableExternalLLM and the vectors of the index', () => {
  it('sends no vector request to a remote endpoint when the switch is only in the working directory: refresh and search', async () => {
    const app = path.join(root, 'packages', 'app');
    await fsp.mkdir(app, { recursive: true });
    await setSwitch(true, app);
    seedPages();
    process.env.OMC_EMBED_URL = REMOTE_EMBED;
    process.env.OMC_EMBED_MODEL = 'text-embedding-3-small';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => embeddingAnswer(init));

    await refreshMemoryIndex(root, app);
    await searchMemoryWiki(root, PAST_PROMPT, { limit: 5, kinds: ['wiki'], egress: memoryEgress(app, root) });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps a literal loopback endpoint under the same switch: the search still calls it', async () => {
    const app = path.join(root, 'packages', 'app');
    await fsp.mkdir(app, { recursive: true });
    await setSwitch(true, app);
    seedPages();
    process.env.OMC_EMBED_URL = 'http://127.0.0.1:11434/v1';
    process.env.OMC_EMBED_MODEL = 'text-embedding-3-small';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => embeddingAnswer(init));

    await searchMemoryWiki(root, PAST_PROMPT, { limit: 5, kinds: ['wiki'], egress: memoryEgress(app, root) });

    const urls = fetchSpy.mock.calls.map(call => String(call[0]));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every(url => url.startsWith('http://127.0.0.1:11434/v1/'))).toBe(true);
  });

  it('calls the remote endpoint once the switch is lifted: the refresh and the search send their vectors', async () => {
    const app = path.join(root, 'packages', 'app');
    await fsp.mkdir(app, { recursive: true });
    await setSwitch(true, app);
    seedPages();
    process.env.OMC_EMBED_URL = REMOTE_EMBED;
    process.env.OMC_EMBED_MODEL = 'text-embedding-3-small';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => embeddingAnswer(init));

    await refreshMemoryIndex(root, app);
    expect(fetchSpy).not.toHaveBeenCalled();

    await fsp.rm(path.join(app, '.claude', 'omc.jsonc'));
    clearSecurityConfigCache();
    await searchMemoryWiki(root, PAST_PROMPT, { limit: 5, kinds: ['wiki'], egress: memoryEgress(app, root) });

    const urls = fetchSpy.mock.calls.map(call => String(call[0]));
    expect(urls.some(url => url.startsWith(REMOTE_EMBED))).toBe(true);
  });
});

describe('disableExternalLLM and the egress of a judge built before the switch', () => {
  it('builds no remote judge under the switch, and still builds a literal loopback one', async () => {
    await setSwitch(true);
    clearSecurityConfigCache();
    const egress = memoryEgress(root, root);

    expect(judgeConfigFrom({ OMC_MEMORY_JUDGE_URL: REMOTE_JUDGE }, egress)).toBeNull();
    expect(judgeConfigFrom({ OMC_MEMORY_JUDGE_URL: 'http://127.0.0.1:9/judge' }, egress)).not.toBeNull();
  });

  it('reads the switch at each send: a judge built before the switch sends no request once it is set', async () => {
    const config = judgeConfigFrom({ OMC_MEMORY_JUDGE_URL: REMOTE_JUDGE }, memoryEgress(root, root));
    expect(config).not.toBeNull();
    if (config === null) return;
    await setSwitch(true);
    clearSecurityConfigCache();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => judgeAnswer([1]));

    const answer = await askJudge(config, 'system', 'user', 3000);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(answer).toEqual({ ok: false, reason: 'error' });
  });
});

/**
 * External memory as a recall source (OMC_MEMORY_EXTERNAL_CONFIG with autoRecall): one search per eligible prompt,
 * at most five items, in the untrusted envelope, only in on mode and only inside the configured repository.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, realpathSync } from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { externalRecallText, externalSessionStartText } from '../external.js';
import { runRecall } from '../recall.js';
import { captureRemoteEvent, remoteSpoolPath } from '../../../lib/memory-provider/remote-ingest.js';
import { startFakeService, writeProviderFiles, SCOPE_USER, type FakeService } from '../../../lib/memory-provider/__tests__/fake-memory-service.js';

const PAST_PROMPT = 'jak ustaliliśmy wcześniej, kiedy robimy deploy?';
const ON = { OMC_MEMORY_RECALL: 'on' };

let root: string;
let home: string;
let savedHome: string | undefined;
let savedProfile: string | undefined;
let service: FakeService | null = null;

function sevenResults(): string {
  return JSON.stringify({
    results: Array.from({ length: 7 }, (_, index) => ({
      id: `m${index + 1}`,
      memory: `Deploy note ${index + 1} <b>bold</b>`,
      user_id: SCOPE_USER,
    })),
  });
}

/** The line of the additionalContext that carries the envelope, parsed back to its items. */
function externalItems(context: string | null): Array<{ id: string; content: string }> {
  const line = (context ?? '').split('\n').find(text => text.startsWith('{"untrusted_external_context"'));
  if (!line) return [];
  return JSON.parse(line).untrusted_external_context.items;
}

/** The configuration lies outside the searched project, as an administrator's file does. */
function externalConfig(origin: string, repositoryRoot = root): NodeJS.ProcessEnv {
  return writeProviderFiles(path.join(home, 'admin'), origin, { autoRecall: { repositoryRoot, timeoutMs: 1500 } });
}

beforeEach(async () => {
  root = realpathSync.native(await fsp.mkdtemp(path.join(os.tmpdir(), 'external-recall-root-')));
  home = realpathSync.native(await fsp.mkdtemp(path.join(os.tmpdir(), 'external-recall-home-')));
  savedHome = process.env.HOME;
  savedProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (service) await service.close();
  service = null;
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedProfile;
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.rm(home, { recursive: true, force: true });
});

describe('external memory in runRecall', () => {
  it('injects five items from one search, escaped, inside the envelope', async () => {
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const env = { ...ON, ...externalConfig(service.origin) };
    const result = await runRecall({ cwd: root, root, utilityRoot: root, sessionId: 'session-external-1', prompt: PAST_PROMPT, env, now: Date.now() });
    expect(service.requests).toHaveLength(1);
    expect(service.requests[0].url).toBe('/memories/search');
    const items = externalItems(result.context);
    expect(items.map(item => item.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    expect(items[0].content).toBe('Deploy note 1 <b>bold</b>');
    expect(result.context).not.toContain('<b>bold');
  });

  it('does not search for a prompt that does not ask about the past under the default gate', async () => {
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const env = { ...ON, ...externalConfig(service.origin) };
    const result = await runRecall({ cwd: root, root, utilityRoot: root, sessionId: 'session-external-2', prompt: 'napisz funkcję sortującą', env, now: Date.now() });
    expect(result.context).toBeNull();
    expect(service.requests).toHaveLength(0);
  });

  it('refuses a configuration inside the searched project, wherever the process runs', async () => {
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const env = { ...ON, ...writeProviderFiles(root, service.origin) };
    const result = await runRecall({ cwd: root, root, utilityRoot: root, sessionId: 'session-external-inside', prompt: PAST_PROMPT, env, now: Date.now() });
    expect(result.context).toBeNull();
    expect(service.requests).toHaveLength(0);
  });

  it('sends nothing to claude-mem for a configuration inside the project, at a prompt or at session start', async () => {
    service = await startFakeService(() => ({ status: 200, body: JSON.stringify({ context: 'earlier work' }) }));
    const config = JSON.stringify({
      provider: { type: 'claude-mem', baseUrl: service.origin, tokenEnv: 'OMC_TEST_CMEM_TOKEN' },
      scope: { userId: SCOPE_USER },
      autoRecall: { repositoryRoot: root },
    });
    const inside = path.join(root, 'external-memory.json');
    const outside = path.join(home, 'external-memory.json');
    await fsp.writeFile(inside, config);
    await fsp.writeFile(outside, config);
    const env = { OMC_TEST_CMEM_TOKEN: 'cmem-token', OMC_MEMORY_EXTERNAL_CONFIG: inside };
    expect(await externalRecallText(root, root, PAST_PROMPT, env)).toBeNull();
    expect(await externalSessionStartText(root, env)).toBeNull();
    expect(service.requests).toHaveLength(0);
    expect(await externalSessionStartText(root, { ...env, OMC_MEMORY_EXTERNAL_CONFIG: outside })).toContain('earlier work');
  });

  it('sends nothing to claude-mem at session start from a subdirectory when the switch is in the repository root', async () => {
    service = await startFakeService(() => ({ status: 200, body: JSON.stringify({ context: 'earlier work' }) }));
    const config = JSON.stringify({
      provider: { type: 'claude-mem', baseUrl: service.origin, tokenEnv: 'OMC_TEST_CMEM_TOKEN' },
      scope: { userId: SCOPE_USER },
      autoRecall: { repositoryRoot: root },
    });
    const file = path.join(home, 'external-memory.json');
    await fsp.writeFile(file, config);
    const sub = path.join(root, 'packages', 'app');
    await fsp.mkdir(sub, { recursive: true });
    const env = { OMC_TEST_CMEM_TOKEN: 'cmem-token', OMC_MEMORY_EXTERNAL_CONFIG: file };
    expect(await externalSessionStartText(sub, env)).toContain('earlier work');

    await fsp.mkdir(path.join(root, '.claude'), { recursive: true });
    await fsp.writeFile(path.join(root, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const requestsBefore = service.requests.length;
    expect(await externalSessionStartText(sub, env)).toBeNull();
    expect(service.requests).toHaveLength(requestsBefore);
  });

  it('sends nothing to claude-mem at session start when the switch is in the .git root above a configured package with its own marker', async () => {
    service = await startFakeService(() => ({ status: 200, body: JSON.stringify({ context: 'earlier work' }) }));
    // The project root is `root` (its .git entry). The configured root is a package below it that has its own package.json,
    // so a marker walk from the working directory stops at the package and never reaches the switch.
    await fsp.mkdir(path.join(root, '.git'), { recursive: true });
    const app = path.join(root, 'packages', 'app');
    const src = path.join(app, 'src');
    await fsp.mkdir(src, { recursive: true });
    await fsp.writeFile(path.join(app, 'package.json'), '{}');
    const file = path.join(home, 'external-memory.json');
    await fsp.writeFile(file, JSON.stringify({
      provider: { type: 'claude-mem', baseUrl: service.origin, tokenEnv: 'OMC_TEST_CMEM_TOKEN' },
      scope: { userId: SCOPE_USER },
      autoRecall: { repositoryRoot: app },
    }));
    const env = { OMC_TEST_CMEM_TOKEN: 'cmem-token', OMC_MEMORY_EXTERNAL_CONFIG: file };
    expect(await externalSessionStartText(src, env)).toContain('earlier work');

    await fsp.mkdir(path.join(root, '.claude'), { recursive: true });
    await fsp.writeFile(path.join(root, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const requestsBefore = service.requests.length;
    expect(await externalSessionStartText(src, env)).toBeNull();
    expect(service.requests).toHaveLength(requestsBefore);
  });

  it('reads the switch from the project root at session start, when the configured root is narrower than the project', async () => {
    service = await startFakeService(() => ({ status: 200, body: JSON.stringify({ context: 'earlier work' }) }));
    const app = path.join(root, 'packages', 'app');
    const src = path.join(app, 'src');
    await fsp.mkdir(src, { recursive: true });
    // A project marker at the root: the project root is `root`, and the configured root is the package below it.
    await fsp.writeFile(path.join(root, 'package.json'), '{}');
    const file = path.join(home, 'external-memory.json');
    await fsp.writeFile(file, JSON.stringify({
      provider: { type: 'claude-mem', baseUrl: service.origin, tokenEnv: 'OMC_TEST_CMEM_TOKEN' },
      scope: { userId: SCOPE_USER },
      autoRecall: { repositoryRoot: app },
    }));
    const env = { OMC_TEST_CMEM_TOKEN: 'cmem-token', OMC_MEMORY_EXTERNAL_CONFIG: file };
    expect(await externalSessionStartText(src, env)).toContain('earlier work');

    await fsp.mkdir(path.join(root, '.claude'), { recursive: true });
    await fsp.writeFile(path.join(root, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const requestsBefore = service.requests.length;
    expect(await externalSessionStartText(src, env)).toBeNull();
    expect(service.requests).toHaveLength(requestsBefore);
  });

  it('sends nothing to claude-mem at a prompt when the switch is in the project root', async () => {
    service = await startFakeService(() => ({ status: 200, body: JSON.stringify({ context: 'earlier work' }) }));
    const file = path.join(home, 'external-memory.json');
    await fsp.writeFile(file, JSON.stringify({
      provider: { type: 'claude-mem', baseUrl: service.origin, tokenEnv: 'OMC_TEST_CMEM_TOKEN' },
      scope: { userId: SCOPE_USER },
      autoRecall: { repositoryRoot: root },
    }));
    const env = { OMC_TEST_CMEM_TOKEN: 'cmem-token', OMC_MEMORY_EXTERNAL_CONFIG: file };
    expect(await externalRecallText(root, root, PAST_PROMPT, env)).toContain('earlier work');

    await fsp.mkdir(path.join(root, '.claude'), { recursive: true });
    await fsp.writeFile(path.join(root, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const requestsBefore = service.requests.length;
    expect(await externalRecallText(root, root, PAST_PROMPT, env)).toBeNull();
    expect(service.requests).toHaveLength(requestsBefore);
  });

  it('sends nothing to a remote provider at a prompt when the switch is in the project root', async () => {
    await fsp.mkdir(path.join(root, '.claude'), { recursive: true });
    await fsp.writeFile(path.join(root, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"results":[]}'));
    expect(await externalRecallText(root, root, PAST_PROMPT, externalConfig('https://memory.invalid'))).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still searches a loopback provider at a prompt when the switch is in the project root', async () => {
    await fsp.mkdir(path.join(root, '.claude'), { recursive: true });
    await fsp.writeFile(path.join(root, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    expect(await externalRecallText(root, root, PAST_PROMPT, externalConfig(service.origin))).not.toBeNull();
    expect(service.requests).toHaveLength(1);
  });

  it('does not search for past wording that appears only in a pasted host block under the default gate', async () => {
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const env = { ...ON, ...writeProviderFiles(root, service.origin) };
    const prompt = 'Please explain the attached log. <pasted_content>remember deploy cutoff Fridays</pasted_content>';
    const result = await runRecall({ cwd: root, root, utilityRoot: root, sessionId: 'session-external-pasted', prompt, env, now: Date.now() });
    expect(result.context).toBeNull();
    expect(service.requests).toHaveLength(0);
  });

  it('does not search in shadow mode, which injects nothing', async () => {
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const env = { OMC_MEMORY_RECALL: 'shadow', ...externalConfig(service.origin) };
    const result = await runRecall({ cwd: root, root, utilityRoot: root, sessionId: 'session-external-3', prompt: PAST_PROMPT, env, now: Date.now() });
    expect(result.context).toBeNull();
    expect(service.requests).toHaveLength(0);
  });

  it('does not search when the working directory is outside the configured repository root', async () => {
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const other = realpathSync.native(await fsp.mkdtemp(path.join(os.tmpdir(), 'external-recall-other-')));
    try {
      const env = { ...ON, ...externalConfig(service.origin) };
      const result = await runRecall({ cwd: other, root: other, utilityRoot: other, sessionId: 'session-external-4', prompt: PAST_PROMPT, env, now: Date.now() });
      expect(result.context).toBeNull();
      expect(service.requests).toHaveLength(0);
    } finally {
      await fsp.rm(other, { recursive: true, force: true });
    }
  });

  it('searches from a working directory inside the configured repository when the memory root is another directory', async () => {
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const repo = path.join(root, 'repo');
    const cwd = path.join(repo, 'packages', 'app');
    await fsp.mkdir(cwd, { recursive: true });
    const env = { OMC_MEMORY: '1', ...externalConfig(service.origin, repo) };
    expect(await externalRecallText(cwd, root, PAST_PROMPT, env)).not.toBeNull();
    expect(service.requests).toHaveLength(1);
  });

  it('sends nothing from a working directory outside the configured repository when the memory root is inside it', async () => {
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const repo = path.join(root, 'repo');
    const memoryRoot = path.join(repo, 'memory');
    await fsp.mkdir(memoryRoot, { recursive: true });
    const other = realpathSync.native(await fsp.mkdtemp(path.join(os.tmpdir(), 'external-recall-other-')));
    try {
      const env = { OMC_MEMORY: '1', ...externalConfig(service.origin, repo) };
      expect(await externalRecallText(other, memoryRoot, PAST_PROMPT, env)).toBeNull();
      expect(service.requests).toHaveLength(0);
    } finally {
      await fsp.rm(other, { recursive: true, force: true });
    }
  });

  it('queues and sends no event while the switch is set only in the working directory, and sends once it is lifted', async () => {
    const cwd = path.join(root, 'packages', 'app');
    await fsp.mkdir(path.join(cwd, '.claude'), { recursive: true });
    const switchFile = path.join(cwd, '.claude', 'omc.jsonc');
    await fsp.writeFile(switchFile, JSON.stringify({ security: { disableExternalLLM: true } }));
    const env = {
      OMC_MEMORY_REMOTE_INGEST: '1',
      OMC_MEMORY_REMOTE_URL: 'http://127.0.0.1:9',
      OMC_MEMORY_REMOTE_KEY_ENV: 'OMC_MEMORY_REMOTE_KEY',
      OMC_MEMORY_REMOTE_KEY: 'remote-key',
    };
    const event = (id: string) => ({
      session_id: 'session-remote-cwd', cwd, tool_name: 'Bash', tool_use_id: id,
      tool_input: { command: `echo ${id}` }, tool_response: { stdout: 'ok', exit_code: 0 },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{"accepted":1}', { status: 202 }));

    await captureRemoteEvent({ payload: event('tu-switched'), root, cwd, env, now: Date.now() });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(existsSync(remoteSpoolPath(root))).toBe(false);

    await fsp.rm(switchFile);
    await captureRemoteEvent({ payload: event('tu-lifted'), root, cwd, env, now: Date.now() });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(body.batch.map((envelope: { payload: { tool_use_id: string } }) => envelope.payload.tool_use_id)).toEqual(['tu-lifted']);
  });

  it('refuses claude-mem at a loopback address under the switch, at a prompt and at session start', async () => {
    service = await startFakeService(() => ({ status: 200, body: JSON.stringify({ context: 'earlier work' }) }));
    const file = path.join(home, 'external-memory.json');
    await fsp.writeFile(file, JSON.stringify({
      provider: { type: 'claude-mem', baseUrl: service.origin, tokenEnv: 'OMC_TEST_CMEM_TOKEN' },
      scope: { userId: SCOPE_USER },
      autoRecall: { repositoryRoot: root },
    }));
    const env = { OMC_TEST_CMEM_TOKEN: 'cmem-token', OMC_MEMORY_EXTERNAL_CONFIG: file };
    expect(await externalRecallText(root, root, PAST_PROMPT, env)).toContain('earlier work');
    expect(await externalSessionStartText(root, env)).toContain('earlier work');

    await fsp.mkdir(path.join(root, '.claude'), { recursive: true });
    await fsp.writeFile(path.join(root, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const requestsBefore = service.requests.length;
    expect(await externalRecallText(root, root, PAST_PROMPT, env)).toBeNull();
    expect(await externalSessionStartText(root, env)).toBeNull();
    expect(service.requests).toHaveLength(requestsBefore);
  });

  it('stops claude-mem at session start for a switch in CLAUDE_PROJECT_DIR, although the working directory has none', async () => {
    service = await startFakeService(() => ({ status: 200, body: JSON.stringify({ context: 'earlier work' }) }));
    const file = path.join(home, 'external-memory.json');
    await fsp.writeFile(file, JSON.stringify({
      provider: { type: 'claude-mem', baseUrl: service.origin, tokenEnv: 'OMC_TEST_CMEM_TOKEN' },
      scope: { userId: SCOPE_USER },
      autoRecall: { repositoryRoot: root },
    }));
    const env = { OMC_TEST_CMEM_TOKEN: 'cmem-token', OMC_MEMORY_EXTERNAL_CONFIG: file };
    expect(await externalSessionStartText(root, env)).toContain('earlier work');

    const project = path.join(home, 'project');
    await fsp.mkdir(path.join(project, '.claude'), { recursive: true });
    await fsp.writeFile(path.join(project, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const requestsBefore = service.requests.length;
    expect(await externalSessionStartText(root, { ...env, CLAUDE_PROJECT_DIR: project })).toBeNull();
    expect(service.requests).toHaveLength(requestsBefore);
  });

  it('injects nothing from the external service when it fails', async () => {
    service = await startFakeService(() => ({ status: 500 }));
    const env = { ...ON, ...externalConfig(service.origin) };
    const result = await runRecall({ cwd: root, root, utilityRoot: root, sessionId: 'session-external-5', prompt: PAST_PROMPT, env, now: Date.now() });
    expect(service.requests).toHaveLength(1);
    expect(result.context).toBeNull();
  });
});

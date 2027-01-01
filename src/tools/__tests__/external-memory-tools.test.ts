/**
 * External memory tools: the on-demand search (only without autoRecall), explicit get and forget (only with
 * delete.enabled), their bounds, the exact-match check before any DELETE, and the host approval flag in tools/list.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildAllTools, buildListToolsResponse } from '../../mcp/tool-registry.js';
import { externalMemoryToolsFor } from '../external-memory-tools.js';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { clearSecurityConfigCache, getSecurityConfig } from '../../lib/security-config.js';
import {
  SCOPE_USER, startFakeService, writeProviderFiles, type FakeService,
} from '../../lib/memory-provider/__tests__/fake-memory-service.js';

const MEMORY_ID = 'm1';
const record = (memory: string, userId = SCOPE_USER) => JSON.stringify({ id: MEMORY_ID, memory, user_id: userId });

let dir: string;
let service: FakeService | null = null;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'external-tools-')));
});

afterEach(async () => {
  if (service) await service.close();
  service = null;
  rmSync(dir, { recursive: true, force: true });
});

async function callTool(env: NodeJS.ProcessEnv, name: string, args: Record<string, unknown>) {
  const tool = buildAllTools(env).find(candidate => candidate.name === name);
  if (!tool) throw new Error(`tool ${name} is not registered`);
  return tool.handler(args);
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content[0].text;
}

const FULL = { delete: { enabled: true, timeoutMs: 2000 }, autoRecall: false } as const;

describe('pre-approval in an SDK session', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('leaves external_memory_forget and memory_feedback out of allowedTools, since the host confirms each call', async () => {
    const env = writeProviderFiles(dir, 'http://127.0.0.1:1', { ...FULL });
    for (const [key, value] of Object.entries({ ...env, OMC_MEMORY_UTILITY: '1' })) {
      if (value !== undefined) vi.stubEnv(key, value);
    }
    vi.resetModules();
    const server = await import('../../mcp/omc-tools-server.js');
    expect(server.omcToolNames).toEqual(expect.arrayContaining(['mcp__t__external_memory_forget', 'mcp__t__memory_feedback']));
    const { createOmcSession } = await import('../../index.js');
    const session = createOmcSession({ skipConfigLoad: true, skipContextInjection: true });
    const allowed = session.queryOptions.options.allowedTools ?? [];
    expect(allowed).toContain('mcp__t__external_memory_get');
    expect(allowed).not.toContain('mcp__t__external_memory_forget');
    expect(allowed).not.toContain('mcp__t__memory_feedback');
  });

  it('lists the per-call confirmation flag on the in-process server as well as the standalone registry', async () => {
    const env = writeProviderFiles(dir, 'http://127.0.0.1:1', { ...FULL });
    for (const [key, value] of Object.entries({ ...env, OMC_MEMORY_UTILITY: '1' })) {
      if (value !== undefined) vi.stubEnv(key, value);
    }
    vi.resetModules();
    const { omcToolsServer } = await import('../../mcp/omc-tools-server.js');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([omcToolsServer.instance.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.find(tool => tool.name === 'external_memory_forget')?._meta).toEqual({
        'anthropic/requiresUserInteraction': true,
      });
      expect(tools.find(tool => tool.name === 'memory_feedback')?._meta).toEqual({
        'anthropic/requiresUserInteraction': true,
      });
      expect(tools.find(tool => tool.name === 'external_memory_get')?._meta).toBeUndefined();
    } finally {
      await client.close();
      await omcToolsServer.instance.close();
    }
  });
});

describe('registration', () => {
  it('registers the search tool only when autoRecall is not set, and the delete pair only with delete.enabled', () => {
    const names = (env: NodeJS.ProcessEnv) => buildAllTools(env).map(tool => tool.name);
    const withRecall = writeProviderFiles(dir, 'http://127.0.0.1:1', { delete: { enabled: true, timeoutMs: 2000 } });
    expect(names(withRecall)).not.toContain('external_memory_search');
    expect(names(withRecall)).toContain('external_memory_get');
    expect(names(withRecall)).toContain('external_memory_forget');

    const noRecall = writeProviderFiles(dir, 'http://127.0.0.1:1', { autoRecall: false });
    expect(names(noRecall)).toContain('external_memory_search');
    expect(names(noRecall)).not.toContain('external_memory_get');
    expect(names(noRecall)).not.toContain('external_memory_forget');

    expect(names({})).not.toContain('external_memory_search');
  });

  it('lists the approval flag on forget only, and the read-only and destructive annotations', () => {
    const env = writeProviderFiles(dir, 'http://127.0.0.1:1', { autoRecall: false, delete: { enabled: true, timeoutMs: 2000 } });
    const entries = buildListToolsResponse(undefined, buildAllTools(env)).tools;
    const forget = entries.find(entry => entry.name === 'external_memory_forget');
    const get = entries.find(entry => entry.name === 'external_memory_get');
    expect(forget).toBeDefined();
    expect(get).toBeDefined();
    expect((forget as unknown as { _meta?: unknown })._meta).toEqual({ 'anthropic/requiresUserInteraction': true });
    expect(forget?.annotations?.destructiveHint).toBe(true);
    expect(forget?.annotations?.readOnlyHint).toBe(false);
    expect((get as unknown as { _meta?: unknown })._meta).toBeUndefined();
    expect(get?.annotations?.readOnlyHint).toBe(true);

    const bare = writeProviderFiles(dir, 'http://127.0.0.1:1', { autoRecall: false });
    const bareEntries = buildListToolsResponse(undefined, buildAllTools(bare)).tools;
    expect(bareEntries.map(entry => entry.name)).not.toContain('external_memory_forget');
    expect(bareEntries.map(entry => entry.name)).not.toContain('external_memory_get');
  });
});

describe('explicit forget', () => {
  it('stops after the precheck when the expected content differs: not_deleted, and no DELETE', async () => {
    service = await startFakeService(() => ({ status: 200, body: record('alpha') }));
    const env = writeProviderFiles(dir, service.origin, { ...FULL });
    const result = await callTool(env, 'external_memory_forget', { memoryId: MEMORY_ID, expectedContent: 'alpha ' });
    expect(JSON.parse(textOf(result)).status).toBe('not_deleted');
    expect(service.requests.map(request => request.method)).toEqual(['GET']);
  });

  it('runs exactly GET, DELETE, GET and reports deleted when the second GET finds nothing', async () => {
    let gets = 0;
    service = await startFakeService(request => {
      if (request.method !== 'GET') return { status: 200, body: '{}' };
      gets += 1;
      return gets === 1 ? { status: 200, body: record('alpha') } : { status: 404 };
    });
    const env = writeProviderFiles(dir, service.origin, { ...FULL });
    const result = await callTool(env, 'external_memory_forget', { memoryId: MEMORY_ID, expectedContent: 'alpha' });
    expect(JSON.parse(textOf(result)).status).toBe('deleted');
    expect(service.requests.map(request => request.method)).toEqual(['GET', 'DELETE', 'GET']);
  });

  it('reports not_deleted when the record is still there after DELETE', async () => {
    service = await startFakeService(request => (request.method === 'DELETE' ? { status: 200, body: '{}' } : { status: 200, body: record('alpha') }));
    const env = writeProviderFiles(dir, service.origin, { ...FULL });
    const result = await callTool(env, 'external_memory_forget', { memoryId: MEMORY_ID, expectedContent: 'alpha' });
    expect(JSON.parse(textOf(result)).status).toBe('not_deleted');
    expect(service.requests.map(request => request.method)).toEqual(['GET', 'DELETE', 'GET']);
  });

  it('reports unknown when DELETE fails, and does not repeat it', async () => {
    service = await startFakeService(request => (request.method === 'DELETE' ? { status: 500 } : { status: 200, body: record('alpha') }));
    const env = writeProviderFiles(dir, service.origin, { ...FULL });
    const result = await callTool(env, 'external_memory_forget', { memoryId: MEMORY_ID, expectedContent: 'alpha' });
    expect(JSON.parse(textOf(result)).status).toBe('unknown');
    expect(service.requests.map(request => request.method)).toEqual(['GET', 'DELETE']);
  });

  it('gives up on a precheck that never answers: not_deleted, after the timeout, and no DELETE', async () => {
    service = await startFakeService(() => 'hang');
    const env = writeProviderFiles(dir, service.origin, { ...FULL });
    const started = Date.now();
    const result = await callTool(env, 'external_memory_forget', { memoryId: MEMORY_ID, expectedContent: 'alpha' });
    const elapsed = Date.now() - started;
    expect(JSON.parse(textOf(result)).status).toBe('not_deleted');
    expect(service.requests.map(request => request.method)).toEqual(['GET']);
    expect(elapsed).toBeGreaterThanOrEqual(1900);
    expect(elapsed).toBeLessThan(5000);
  });

  it('reports unknown when the control read after a successful DELETE never answers, within the timeout', async () => {
    let gets = 0;
    service = await startFakeService(request => {
      if (request.method === 'DELETE') return { status: 200, body: '{}' };
      gets += 1;
      return gets === 1 ? { status: 200, body: record('alpha') } : 'hang';
    });
    const env = writeProviderFiles(dir, service.origin, { ...FULL });
    const started = Date.now();
    const result = await callTool(env, 'external_memory_forget', { memoryId: MEMORY_ID, expectedContent: 'alpha' });
    const elapsed = Date.now() - started;
    expect(JSON.parse(textOf(result)).status).toBe('unknown');
    expect(service.requests.map(request => request.method)).toEqual(['GET', 'DELETE', 'GET']);
    expect(elapsed).toBeGreaterThanOrEqual(1900);
    expect(elapsed).toBeLessThan(5000);
  });

  it('refuses a record of another scope before any DELETE', async () => {
    service = await startFakeService(() => ({ status: 200, body: record('alpha', 'someone-else') }));
    const env = writeProviderFiles(dir, service.origin, { ...FULL });
    const result = await callTool(env, 'external_memory_forget', { memoryId: MEMORY_ID, expectedContent: 'alpha' });
    expect(JSON.parse(textOf(result)).status).toBe('not_deleted');
    expect(service.requests.map(request => request.method)).toEqual(['GET']);
  });

  it('refuses ids that are not one safe segment, and content above 4000 code points, without any request', async () => {
    service = await startFakeService(() => ({ status: 200, body: record('alpha') }));
    const env = writeProviderFiles(dir, service.origin, { ...FULL });
    for (const memoryId of ['..', '.', 'a/b', '', 'x'.repeat(257), 'has space']) {
      const result = await callTool(env, 'external_memory_forget', { memoryId, expectedContent: 'alpha' });
      expect(result.isError).toBe(true);
    }
    const tooLong = await callTool(env, 'external_memory_forget', { memoryId: MEMORY_ID, expectedContent: 'x'.repeat(4001) });
    expect(tooLong.isError).toBe(true);
    expect(service.requests).toHaveLength(0);
  });
});

describe('explicit get', () => {
  it('returns the full target inside the untrusted envelope with < escaped', async () => {
    service = await startFakeService(() => ({ status: 200, body: record('<i>alpha</i>') }));
    const env = writeProviderFiles(dir, service.origin, { ...FULL });
    const result = await callTool(env, 'external_memory_get', { memoryId: MEMORY_ID });
    const parsed = JSON.parse(textOf(result));
    expect(parsed.status).toBe('found');
    expect(parsed.untrusted_deletion_target.memoryId).toBe(MEMORY_ID);
    expect(parsed.untrusted_deletion_target.content).toBe('<i>alpha</i>');
    expect(textOf(result)).not.toContain('<i>alpha');
  });

  it('reports unavailable for a record of another scope', async () => {
    service = await startFakeService(() => ({ status: 200, body: record('alpha', 'someone-else') }));
    const env = writeProviderFiles(dir, service.origin, { ...FULL });
    const result = await callTool(env, 'external_memory_get', { memoryId: MEMORY_ID });
    expect(JSON.parse(textOf(result)).status).toBe('unavailable');
  });

  it('refuses an id with a slash without any request', async () => {
    service = await startFakeService(() => ({ status: 200, body: record('alpha') }));
    const env = writeProviderFiles(dir, service.origin, { ...FULL });
    const result = await callTool(env, 'external_memory_get', { memoryId: 'a/b' });
    expect(result.isError).toBe(true);
    expect(service.requests).toHaveLength(0);
  });
});

describe('on-demand search', () => {
  it('returns the envelope of the search results when autoRecall is not set', async () => {
    service = await startFakeService(() => ({ status: 200, body: JSON.stringify({ results: [{ id: MEMORY_ID, memory: 'alpha', user_id: SCOPE_USER }] }) }));
    const env = writeProviderFiles(dir, service.origin, { autoRecall: false });
    const result = await callTool(env, 'external_memory_search', { query: 'deploy' });
    expect(JSON.parse(textOf(result)).untrusted_external_context.items).toEqual([{ id: MEMORY_ID, content: 'alpha' }]);
    expect(service.requests).toHaveLength(1);
  });

  it('refuses the search in an off-record session before any request, and sends it once the session is on record again', async () => {
    service = await startFakeService(() => ({ status: 200, body: JSON.stringify({ results: [{ id: MEMORY_ID, memory: 'alpha', user_id: SCOPE_USER }] }) }));
    const env = writeProviderFiles(dir, service.origin, { autoRecall: false });
    const switchEnv = { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: join(dir, 'jev') };
    const saved = {
      OMC_OFF_RECORD: process.env.OMC_OFF_RECORD,
      OMC_JEV_LOG_DIR: process.env.OMC_JEV_LOG_DIR,
      CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
    };
    try {
      Object.assign(process.env, switchEnv, { CLAUDE_CODE_SESSION_ID: 'sess-off-record' });
      expect(setOffRecord({ sessionId: 'sess-off-record', offRecord: true }, switchEnv)).toBe(true);
      const refused = await callTool(env, 'external_memory_search', { query: 'deploy' });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain('off-record');
      expect(service.requests).toHaveLength(0);

      expect(setOffRecord({ sessionId: 'sess-off-record', offRecord: false }, switchEnv)).toBe(true);
      const allowed = await callTool(env, 'external_memory_search', { query: 'deploy' });
      expect(allowed.isError).toBeUndefined();
      expect(JSON.parse(textOf(allowed)).untrusted_external_context.items).toEqual([{ id: MEMORY_ID, content: 'alpha' }]);
      expect(service.requests).toHaveLength(1);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('disableExternalLLM and the external memory tools', () => {
  const REMOTE = 'https://memory.example.test';
  const EXTERNAL_TOOLS = ['external_memory_search', 'external_memory_get', 'external_memory_forget'];
  let project: string;
  let savedEnv: Record<string, string | undefined>;

  /** The tools of the registry for `env` that belong to the external memory service. */
  const externalNames = (env: NodeJS.ProcessEnv): string[] =>
    buildAllTools(env).map(tool => tool.name).filter(name => EXTERNAL_TOOLS.includes(name));

  /** The configuration outside the project; CLAUDE_PROJECT_DIR names the project, which holds the switch file. */
  const envWith = (origin: string): NodeJS.ProcessEnv => ({ ...writeProviderFiles(dir, origin, { ...FULL }), CLAUDE_PROJECT_DIR: project });

  /** Writes the project file that turns the switch on for the project. */
  function switchOn(directory: string = project): void {
    mkdirSync(join(directory, '.claude'), { recursive: true });
    writeFileSync(join(directory, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
  }

  beforeEach(() => {
    project = realpathSync.native(mkdtempSync(join(tmpdir(), 'external-tools-project-')));
    // The user config and the process environment must not decide these cases: a fresh config home and no OMC_SECURITY.
    savedEnv = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      OMC_HOME: process.env.OMC_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      OMC_SECURITY: process.env.OMC_SECURITY,
    };
    mkdirSync(join(dir, 'home'), { recursive: true });
    process.env.HOME = join(dir, 'home');
    process.env.USERPROFILE = join(dir, 'home');
    process.env.APPDATA = join(dir, 'appdata');
    process.env.OMC_HOME = join(dir, 'omc-home');
    process.env.XDG_CONFIG_HOME = join(dir, 'xdg');
    delete process.env.OMC_SECURITY;
    clearSecurityConfigCache();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearSecurityConfigCache();
    vi.restoreAllMocks();
    rmSync(project, { recursive: true, force: true });
  });

  it('registers no external memory tool for a remote service under the project switch, and sends no request', () => {
    switchOn();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    expect(externalNames(envWith(REMOTE))).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps the tools for a literal loopback service under the switch, and they reach the service', async () => {
    switchOn();
    service = await startFakeService(() => ({ status: 200, body: JSON.stringify({ results: [{ id: MEMORY_ID, memory: 'alpha', user_id: SCOPE_USER }] }) }));
    const env = envWith(service.origin);

    expect(externalNames(env)).toEqual(EXTERNAL_TOOLS);
    const result = await callTool(env, 'external_memory_search', { query: 'deploy' });
    expect(result.isError).toBeUndefined();
    expect(service.requests).toHaveLength(1);
  });

  it('keeps the tools for a remote service without the switch, as before', () => {
    expect(externalNames(envWith(REMOTE))).toEqual(EXTERNAL_TOOLS);
  });

  it('applies the switch of the working directory too, when CLAUDE_PROJECT_DIR is not set', () => {
    switchOn();
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    const env = writeProviderFiles(dir, REMOTE, { ...FULL });

    expect(externalNames(env)).toEqual([]);
  });

  it('refuses a call made after the switch was written, with no request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(record('alpha')));
    const env = envWith(REMOTE);
    const tool = buildAllTools(env).find(candidate => candidate.name === 'external_memory_get');
    if (!tool) throw new Error('external_memory_get is not registered without the switch');

    switchOn();
    const result = await tool.handler({ memoryId: MEMORY_ID });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('disableExternalLLM');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(['external_memory_search', 'external_memory_get', 'external_memory_forget'])('refuses a call to %s made after the switch was written, with no request', async (name) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(record('alpha')));
    const env = envWith(REMOTE);
    const tool = buildAllTools(env).find(candidate => candidate.name === name);
    if (!tool) throw new Error(`${name} is not registered without the switch`);

    switchOn();
    const result = await tool.handler(name === 'external_memory_search' ? { query: 'deploy' } : { memoryId: MEMORY_ID, expectedContent: 'alpha' });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('disableExternalLLM');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a call made under the switch of the user config, with no request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(record('alpha')));
    // The user config home is named in the environment the tools are built from, on every platform (XDG on POSIX, APPDATA on Windows).
    const configHome = join(dir, 'xdg');
    const env = { ...envWith(REMOTE), XDG_CONFIG_HOME: configHome, APPDATA: configHome };
    const tool = buildAllTools(env).find(candidate => candidate.name === 'external_memory_get');
    if (!tool) throw new Error('external_memory_get is not registered without the switch');

    mkdirSync(join(configHome, 'claude-omc'), { recursive: true });
    writeFileSync(join(configHome, 'claude-omc', 'config.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
    const result = await tool.handler({ memoryId: MEMORY_ID });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('disableExternalLLM');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a call under OMC_SECURITY=strict, with no request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(record('alpha')));
    const env = envWith(REMOTE);
    const tool = buildAllTools(env).find(candidate => candidate.name === 'external_memory_get');
    if (!tool) throw new Error('external_memory_get is not registered without the switch');

    // The tool reads the switch from the environment it was built from, which is the live process environment in production.
    env.OMC_SECURITY = 'strict';
    const result = await tool.handler({ memoryId: MEMORY_ID });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('disableExternalLLM');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('applies the user config under win32, which names it by APPDATA', () => {
    const appData = join(dir, 'appdata');
    const env = { ...envWith(REMOTE), APPDATA: appData };
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(externalMemoryToolsFor(env).map(tool => tool.name)).toEqual(EXTERNAL_TOOLS);

      mkdirSync(join(appData, 'claude-omc'), { recursive: true });
      writeFileSync(join(appData, 'claude-omc', 'config.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
      expect(externalMemoryToolsFor(env)).toEqual([]);
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
  });

  it('refuses get and forget once delete is off in the file, with no request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(record('alpha')));
    const env = writeProviderFiles(dir, REMOTE, { ...FULL });
    const tools = buildAllTools(env);
    writeProviderFiles(dir, REMOTE, { autoRecall: false, delete: false });

    for (const name of ['external_memory_get', 'external_memory_forget']) {
      const tool = tools.find(candidate => candidate.name === name);
      if (!tool) throw new Error(`${name} is not registered`);
      const result = await tool.handler(name === 'external_memory_get' ? { memoryId: MEMORY_ID } : { memoryId: MEMORY_ID, expectedContent: 'alpha' });
      expect(result.isError).toBe(true);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses the search once autoRecall is set in the file, with no request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ results: [] })));
    const env = writeProviderFiles(dir, REMOTE, { autoRecall: false });
    const search = buildAllTools(env).find(candidate => candidate.name === 'external_memory_search');
    if (!search) throw new Error('external_memory_search is not registered without autoRecall');

    writeProviderFiles(dir, REMOTE, {});
    const refused = await search.handler({ query: 'deploy' });
    expect(refused.isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('applies the switch of the project root when the working directory is a subdirectory of it', () => {
    switchOn();
    mkdirSync(join(project, '.git'));
    const subdirectory = join(project, 'src', 'deep');
    mkdirSync(subdirectory, { recursive: true });
    vi.spyOn(process, 'cwd').mockReturnValue(subdirectory);
    const env = writeProviderFiles(dir, REMOTE, { ...FULL });

    expect(externalNames(env)).toEqual([]);
  });

  it('reads the switch at each call, not the one cached when the process started', async () => {
    switchOn();
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    getSecurityConfig();
    rmSync(join(project, '.claude', 'omc.jsonc'));
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(record('alpha')));
    const env = envWith(REMOTE);
    const tool = buildAllTools(env).find(candidate => candidate.name === 'external_memory_get');
    if (!tool) throw new Error('external_memory_get is not registered once the switch is removed');

    const result = await tool.handler({ memoryId: MEMORY_ID });

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(textOf(result)).status).toBe('found');
    expect(fetchSpy).toHaveBeenCalled();
  });

  describe('in a linked worktree under OMC_MEMORY=1', () => {
    let parent: string;
    let main: string;
    let checkout: string;

    const git = (cwd: string, args: string[]) => execFileSync('git', [
      '-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args,
    ], { cwd, stdio: 'ignore' });

    /** The session runs in the linked worktree; the environment names the worktree as the project directory. */
    const envInWorktree = (): NodeJS.ProcessEnv => ({ ...writeProviderFiles(dir, REMOTE, { ...FULL }), CLAUDE_PROJECT_DIR: checkout, OMC_MEMORY: '1' });

    beforeEach(() => {
      parent = realpathSync.native(mkdtempSync(join(tmpdir(), 'external-tools-wt-')));
      main = join(parent, 'main');
      checkout = join(parent, 'checkout');
      mkdirSync(main);
      git(main, ['init', '-q']);
      git(main, ['commit', '-q', '--allow-empty', '-m', 'init']);
      git(main, ['worktree', 'add', '-q', '--detach', checkout]);
      vi.stubEnv('OMC_MEMORY', '1');
      vi.spyOn(process, 'cwd').mockReturnValue(checkout);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(parent, { recursive: true, force: true });
    });

    it('registers no external memory tool while the switch is in its main worktree, and sends no request', () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      expect(externalNames(envInWorktree())).toEqual(EXTERNAL_TOOLS);
      switchOn(main);
      expect(externalNames(envInWorktree())).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('refuses a call while the switch is in its main worktree, and calls the service once the switch is lifted', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ results: [{ id: MEMORY_ID, memory: 'alpha', user_id: SCOPE_USER }] })));
      const tool = buildAllTools(envInWorktree()).find(candidate => candidate.name === 'external_memory_search');
      if (!tool) throw new Error('external_memory_search is not registered without the switch');

      switchOn(main);
      const refused = await tool.handler({ query: 'deploy' });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain('disableExternalLLM');
      expect(fetchSpy).not.toHaveBeenCalled();

      rmSync(join(main, '.claude'), { recursive: true, force: true });
      const allowed = await tool.handler({ query: 'deploy' });
      expect(allowed.isError).toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });
});

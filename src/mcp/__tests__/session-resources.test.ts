/**
 * Session transcripts as MCP resources (`omc-session://<uuid>`).
 *
 * The standalone server lists the newest sessions of the current project and
 * reads one of them as a slimmed text: user and assistant text, one line per
 * tool call, no tool results and no side threads, redacted and capped at 32000
 * characters. Both are behind OMC_SESSION_RESOURCES=1.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { lastAssistantText } from '../../features/session-history-search/slim.js';
import { encodeProjectPath } from '../../utils/encode-project-path.js';
import { registerSessionResources, sessionResourcesEnabled } from '../session-resources.js';
import { standaloneCapabilities } from '../standalone-handlers.js';

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const SESSION_OTHER = '33333333-3333-4333-8333-333333333333';
const MAX_CHARS = 32_000;

let root: string;
let project: string;
let projectDir: string;
let otherProjectDir: string;
let savedEnv: Record<string, string | undefined>;
const clients: Client[] = [];

function user(content: string | unknown[]): Record<string, unknown> {
  return { type: 'user', message: { role: 'user', content } };
}

function assistant(content: unknown[]): Record<string, unknown> {
  return { type: 'assistant', message: { role: 'assistant', content } };
}

function writeTranscript(dir: string, id: string, entries: unknown[]): string {
  const filePath = join(dir, `${id}.jsonl`);
  writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  return filePath;
}

async function connect(enabled: boolean): Promise<Client> {
  const server = new Server(
    { name: 'session-resources-test', version: '0.0.0' },
    { capabilities: standaloneCapabilities({ toolListChanged: false, resources: enabled }) },
  );
  if (enabled) registerSessionResources(server, project);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'session-resources-client', version: '0.0.0' });
  await client.connect(clientTransport);
  clients.push(client);
  return client;
}

async function readText(client: Client, id: string): Promise<string> {
  const result = await client.readResource({ uri: `omc-session://${id}` });
  const content = result.contents[0] as { text?: string };
  return content.text ?? '';
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-session-resources-'));
  project = join(root, 'work', 'proj');
  mkdirSync(project, { recursive: true });
  const claudeDir = join(root, 'claude');
  projectDir = join(claudeDir, 'projects', encodeProjectPath(project));
  otherProjectDir = join(claudeDir, 'projects', encodeProjectPath(join(root, 'work', 'other')));
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(otherProjectDir, { recursive: true });
  savedEnv = {
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    HOME: process.env.HOME,
    OMC_SESSION_RESOURCES: process.env.OMC_SESSION_RESOURCES,
  };
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.HOME = root;
  delete process.env.OMC_SESSION_RESOURCES;
});

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close();
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('session resources: switch and capabilities', () => {
  it('turns on only for OMC_SESSION_RESOURCES=1', () => {
    expect(sessionResourcesEnabled()).toBe(false);
    process.env.OMC_SESSION_RESOURCES = 'true';
    expect(sessionResourcesEnabled()).toBe(false);
    process.env.OMC_SESSION_RESOURCES = '1';
    expect(sessionResourcesEnabled()).toBe(true);
  });

  it('advertises no resources capability without the switch', async () => {
    const client = await connect(false);
    expect(client.getServerCapabilities()?.resources).toBeUndefined();
    await expect(client.listResources()).rejects.toThrow();
  });

  it('advertises the resources capability with the switch', async () => {
    const client = await connect(true);
    expect(client.getServerCapabilities()?.resources).toBeDefined();
  });
});

describe('session resources: listing', () => {
  it('lists the project sessions, named by ai-title or the first prompt', async () => {
    writeTranscript(projectDir, SESSION_A, [
      { type: 'ai-title', aiTitle: 'powitanie' },
      user('pierwsze pytanie'),
      assistant([{ type: 'text', text: 'odpowiedz' }]),
    ]);
    writeTranscript(projectDir, SESSION_B, [user('inne pytanie od użytkownika')]);
    const client = await connect(true);

    const { resources } = await client.listResources();

    expect(resources.map((resource) => resource.uri).sort()).toEqual([
      `omc-session://${SESSION_A}`,
      `omc-session://${SESSION_B}`,
    ].sort());
    expect(resources.map((resource) => resource.name)).toContain('powitanie');
    expect(resources.find((resource) => resource.uri === `omc-session://${SESSION_B}`)?.name)
      .toBe('inne pytanie od użytkownika');
  });

  it('does not list sessions of another project', async () => {
    writeTranscript(otherProjectDir, SESSION_OTHER, [user('cudzy projekt')]);
    const client = await connect(true);
    const { resources } = await client.listResources();
    expect(resources).toEqual([]);
  });
});

describe('session resources: reading', () => {
  it('returns the user and assistant text and one line per tool call, without thinking, tool results or side threads', async () => {
    writeTranscript(projectDir, SESSION_A, [
      user('pierwsze pytanie'),
      assistant([
        { type: 'thinking', thinking: 'MYSL-UKRYTA' },
        { type: 'text', text: 'druga odpowiedz' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git status' } },
      ]),
      user([{ type: 'tool_result', tool_use_id: 't1', content: 'SEKRET-WYNIK' }]),
      { ...assistant([{ type: 'text', text: 'POBOCZNY' }]), isSidechain: true },
      assistant([{ type: 'text', text: 'trzecia odpowiedz' }]),
    ]);
    const client = await connect(true);

    const text = await readText(client, SESSION_A);

    expect(text).toContain('pierwsze pytanie');
    expect(text).toContain('druga odpowiedz');
    expect(text).toContain('[tool] Bash: git status');
    expect(text).toContain('trzecia odpowiedz');
    expect(text).not.toContain('SEKRET-WYNIK');
    expect(text).not.toContain('MYSL-UKRYTA');
    expect(text).not.toContain('POBOCZNY');
  });

  it('caps a long session at 32000 characters, keeps the tail and says how many turns were omitted', async () => {
    const turns = Array.from({ length: 60 }, (_, i) => user(`T${i}-${'x'.repeat(2000)}`));
    writeTranscript(projectDir, SESSION_A, [{ type: 'ai-title', aiTitle: 'Dlugi' }, ...turns]);
    const client = await connect(true);

    const text = await readText(client, SESSION_A);

    expect(text.length).toBeLessThanOrEqual(MAX_CHARS);
    const marker = /\[(\d+) earlier turns omitted\]/.exec(text);
    expect(marker).not.toBeNull();
    const omitted = Number(marker![1]);
    const kept = [...text.matchAll(/T(\d+)-/g)].map((match) => Number(match[1]));
    expect(kept[kept.length - 1]).toBe(59);
    expect(kept[0]).toBe(omitted);
    expect(kept.length + omitted).toBe(60);
  });

  it('redacts API keys in the transcript and in the listed name', async () => {
    writeTranscript(projectDir, SESSION_A, [user('moj klucz sk-ant-api03-AAAABBBBCCCC')]);
    const client = await connect(true);

    const { resources } = await client.listResources();
    const text = await readText(client, SESSION_A);

    expect(text).toContain('sk-ant-api****');
    expect(text).not.toContain('AAAABBBBCCCC');
    expect(resources[0].name).not.toContain('AAAABBBBCCCC');
  });

  it('refuses a URI that is not a session UUID', async () => {
    const client = await connect(true);
    await expect(client.readResource({ uri: 'omc-session://../../etc/passwd' })).rejects.toThrow();
  });

  it('refuses a session UUID that exists only in another project', async () => {
    writeTranscript(otherProjectDir, SESSION_OTHER, [user('cudzy projekt')]);
    const client = await connect(true);
    await expect(client.readResource({ uri: `omc-session://${SESSION_OTHER}` })).rejects.toThrow();
  });

  it('refuses a project transcript that is a symlink out of the project directory', async () => {
    const outside = join(root, 'outside.jsonl');
    writeFileSync(outside, `${JSON.stringify(user('SEKRET-POZA'))}\n`);
    symlinkSync(outside, join(projectDir, `${SESSION_B}.jsonl`));
    const client = await connect(true);

    await expect(client.readResource({ uri: `omc-session://${SESSION_B}` })).rejects.toThrow();
  });
});

describe('lastAssistantText', () => {
  it('returns the text of the last assistant turn', () => {
    const filePath = writeTranscript(projectDir, SESSION_A, [
      user('pytanie'),
      assistant([{ type: 'text', text: 'pierwsza tura' }]),
      user('kolejne pytanie'),
      assistant([{ type: 'text', text: 'druga tura' }]),
    ]);
    return expect(lastAssistantText(filePath)).resolves.toBe('druga tura');
  });
});

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const PROJECT_ROOT = join(import.meta.dirname, '../../..');
const ENTRY = join(PROJECT_ROOT, 'src/mcp/channel-server-main.ts');
// The entry point runs from the sources through the tsx loader, as email-source.test.ts does.
const TSX_LOADER = pathToFileURL(join(PROJECT_ROOT, 'node_modules/tsx/dist/loader.mjs')).href;

interface EntryRun {
  code: number | null;
  stderr: string;
}

/**
 * Runs the server entry as a child process: importing it would start the server in this process, since its top level
 * registers the sources and then serves stdio. Stdin is closed at once, which shuts the server down with exit code 0.
 * OMC_EMAIL is removed from the inherited environment, so the email switch is on only when `extraEnv` sets it.
 */
function runEntry(sources: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<EntryRun> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OMC_CHANNEL: '1',
    OMC_CHANNEL_SOURCES: sources,
    OMC_CHANNEL_ALLOWED_SENDERS: '',
  };
  delete env.OMC_EMAIL;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', ENTRY], {
      cwd: PROJECT_ROOT,
      env: { ...env, ...extraEnv },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    const kill = setTimeout(() => child.kill(), 45_000);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      clearTimeout(kill);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(kill);
      resolve({ code, stderr });
    });
    child.stdin.end();
  });
}

describe('channel server entry', () => {
  it('registers the inbox source at startup, so OMC_CHANNEL_SOURCES=inbox does not report it as unknown', async () => {
    const run = await runEntry('inbox');
    expect(run.stderr).not.toContain('unknown channel source');
    expect(run.code).toBe(0);
  }, 60_000);

  it('knows the email source only with OMC_EMAIL=1', async () => {
    const enabled = await runEntry('email', { OMC_EMAIL: '1' });
    expect(enabled.stderr).not.toContain('unknown channel source');
    expect(enabled.code).toBe(0);
    const disabled = await runEntry('email');
    expect(disabled.stderr).toContain('unknown channel source: email');
    expect(disabled.code).toBe(0);
  }, 120_000);
});

let root: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  // Under the home directory, like the other OMC tests: the entry point resolves its state from the working directory.
  root = mkdtempSync(join(homedir(), 'omc-channel-entry-'));
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the channel server entry point');
    await sleep(20);
  }
}

/** The entry point with homeassistant and msgraph in OMC_CHANNEL_SOURCES. The Graph and Home Assistant settings are removed, so the sources fail to start without reaching a network. */
function startEntry(): () => string {
  const env: NodeJS.ProcessEnv = { ...process.env, OMC_CHANNEL: '1', OMC_CHANNEL_SOURCES: 'homeassistant,msgraph' };
  for (const key of Object.keys(env)) {
    if (/^(HASS_|MSGRAPH_|OMC_MSGRAPH_)/.test(key)) delete env[key];
  }
  const stderr: string[] = [];
  const child = spawn(process.execPath, ['--import', TSX_LOADER, ENTRY], {
    cwd: root,
    env,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  children.push(child);
  child.stdin?.on('error', () => {});
  // The client's opening messages. stdin stays open, as a real client's does: the server starts its sources on notifications/initialized.
  for (const message of [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ]) {
    child.stdin?.write(`${JSON.stringify(message)}\n`);
  }
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
  return () => stderr.join('');
}

describe('channel server entry point', () => {
  it('registers the homeassistant and msgraph sources that OMC_CHANNEL_SOURCES names', async () => {
    const stderr = startEntry();
    // A source starts once the client sends notifications/initialized, which startEntry sends after initialize. A registered source that cannot start logs why, so both
    // "source ... failed" lines show that both are registered. An unregistered name logs "unknown channel source" first.
    await waitFor(
      () =>
        stderr().includes('unknown channel source') ||
        (stderr().includes('source homeassistant failed') && stderr().includes('source msgraph failed')),
    );
    expect(stderr()).not.toContain('unknown channel source');
  }, 120_000);
});

let root: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  // Under the home directory, like the other OMC tests: the entry point resolves its state from the working directory.
  root = mkdtempSync(join(homedir(), 'omc-channel-entry-'));
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the channel server entry point');
    await sleep(20);
  }
}

/** The entry point with homeassistant and msgraph in OMC_CHANNEL_SOURCES. The Graph and Home Assistant settings are removed, so the sources fail to start without reaching a network. */
function startEntry(): () => string {
  const env: NodeJS.ProcessEnv = { ...process.env, OMC_CHANNEL: '1', OMC_CHANNEL_SOURCES: 'homeassistant,msgraph' };
  for (const key of Object.keys(env)) {
    if (/^(HASS_|MSGRAPH_|OMC_MSGRAPH_)/.test(key)) delete env[key];
  }
  const stderr: string[] = [];
  const child = spawn(process.execPath, ['--import', TSX_LOADER, ENTRY], {
    cwd: root,
    env,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  children.push(child);
  child.stdin?.on('error', () => {});
  // The client's opening messages. stdin stays open, as a real client's does: the server starts its sources on notifications/initialized.
  for (const message of [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
  ]) {
    child.stdin?.write(`${JSON.stringify(message)}\n`);
  }
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
  return () => stderr.join('');
}

describe('channel server entry point', () => {
  it('registers the homeassistant and msgraph sources that OMC_CHANNEL_SOURCES names', async () => {
    const stderr = startEntry();
    // A source starts once the client sends notifications/initialized, which startEntry sends after initialize. A registered source that cannot start logs why, so both
    // "source ... failed" lines show that both are registered. An unregistered name logs "unknown channel source" first.
    await waitFor(
      () =>
        stderr().includes('unknown channel source') ||
        (stderr().includes('source homeassistant failed') && stderr().includes('source msgraph failed')),
    );
    expect(stderr()).not.toContain('unknown channel source');
  }, 120_000);
});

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
  const env: NodeJS.ProcessEnv = { ...process.env, OMC_CHANNEL_SOURCES: 'homeassistant,msgraph' };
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
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
  return () => stderr.join('');
}

describe('channel server entry point', () => {
  it('registers the homeassistant and msgraph sources that OMC_CHANNEL_SOURCES names', async () => {
    const stderr = startEntry();
    // A source is started once the server is connected. A registered source that cannot start logs why, so both
    // "source ... failed" lines show that both are registered. An unregistered name logs "unknown channel source" first.
    await waitFor(
      () =>
        stderr().includes('unknown channel source') ||
        (stderr().includes('source homeassistant failed') && stderr().includes('source msgraph failed')),
    );
    expect(stderr()).not.toContain('unknown channel source');
  }, 120_000);
});

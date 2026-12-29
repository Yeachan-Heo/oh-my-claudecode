import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { browserAdapter } from '../adapters/browser.js';

// The launcher this install registers: the same path the adapter compares the registered script with.
const LAUNCHER = fileURLToPath(new URL('../../../../scripts/browser-mcp.mjs', import.meta.url));
// The launcher refuses Node.js below 22, so the apply that succeeds runs only there.
const NODE_22_OR_NEWER = Number.parseInt(process.versions.node, 10) >= 22;

let root: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-adapter-browser-'));
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = root;
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(root, { recursive: true, force: true });
});

function writeConfig(text: string): void {
  writeFileSync(join(root, '.claude.json'), text);
}

function writeEntry(args: string[], extra: Record<string, unknown> = {}): void {
  writeConfig(JSON.stringify({ mcpServers: { 'omc-browser': { type: 'stdio', command: 'node', args, env: {}, ...extra } } }));
}

describe('browser adapter read', () => {
  it('is off when the config has no omc-browser entry', () => {
    writeConfig(JSON.stringify({ mcpServers: {} }));
    expect(browserAdapter.read()).toEqual({ state: 'off' });
  });

  it('is off when there is no config file', () => {
    expect(existsSync(join(root, '.claude.json'))).toBe(false);
    expect(browserAdapter.read()).toEqual({ state: 'off' });
  });

  it('is on for the entry this install registers, with or without a profile', () => {
    writeEntry([LAUNCHER, 'run']);
    expect(browserAdapter.read()).toEqual({ state: 'on' });
    writeEntry([LAUNCHER, 'run', '--profile', 'work']);
    expect(browserAdapter.read()).toEqual({ state: 'on' });
  });

  it('is custom for an entry with an old script path, and the note does not name the path', () => {
    const oldScript = '/old-plugin/scripts/browser-mcp.mjs';
    writeEntry([oldScript, 'run']);
    const reading = browserAdapter.read();
    expect(reading.state).toBe('custom');
    expect(reading.note).toContain('enable');
    expect(reading.note).not.toContain(oldScript);
  });

  it('is custom for an entry with environment variables, and never prints a value', () => {
    writeEntry([LAUNCHER, 'run'], { env: { OMC_TEST_TOKEN: 'secret-value-not-printed' } });
    const reading = browserAdapter.read();
    expect(reading.state).toBe('custom');
    expect(JSON.stringify(reading)).not.toContain('secret-value-not-printed');
  });

  it('is custom for a remote transport, and never prints its address', () => {
    writeConfig(JSON.stringify({ mcpServers: { 'omc-browser': { type: 'http', url: 'https://example.invalid/mcp' } } }));
    const reading = browserAdapter.read();
    expect(reading.state).toBe('custom');
    expect(JSON.stringify(reading)).not.toContain('example.invalid');
  });

  it('is custom when the config file is not JSON, and the note does not quote it', () => {
    writeConfig('{"mcpServers": {"omc-browser": {"env": {"OMC_TEST_TOKEN": "secret-value-not-printed"');
    const reading = browserAdapter.read();
    expect(reading.state).toBe('custom');
    expect(reading.note).toContain('cannot be read');
    expect(JSON.stringify(reading)).not.toContain('secret-value-not-printed');
  });
});

describe('browser adapter apply', () => {
  it('reports a failure in one short message when the launcher cannot run claude', async () => {
    const noClaude = join(root, 'no-claude');
    mkdirSync(noClaude);
    const result = await browserAdapter.apply('on', { env: { PATH: noClaude, CLAUDE_CONFIG_DIR: root, HOME: root } });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('failed');
    expect(result.message).not.toContain(LAUNCHER);
    expect(result.message).not.toContain(root);
  });

  describe.runIf(NODE_22_OR_NEWER && process.platform !== 'win32')('with a fake claude on PATH', () => {
    function writeFakeClaude(): string {
      const bin = join(root, 'bin');
      mkdirSync(bin);
      // Stores the user-scope entry in CLAUDE_CONFIG_DIR/.claude.json, as the real CLI does; `mcp remove` of a missing name fails.
      const file = join(bin, 'claude');
      writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const file = path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const servers = config.mcpServers ?? {};
if (args[0] === 'mcp' && args[1] === 'add') {
  const dash = args.indexOf('--');
  servers['omc-browser'] = { type: 'stdio', command: args[dash + 1], args: args.slice(dash + 2), env: {} };
} else if (args[0] === 'mcp' && args[1] === 'remove') {
  if (!servers['omc-browser']) process.exit(1);
  delete servers['omc-browser'];
}
fs.writeFileSync(file, JSON.stringify({ ...config, mcpServers: servers }));
`);
      chmodSync(file, 0o755);
      return bin;
    }

    it('apply on writes the entry and apply off removes it, with a short message each time', async () => {
      const env = { PATH: writeFakeClaude(), CLAUDE_CONFIG_DIR: root, HOME: root };
      const on = await browserAdapter.apply('on', { env });
      expect(on.ok).toBe(true);
      expect(on.message).not.toContain(LAUNCHER);
      expect(browserAdapter.read()).toEqual({ state: 'on' });

      const off = await browserAdapter.apply('off', { env });
      expect(off.ok).toBe(true);
      expect(browserAdapter.read()).toEqual({ state: 'off' });
    });

    it('apply on with an item registers that profile', async () => {
      const env = { PATH: writeFakeClaude(), CLAUDE_CONFIG_DIR: root, HOME: root };
      expect((await browserAdapter.apply('on', { item: 'work', env })).ok).toBe(true);
      const config = JSON.parse(readFileSync(join(root, '.claude.json'), 'utf8'));
      expect(config.mcpServers['omc-browser'].args).toEqual([LAUNCHER, 'run', '--profile', 'work']);
    });
  });
});

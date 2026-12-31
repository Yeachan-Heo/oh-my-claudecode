import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { isEntryPoint } from '../session-coordinator.js';

const stdioTransports = vi.hoisted(() => ({ count: 0 }));

// Counts stdio transports instead of reading the real stdin: a started server constructs one.
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
  StdioServerTransport: class {
    constructor() {
      stdioTransports.count += 1;
    }
    start() {
      return Promise.resolve();
    }
    close() {
      return Promise.resolve();
    }
    send() {
      return Promise.resolve();
    }
  },
}));

describe('session coordinator entry point', () => {
  let root: string;
  let bundle: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'session-coordinator-entry-'));
    bundle = join(root, 'session-coordinator-mcp.cjs');
    writeFileSync(bundle, '');
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('is the entry point when argv[1] is the module file itself', () => {
    expect(isEntryPoint(bundle, pathToFileURL(bundle).href)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('is the entry point when argv[1] is a symlink to the module file', () => {
    // A stale plugin version directory is relinked to the current one: the started path is the link, the loaded file is its target.
    const link = join(root, 'stale-version-link.cjs');
    symlinkSync(bundle, link, 'file');
    expect(isEntryPoint(link, pathToFileURL(bundle).href)).toBe(true);
  });

  it('is not the entry point for another file, or when argv[1] is absent', () => {
    const other = join(root, 'other.cjs');
    writeFileSync(other, '');
    expect(isEntryPoint(other, pathToFileURL(bundle).href)).toBe(false);
    expect(isEntryPoint(undefined, pathToFileURL(bundle).href)).toBe(false);
  });
});

describe('session coordinator startup under argv[1]', () => {
  const argv1 = process.argv[1];
  const nodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.argv[1] = argv1;
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    vi.restoreAllMocks();
  });

  it('importing the module with argv[1] at its own path starts no server', async () => {
    const modulePath = fileURLToPath(new URL('../session-coordinator.ts', import.meta.url));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stdioTransports.count = 0;
    process.argv[1] = modulePath;
    // The server guard is NODE_ENV-based; without this the test would pass for the wrong reason.
    delete process.env.NODE_ENV;

    vi.resetModules();
    await import('../session-coordinator.js');
    await new Promise((resolve) => setImmediate(resolve));

    expect(stdioTransports.count).toBe(0);
    expect(log).not.toHaveBeenCalledWith('OMC session coordinator running on stdio');
  });

  it('the bundle entry file starts the server once when argv[1] is its own path', async () => {
    const entryPath = fileURLToPath(new URL('../session-coordinator-entry.ts', import.meta.url));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    stdioTransports.count = 0;
    process.argv[1] = entryPath;
    delete process.env.NODE_ENV;

    vi.resetModules();
    await import('../session-coordinator-entry.js');
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('OMC session coordinator running on stdio'));

    expect(stdioTransports.count).toBe(1);
  });
});

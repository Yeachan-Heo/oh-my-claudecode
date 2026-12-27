import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isEntryPoint } from '../session-coordinator.js';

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

/**
 * Tests for omc-doctor contained-fs check (issue #5325)
 *
 * Verifies that omc-doctor detects whether the contained-fs native module is present,
 * reports the expected path, and provides the build command when missing.
 */

import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const SCRIPT = join(import.meta.dirname, '../../scripts/omc-doctor.mjs');
const REPO_ROOT = join(import.meta.dirname, '../..');
const NATIVE_DIR = join(REPO_ROOT, 'native');

describe('omc-doctor contained-fs check', () => {
  it('reports correct path based on platform and architecture from repo root', () => {
    const result = spawnSync(process.execPath, [SCRIPT, 'contained-fs'], {
      cwd: REPO_ROOT,
      encoding: 'utf-8'
    });

    expect(result.status).toBe(0);
    const output = result.stdout;
    expect(output).toContain('contained-fs:');
    // Should report the platform and arch in the path
    expect(output).toMatch(new RegExp(`contained-fs-${process.platform}-${process.arch}\.node`));
  });

  it('reports missing when the native module does not exist', () => {
    // The module typically isn't built in dev checkouts
    const result = spawnSync(process.execPath, [SCRIPT, 'contained-fs'], {
      cwd: REPO_ROOT,
      encoding: 'utf-8'
    });

    expect(result.status).toBe(0);
    // If the module doesn't exist (expected in dev), the output should indicate that
    if (!result.stdout.includes('contained-fs: present')) {
      expect(result.stdout).toContain('contained-fs: missing');
      expect(result.stdout).toContain('build it');
      expect(result.stdout).toContain('scripts/build-contained-fs.mjs');
    }
  });

  it('outputs consistent format with status (present or missing)', () => {
    const result = spawnSync(process.execPath, [SCRIPT, 'contained-fs'], {
      cwd: REPO_ROOT,
      encoding: 'utf-8'
    });

    expect(result.status).toBe(0);
    const output = result.stdout.trim();
    // Should be one of two formats
    expect(
      output.includes('contained-fs: present') || output.includes('contained-fs: missing')
    ).toBe(true);
  });
});

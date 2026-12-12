/**
 * Lint: Verify that bun.lock root workspace dependencies match package.json exactly.
 *
 * Issue #5325: bun.lock was stale against package.json, causing plugin installation to fail.
 * The plugin installer refuses to install when bun.lock and package.json declare different
 * versions, so the postinstall script never runs and the native module is not built.
 *
 * This test asserts that the root workspace in bun.lock lists the same dependency and
 * devDependency version ranges as package.json, so they stay in sync.
 *
 * The test fails with clear mutation proof: if a dependency version is changed in package.json
 * but not updated in bun.lock (or vice versa), this test will catch it.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dirname, '../..');
const BUN_LOCK = join(REPO_ROOT, 'bun.lock');
const PACKAGE_JSON = join(REPO_ROOT, 'package.json');

// Parse JSONC (JSON with trailing commas) by removing trailing commas before parse
function parseJsonc(content: string): unknown {
  // Remove trailing commas before closing brackets/braces
  const cleanJson = content.replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(cleanJson);
}

describe('bun.lock root workspace dependencies sync', () => {
  it('should have dependencies matching package.json', () => {
    const bunLockContent = readFileSync(BUN_LOCK, 'utf-8');
    const packageJsonContent = readFileSync(PACKAGE_JSON, 'utf-8');

    const bunLock = parseJsonc(bunLockContent) as {
      workspaces?: {
        ''?: {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
      };
    };
    const packageJson = JSON.parse(packageJsonContent) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    // Get the root workspace from bun.lock
    const bunLockDeps = bunLock.workspaces?.['']?.dependencies ?? {};
    const bunLockDevDeps = bunLock.workspaces?.['']?.devDependencies ?? {};

    const pkgDeps = packageJson.dependencies ?? {};
    const pkgDevDeps = packageJson.devDependencies ?? {};

    // Check dependencies match
    expect(Object.keys(bunLockDeps).sort()).toEqual(Object.keys(pkgDeps).sort());
    for (const [key, value] of Object.entries(pkgDeps)) {
      expect(bunLockDeps[key]).toBe(
        value,
        `Dependency ${key}: bun.lock has ${bunLockDeps[key]}, package.json has ${value}`
      );
    }

    // Check devDependencies match
    expect(Object.keys(bunLockDevDeps).sort()).toEqual(Object.keys(pkgDevDeps).sort());
    for (const [key, value] of Object.entries(pkgDevDeps)) {
      expect(bunLockDevDeps[key]).toBe(
        value,
        `DevDependency ${key}: bun.lock has ${bunLockDevDeps[key]}, package.json has ${value}`
      );
    }
  });
});

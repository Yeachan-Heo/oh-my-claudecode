/**
 * CLI boot regression tests
 *
 * Ensures the CLI can load and parse without crashing.
 * Regression guard for duplicate command registration (e.g. 'team' registered twice).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = join(__dirname, '../../../bridge/cli.cjs');
const CLI_SOURCE = join(__dirname, '../index.ts');

// ---------------------------------------------------------------------------
// Static: no duplicate sibling command names in src/cli/index.ts
// ---------------------------------------------------------------------------
describe('CLI command registration — no duplicates', () => {
  it('has no duplicate sibling .command() registrations in src/cli/index.ts', () => {
    const source = readFileSync(CLI_SOURCE, 'utf-8');
    // Track the receiver so different parents may both have a `list` command.
    const commandPattern = /\b(program|[A-Za-z_$][\w$]*Cmd)\s*\.command\(\s*['"]([^'"[\s]+)/g;
    const names: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = commandPattern.exec(source)) !== null) {
      names.push(`${match[1]}.${match[2]}`);
    }

    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const name of names) {
      if (seen.has(name)) {
        duplicates.push(name);
      }
      seen.add(name);
    }

    expect(duplicates, `Duplicate sibling command registrations found: ${duplicates.join(', ')}`).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Runtime: CLI boots without crashing
// ---------------------------------------------------------------------------
describe('CLI runtime boot', () => {
  it('omc --help exits cleanly (no duplicate command error)', () => {
    const result = execFileSync('node', [CLI_ENTRY, '--help'], {
      timeout: 10_000,
      encoding: 'utf-8',
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });

    expect(result).toContain('Usage:');
    expect(result).toContain('omc');
  });

  it('omc --version exits cleanly', () => {
    const result = execFileSync('node', [CLI_ENTRY, '--version'], {
      timeout: 10_000,
      encoding: 'utf-8',
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });

    // Should output a semver-like version string
    expect(result.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('CLI command visibility from source', () => {
  let dir: string;
  let entry: string;

  beforeAll(async () => {
    // PR CI does not rebuild bridge/cli.cjs. Match src/cli's depth for asset lookup.
    dir = mkdtempSync(join(__dirname, '../../.test-cli-'));
    entry = join(dir, 'cli.mjs');
    await build({
      entryPoints: [CLI_SOURCE],
      outfile: entry,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
    });
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('omc --help omits hidden internal and unreferenced commands', () => {
    const result = execFileSync('node', [entry, '--help'], {
      timeout: 10_000,
      encoding: 'utf-8',
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });

    expect(result).toMatch(/^ {2}setup\s/m);
    for (const name of ['info', 'test-prompt', 'update-reconcile', 'interop', 'alias-retirement']) {
      expect(result).not.toMatch(new RegExp(`^  ${name}(\\s|$)`, 'm'));
    }
  });

  it('omc info still runs when hidden from help', () => {
    const result = execFileSync('node', [entry, 'info'], {
      timeout: 30_000,
      encoding: 'utf-8',
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });

    expect(result).toContain('System Information');
  });
});

describe('CLI launch flags', () => {
  it('omc --madmax does not throw duplicate command error', () => {
    // --madmax maps to --dangerously-skip-permissions for claude launch.
    // In test env, claude binary isn't available so it may fail for other reasons,
    // but it must NOT fail with "cannot add command 'X' as already have command 'X'".
    try {
      execFileSync('node', [CLI_ENTRY, '--madmax'], {
        timeout: 10_000,
        encoding: 'utf-8',
        env: { ...process.env, NODE_NO_WARNINGS: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err: unknown) {
      const error = err as { stderr?: string; stdout?: string; message?: string };
      const output = `${error.stderr ?? ''} ${error.stdout ?? ''} ${error.message ?? ''}`;
      // Must not contain the duplicate command registration error
      expect(output).not.toContain('cannot add command');
      expect(output).not.toContain('as already have command');
    }
  });
});

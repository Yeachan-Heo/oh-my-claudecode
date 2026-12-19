/**
 * CLI boot regression tests
 *
 * Ensures the CLI can load and parse without crashing.
 * Regression guard for duplicate command registration (e.g. 'team' registered twice).
 */

import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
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

describe('CLI command visibility', () => {
  it('omc --help omits hidden internal and unreferenced commands', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const help = buildProgram().helpInformation();
    vi.unstubAllEnvs();

    expect(help).toMatch(/^ {2}setup\s/m);
    expect(help).toMatch(/^ {2}interop\s/m);
    for (const name of ['info', 'test-prompt', 'update-reconcile', 'alias-retirement']) {
      expect(help).not.toMatch(new RegExp(`^  ${name}(\\s|$)`, 'm'));
    }
  });

  it('registers the escalate and moa commands on the top-level program, so their subcommands and --json reach them', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const program = buildProgram();
    vi.unstubAllEnvs();

    const top = program.commands.map((command) => command.name());
    expect(top).toContain('escalate');
    expect(top).toContain('moa');
    const escalate = program.commands.find((command) => command.name() === 'escalate');
    expect(escalate?.commands.map((command) => command.name())).toEqual(expect.arrayContaining(['ack', 'list', 'stale', 'close']));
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

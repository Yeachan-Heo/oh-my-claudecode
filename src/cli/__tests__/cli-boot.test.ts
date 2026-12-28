/**
 * CLI boot regression tests
 *
 * Ensures the CLI can load and parse without crashing.
 * Regression guard for duplicate command registration (e.g. 'team' registered twice).
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = join(__dirname, '../../../bridge/cli.cjs');
const CLI_SOURCE = join(__dirname, '../index.ts');
// The CLI reads its settings from CLAUDE_CONFIG_DIR. The spawned runs use this empty directory, not the developer's.
const CONFIG_DIR = mkdtempSync(join(tmpdir(), 'omc-cli-boot-config-'));
afterAll(() => rmSync(CONFIG_DIR, { recursive: true, force: true }));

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
      env: { ...process.env, NODE_NO_WARNINGS: '1', CLAUDE_CONFIG_DIR: CONFIG_DIR },
    });

    expect(result).toContain('Usage:');
    expect(result).toContain('omc');
  });

  it('omc --version exits cleanly', () => {
    const result = execFileSync('node', [CLI_ENTRY, '--version'], {
      timeout: 10_000,
      encoding: 'utf-8',
      env: { ...process.env, NODE_NO_WARNINGS: '1', CLAUDE_CONFIG_DIR: CONFIG_DIR },
    });

    // Should output a semver-like version string
    expect(result.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('omc --version does not run the PR precheck', () => {
    // This test needs a fresh bridge/cli.cjs, built from the current source (the CI build step does this before the tests).
    // The precheck library is bundled into this file; importing it must not start its command-line run.
    const run = spawnSync('node', [CLI_ENTRY, '--version'], {
      timeout: 10_000,
      encoding: 'utf-8',
      env: { ...process.env, NODE_NO_WARNINGS: '1', CLAUDE_CONFIG_DIR: CONFIG_DIR },
    });

    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain('Decision:');
    expect(run.stderr).not.toContain('Unexpected argument');
  });
});

describe('scheduled-cron, plans, team-report, mobile and tracker command switches', () => {
  const SWITCHES = ['OMC_CRON', 'OMC_PLANS', 'OMC_TEAM_REPORT', 'OMC_MOBILE', 'OMC_TRACKER'] as const;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of SWITCHES) saved.set(name, process.env[name]);
  });

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    vi.unstubAllEnvs();
  });

  /** Builds a fresh program with only the given switches set, and returns its top-level command names. */
  async function commandNames(env: Partial<Record<(typeof SWITCHES)[number], string>>): Promise<string[]> {
    for (const name of SWITCHES) delete process.env[name];
    Object.assign(process.env, env);
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    return buildProgram().commands.map((command) => command.name());
  }

  it('registers neither cron nor plans when no switch is set', async () => {
    const names = await commandNames({});
    expect(names).not.toContain('cron');
    expect(names).not.toContain('plans');
    expect(names).not.toContain('tracker');
  });

  it('registers cron only when OMC_CRON is exactly 1', async () => {
    expect(await commandNames({ OMC_CRON: '1' })).toEqual(expect.arrayContaining(['cron']));
    expect(await commandNames({ OMC_CRON: '1' })).not.toContain('plans');
    expect(await commandNames({ OMC_CRON: '0' })).not.toContain('cron');
  });

  it('registers team-report only when OMC_TEAM_REPORT is exactly 1', async () => {
    expect(await commandNames({})).not.toContain('team-report');
    expect(await commandNames({ OMC_TEAM_REPORT: '0' })).not.toContain('team-report');
    expect(await commandNames({ OMC_TEAM_REPORT: '1' })).toContain('team-report');
  });

  it('registers mobile only when OMC_MOBILE is exactly 1', async () => {
    expect(await commandNames({})).not.toContain('mobile');
    expect(await commandNames({ OMC_MOBILE: '0' })).not.toContain('mobile');
    expect(await commandNames({ OMC_MOBILE: '1' })).toContain('mobile');
  });

  it('registers plans only when OMC_PLANS is exactly 1', async () => {
    expect(await commandNames({ OMC_PLANS: '1' })).toEqual(expect.arrayContaining(['plans']));
    expect(await commandNames({ OMC_PLANS: '1' })).not.toContain('cron');
    expect(await commandNames({ OMC_PLANS: '0' })).not.toContain('plans');
  });

  it('registers tracker only when OMC_TRACKER is exactly 1', async () => {
    expect(await commandNames({ OMC_TRACKER: '1' })).toContain('tracker');
    expect(await commandNames({ OMC_TRACKER: '0' })).not.toContain('tracker');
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

  it('registers the locks command on the top-level program, with its list and release subcommands', async () => {
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const program = buildProgram();
    vi.unstubAllEnvs();

    const locks = program.commands.find((command) => command.name() === 'locks');
    expect(locks?.commands.map((command) => command.name())).toEqual(expect.arrayContaining(['list', 'release']));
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
        env: { ...process.env, NODE_NO_WARNINGS: '1', CLAUDE_CONFIG_DIR: CONFIG_DIR },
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

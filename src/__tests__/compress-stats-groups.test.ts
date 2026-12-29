/**
 * `omc compress stats` with the day, week and month groups, the CSV output and `--discover`, which lists the Bash calls of
 * the session transcripts that no rule or filter cuts. The transcripts are written under the home directory, and every test
 * reads them from its own config directory (CLAUDE_CONFIG_DIR).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

import { getOmcRoot } from '../lib/worktree-paths.js';
import { compressDiscoverCommand, compressStatsCommand } from '../cli/commands/compress.js';
import { savingsLogPath } from '../../scripts/lib/compress-savings-log.mjs';
import { claudeProjectDir, listBashCalls } from '../../scripts/lib/bash-history.mjs';
import { encodeProjectPath } from '../../scripts/lib/encode-project-path.mjs';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const RTK_RULES = fileURLToPath(new URL('../../scripts/lib/command-filters/rtk-rules.mjs', import.meta.url));
const RULES_SOURCE = fileURLToPath(new URL('../../scripts/lib/command-filters/rules/', import.meta.url));
let project = '';
let root = '';
let savedState: string | undefined;
let savedConfig: string | undefined;

beforeAll(() => {
  root = mkdtempSync(join(homedir(), 'omc-stats-'));
  project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  savedState = process.env.OMC_STATE_DIR;
  savedConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.OMC_STATE_DIR = join(root, 'state');
});

afterAll(() => {
  if (savedState === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedState;
  if (savedConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfig;
  rmSync(root, { recursive: true, force: true });
});

const row = (ts: string, before: number, after: number, rule: string | null = null) => ({
  ts, session: 's1', agent: null, tool: 'Bash', kind: 'text', rule, before, after, shadow: false,
});

const writeRows = (rows: unknown[]) => {
  const file = savingsLogPath(getOmcRoot(project));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, rows.map((item) => JSON.stringify(item)).join('\n') + '\n');
};

const printed = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((args) => args.join(' ')).join('\n');

// The day, week and month groups are local (compress.ts), so the rows are made in local time: the same local day in any zone.
const local = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();

// Two days of savings: 2026-12-16 has two calls, 2026-12-17 has one.
const TWO_DAYS = [
  row(local(16, 9), 1000, 400),
  row(local(16, 15), 2000, 1000, 'uv-sync'),
  row(local(17, 9), 500, 500),
];

describe('omc compress stats --by day|week|month --csv', () => {
  it('groups by day and prints the CSV header and one row per day', () => {
    writeRows(TWO_DAYS);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(compressStatsCommand({ by: 'day', csv: true, since: '7d' }, project, NOW)).toBe(0);
      expect(printed(log).split('\n')).toEqual([
        'day,before,after,saved,pct',
        '2026-12-16,3000,1400,1600,53.3',
        '2026-12-17,500,500,0,0',
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('groups by month and by week (the Monday that starts the week)', () => {
    writeRows(TWO_DAYS);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      compressStatsCommand({ by: 'month', csv: true, since: '30d' }, project, NOW);
      expect(printed(log).split('\n')[1]).toBe('2026-12,3500,1900,1600,45.7');
      log.mockClear();
      compressStatsCommand({ by: 'week', csv: true, since: '30d' }, project, NOW);
      expect(printed(log).split('\n')[0]).toBe('week,before,after,saved,pct');
      expect(printed(log).split('\n')[1]).toBe('2026-12-14,3500,1900,1600,45.7');
    } finally {
      log.mockRestore();
    }
  });

  it('refuses an unknown group field with exit code 1', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(compressStatsCommand({ by: 'hour', since: '7d' }, project, NOW)).toBe(1);
    } finally {
      error.mockRestore();
    }
  });
});

describe('omc compress stats --discover', () => {
  const transcriptLine = (record: unknown) => JSON.stringify(record);
  const bashCall = (id: string, command: string, timestamp: string) => transcriptLine({
    type: 'assistant', timestamp, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  });
  const bashResult = (id: string, bytes: number, timestamp: string) => transcriptLine({
    type: 'user', timestamp, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(bytes) }] },
  });

  // Each test gets its own home directory and its own config directory, so no test reads the transcripts of another.
  let homes = 0;
  const freshHome = () => {
    homes += 1;
    const home = join(root, `home-${homes}`);
    mkdirSync(home, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude-config');
    return home;
  };
  // The transcripts of the project directory under CLAUDE_CONFIG_DIR, as Claude Code names it.
  const writeTranscript = (name: string, lines: string[]) => {
    const dir = claudeProjectDir(project);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), lines.join('\n') + '\n');
  };
  // The savings window is relative to the real clock, so the savings rows of the fallback are recent.
  const recent = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

  it('lists the paired Bash calls without a rule or filter, largest first', async () => {
    const home = freshHome();
    writeTranscript('session-a.jsonl', [
      bashCall('t1', 'uv sync', '2026-12-17T10:00:00Z'),
      bashResult('t1', 4000, '2026-12-17T10:00:01Z'),
      bashCall('t2', 'zz-unfiltered-tool run', '2026-12-17T10:01:00Z'),
      bashResult('t2', 9000, '2026-12-17T10:01:01Z'),
      bashCall('t3', 'zz-other-tool task', '2026-12-17T10:01:30Z'),
      bashResult('t3', 2000, '2026-12-17T10:01:31Z'),
      bashCall('t4', 'echo hi', '2026-12-17T10:02:00Z'),
      bashResult('t4', 5, '2026-12-17T10:02:01Z'),
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand({ json: true }, { cwd: project, home })).toBe(0);
      expect(JSON.parse(printed(log))).toEqual([
        { command: 'zz-unfiltered-tool run', calls: 1, bytes: 9000 },
        { command: 'zz-other-tool task', calls: 1, bytes: 2000 },
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('reads the transcripts under CLAUDE_CONFIG_DIR, not under the .claude directory of the home', async () => {
    const home = freshHome();
    const decoy = join(home, '.claude', 'projects', encodeProjectPath(project));
    mkdirSync(decoy, { recursive: true });
    writeFileSync(join(decoy, 'decoy.jsonl'), [
      bashCall('d1', 'zz-decoy-tool run', '2026-12-17T10:00:00Z'),
      bashResult('d1', 5000, '2026-12-17T10:00:01Z'),
    ].join('\n') + '\n');
    writeTranscript('session-cfg.jsonl', [
      bashCall('c1', 'zz-config-tool run', '2026-12-17T10:10:00Z'),
      bashResult('c1', 4000, '2026-12-17T10:10:01Z'),
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand({ json: true }, { cwd: project, home })).toBe(0);
      expect(JSON.parse(printed(log))).toEqual([{ command: 'zz-config-tool run', calls: 1, bytes: 4000 }]);
    } finally {
      log.mockRestore();
    }
  });

  it('reads the project directory of a path longer than 200 characters under the Claude Code name', async () => {
    const home = freshHome();
    const longProject = join(root, `long-${'a'.repeat(200)}`);
    mkdirSync(longProject, { recursive: true });
    // Claude Code keeps the first 200 characters of the name and appends the hash of the whole path.
    expect(encodeProjectPath(longProject)).toMatch(/^[A-Za-z0-9-]{200}-[0-9a-z]+$/);
    const dir = claudeProjectDir(longProject);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session-long.jsonl'), [
      bashCall('l1', 'zz-long-tool run', '2026-12-17T14:00:00Z'),
      bashResult('l1', 2500, '2026-12-17T14:00:01Z'),
    ].join('\n') + '\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand({ json: true }, { cwd: longProject, home })).toBe(0);
      expect(JSON.parse(printed(log))).toEqual([{ command: 'zz-long-tool run', calls: 1, bytes: 2500 }]);
    } finally {
      log.mockRestore();
    }
  });

  it('lists the Bash calls of the subagent transcripts of a session', async () => {
    const home = freshHome();
    const subagents = join(claudeProjectDir(project), 'session-e', 'subagents');
    mkdirSync(subagents, { recursive: true });
    writeFileSync(join(subagents, 'agent-1.jsonl'), [
      bashCall('s1', 'zz-sub-tool run', '2026-12-17T15:00:00Z'),
      bashResult('s1', 3000, '2026-12-17T15:00:01Z'),
    ].join('\n') + '\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand({ json: true }, { cwd: project, home })).toBe(0);
      expect(JSON.parse(printed(log))).toEqual([{ command: 'zz-sub-tool run', calls: 1, bytes: 3000 }]);
    } finally {
      log.mockRestore();
    }
  });

  it('says which directory it read when no transcript exists, and exits 1 with no list', async () => {
    const home = freshHome();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand({ json: true }, { cwd: project, home })).toBe(1);
      expect(log).not.toHaveBeenCalled();
      expect(printed(error)).toContain(`no session transcripts in ${claudeProjectDir(project)}`);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('counts the bytes of a large result without keeping its text', async () => {
    freshHome();
    writeTranscript('session-big.jsonl', [
      bashCall('big', 'zz-big-tool run', '2026-12-17T12:00:00Z'),
      bashResult('big', 300_000, '2026-12-17T12:00:01Z'),
    ]);
    const file = join(claudeProjectDir(project), 'session-big.jsonl');
    expect(await listBashCalls([file])).toEqual([
      { ts: '2026-12-17T12:00:00Z', session: 'session-big', command: 'zz-big-tool run', resultBytes: 300_000 },
    ]);
  });

  it('drops the calls without a result from the list and counts them on stderr', async () => {
    const home = freshHome();
    writeTranscript('session-c.jsonl', [
      bashCall('t5', 'zz-unfiltered-tool run', '2026-12-17T13:00:00Z'),
      bashResult('t5', 4000, '2026-12-17T13:00:01Z'),
      bashCall('t6', 'make build', '2026-12-17T13:01:00Z'),
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand({ json: true }, { cwd: project, home })).toBe(0);
      expect(JSON.parse(printed(log))).toEqual([{ command: 'zz-unfiltered-tool run', calls: 1, bytes: 4000 }]);
      expect(printed(error)).toContain('1 Bash call without a result in its transcript left out');
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('falls back to the savings log rows with rule null when no call has a result', async () => {
    const home = freshHome();
    writeTranscript('session-b.jsonl', [bashCall('t9', 'make build', '2026-12-17T11:00:00Z')]);
    writeRows([row(recent(), 3000, 3000), row(recent(), 2000, 500, 'uv-sync')]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand({ json: true }, { cwd: project, home })).toBe(0);
      expect(JSON.parse(printed(log))).toEqual([{ command: null, calls: 1, bytes: 3000 }]);
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    [{ json: true, since: '7d' }],
    [{ json: true, by: 'day' }],
    [{ csv: true }],
  ])('refuses %j with exit code 1, since it takes only --json', async (options) => {
    const home = freshHome();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await compressDiscoverCommand(options, { cwd: project, home })).toBe(1);
      expect(log).not.toHaveBeenCalled();
      expect(printed(error)).toContain('--discover takes only --json');
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });
});

describe('the bash-history probe', () => {
  const MODULE = fileURLToPath(new URL('../../scripts/lib/bash-history.mjs', import.meta.url));

  it('prints the calls of a transcript when the module is started directly', () => {
    const file = join(root, 'probe.jsonl');
    writeFileSync(file, '');
    const output = execFileSync(process.execPath, [MODULE, '--list', file], { encoding: 'utf8', timeout: 20_000 });
    expect(JSON.parse(output)).toEqual({ paired: true, calls: [] });
  });

  // The options of scripts/build-cli.mjs: one CommonJS file, import.meta.url replaced by the file URL of that file.
  it('builds into a CommonJS bundle and does not run when that bundle starts', async () => {
    const bundle = join(realpathSync(root), 'cli.cjs');
    await esbuild.build({
      stdin: {
        contents: `import { claudeProjectDir } from ${JSON.stringify(MODULE)};\nconsole.log(claudeProjectDir('/a/b'));\n`,
        resolveDir: dirname(MODULE),
      },
      bundle: true,
      platform: 'node',
      target: 'node18',
      format: 'cjs',
      outfile: bundle,
      banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename);' },
      define: { 'import.meta.url': 'importMetaUrl' },
      logLevel: 'silent',
    });
    const output = execFileSync(process.execPath, [bundle, '--version'], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, CLAUDE_CONFIG_DIR: '/cfg' },
    });
    expect(output.trim()).toBe(join('/cfg', 'projects', '-a-b'));
  });
});

describe('the rtk rules in the CLI bundle', () => {
  // The package layout that scripts/build-cli.mjs produces: the bundle sits in bridge/, next to scripts/ with the rules.
  it('reads the rtk rules from scripts/lib/command-filters/rules next to bridge/cli.cjs', async () => {
    const pkg = mkdtempSync(join(homedir(), 'omc-rules-bundle-'));
    try {
      mkdirSync(join(pkg, 'bridge'));
      cpSync(RULES_SOURCE, join(pkg, 'scripts', 'lib', 'command-filters', 'rules'), { recursive: true });
      const bundle = join(pkg, 'bridge', 'cli.cjs');
      await esbuild.build({
        stdin: {
          contents: `import { rtkRules } from ${JSON.stringify(RTK_RULES)};\nconsole.log(rtkRules().length);\n`,
          resolveDir: dirname(RTK_RULES),
        },
        bundle: true,
        platform: 'node',
        target: 'node18',
        format: 'cjs',
        outfile: bundle,
        banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename);' },
        define: { 'import.meta.url': 'importMetaUrl' },
        logLevel: 'silent',
      });
      const output = execFileSync(process.execPath, [bundle], { encoding: 'utf8', timeout: 20_000 });
      expect(Number(output.trim())).toBe(readdirSync(RULES_SOURCE).filter((name) => name.endsWith('.json')).length);
    } finally {
      rmSync(pkg, { recursive: true, force: true });
    }
  });
});

// Runs `omc <args>` through the CLI parser and returns the code the command passes to process.exit. The program is a singleton
// and commander keeps option values between parses, so each run imports the CLI as a fresh module.
class CliExit extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

async function runCli(args: string[]): Promise<number> {
  vi.resetModules();
  const { buildProgram } = await import('../cli/index.js');
  const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new CliExit(Number(code ?? 0));
  });
  try {
    await buildProgram().parseAsync(['node', 'omc', ...args], { from: 'node' });
  } catch (error) {
    if (error instanceof CliExit) return error.code;
    throw error;
  } finally {
    exit.mockRestore();
  }
  throw new Error(`omc ${args.join(' ')} did not exit`);
}

describe('omc compress stats through the CLI parser', () => {
  const env = ['HOME', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'OMC_CLI_SKIP_PARSE'] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of env) saved[key] = process.env[key];
    // Each test has its own home directory, under the root that is removed after the file.
    const home = mkdtempSync(join(root, 'cli-home-'));
    process.env.HOME = home;
    delete process.env.XDG_CONFIG_HOME;
    process.env.CLAUDE_CONFIG_DIR = join(home, 'claude-config');
    process.env.OMC_CLI_SKIP_PARSE = '1';
  });

  afterEach(() => {
    for (const key of env) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    vi.restoreAllMocks();
  });

  // The transcript of the working directory, which the CLI reads from CLAUDE_CONFIG_DIR.
  const writeTranscript = (lines: unknown[]) => {
    const dir = claudeProjectDir(process.cwd());
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session-cli.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  };
  const bashCall = (id: string, command: string) => ({
    type: 'assistant',
    timestamp: '2026-12-17T12:00:00Z',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
  });
  const bashResult = (id: string, bytes: number) => ({
    type: 'user',
    timestamp: '2026-12-17T12:00:01Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(bytes) }] },
  });

  it('--discover --json prints the uncut Bash calls of the transcripts of the working directory', async () => {
    writeTranscript([bashCall('c1', 'zz-cli-tool run'), bashResult('c1', 4000)]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runCli(['compress', 'stats', '--discover', '--json'])).toBe(0);
    expect(JSON.parse(printed(log))).toEqual([{ command: 'zz-cli-tool run', calls: 1, bytes: 4000 }]);
  }, 60_000);

  it('--discover --csv exits 1 with the message that --discover takes only --json', async () => {
    writeTranscript([bashCall('c2', 'zz-cli-tool run'), bashResult('c2', 4000)]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runCli(['compress', 'stats', '--discover', '--csv'])).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(printed(error)).toContain('--discover takes only --json');
  }, 60_000);

  it('--by day --csv prints the CSV header and the row of today', async () => {
    const now = new Date();
    const file = savingsLogPath(getOmcRoot(process.cwd()));
    mkdirSync(dirname(file), { recursive: true });
    const rows = [row(now.toISOString(), 1000, 400), row(now.toISOString(), 2000, 1000, 'uv-sync')];
    writeFileSync(file, rows.map((item) => JSON.stringify(item)).join('\n') + '\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runCli(['compress', 'stats', '--by', 'day', '--csv', '--since', '7d'])).toBe(0);
    const pad = (n: number) => String(n).padStart(2, '0');
    const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    expect(printed(log).split('\n')).toEqual(['day,before,after,saved,pct', `${day},3000,1400,1600,53.3`]);
  }, 60_000);
});

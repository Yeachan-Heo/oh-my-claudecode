import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readCrashRows, recordCrash } from '../../scripts/lib/crash-log.cjs';
import { crashListCommand, crashReportCommand, listCrashGroups, showCrash, type CrashGroup } from '../cli/commands/crash.js';

const runCjs = require('../../scripts/run.cjs');

let directory: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'omc-crash-index-'));
  env = { OMC_CRASH_LOG: '1', OMC_CRASH_LOG_DIR: join(directory, 'crash') };
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

describe('omc crash list and show', () => {
  it('3 rows with 2 signatures give 2 groups with counts 2 and 1', () => {
    recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3 }, env);
    recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3 }, env);
    recordCrash({ component: 'hook', hook: 'b.mjs', kind: 'timeout', exitCode: 0 }, env);
    const groups = listCrashGroups(env);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.count).sort()).toEqual([1, 2]);
    expect(groups.every((group) => group.reported === false)).toBe(true);
    expect(Number.isNaN(Date.parse(groups[0].first))).toBe(false);
    expect(Number.isNaN(Date.parse(groups[0].last))).toBe(false);
  });

  it('show returns every row of one signature, and nothing for an unknown one', () => {
    recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3 }, env);
    recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3 }, env);
    const [first] = listCrashGroups(env);
    expect(showCrash(first.signature, env)).toHaveLength(2);
    expect(showCrash('0'.repeat(64), env)).toEqual([]);
  });

  it('a group is reported when crash-index.json has an issue address for its signature', () => {
    recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3 }, env);
    const [group] = listCrashGroups(env);
    writeFileSync(
      join(directory, 'crash', 'crash-index.json'),
      JSON.stringify({ [group.signature]: { issue_url: 'https://example.invalid/issues/1' } }),
    );
    expect(listCrashGroups(env)[0]).toMatchObject({ reported: true, issue_url: 'https://example.invalid/issues/1' });
  });

  it('a row written by run.cjs with CLAUDE_PLUGIN_DATA set is listed by a list without it', async () => {
    // No OMC_CRASH_LOG_DIR: both sides use the default directory under HOME. CLAUDE_PLUGIN_DATA (set for hooks) must not move it.
    const home = join(directory, 'home');
    const hook = join(directory, 'exit3.cjs');
    writeFileSync(hook, 'process.exit(3);');
    const keys = ['HOME', 'USERPROFILE', 'CLAUDE_PLUGIN_DATA', 'OMC_CRASH_LOG', 'OMC_CRASH_LOG_DIR'] as const;
    const saved = keys.map((key) => [key, process.env[key]] as const);
    let listed: CrashGroup[] = [];
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CLAUDE_PLUGIN_DATA = join(directory, 'plugin-data');
    process.env.OMC_CRASH_LOG = '1';
    delete process.env.OMC_CRASH_LOG_DIR;
    try {
      await runCjs.runGenericChild(hook, [], 5000, null);
      // The reader of `omc crash list` with no explicit directory: the same default under HOME as the writer.
      listed = listCrashGroups();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(existsSync(join(home, '.omc', 'state', 'crash', 'crashes.jsonl'))).toBe(true);
    expect(readCrashRows(join(home, '.omc', 'state', 'crash'))).toHaveLength(1);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ kind: 'exit-nonzero', hook: 'exit3.cjs', count: 1 });
  });

  it('the signature that `omc crash list` prints is the one that `show` and `report` accept', () => {
    recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3 }, env);
    recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3 }, env);
    const savedDir = process.env.OMC_CRASH_LOG_DIR;
    process.env.OMC_CRASH_LOG_DIR = env.OMC_CRASH_LOG_DIR;
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    try {
      crashListCommand({});
    } finally {
      spy.mockRestore();
      if (savedDir === undefined) delete process.env.OMC_CRASH_LOG_DIR;
      else process.env.OMC_CRASH_LOG_DIR = savedDir;
    }
    const printed = lines[0].split(/\s+/)[0];
    expect(printed).toMatch(/^[0-9a-f]{64}$/);
    expect(showCrash(printed, env)).toHaveLength(2);
    expect(crashReportCommand(printed, { env })).toMatchObject({ status: 'preview' });
  });

  it('omc crash list --json prints the groups as JSON through the CLI', async () => {
    recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3 }, env);
    const savedDir = process.env.OMC_CRASH_LOG_DIR;
    const savedSkip = process.env.OMC_CLI_SKIP_PARSE;
    process.env.OMC_CLI_SKIP_PARSE = '1';
    process.env.OMC_CRASH_LOG_DIR = env.OMC_CRASH_LOG_DIR;
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    try {
      const { buildProgram } = await import('../cli/index.js');
      await buildProgram().parseAsync(['crash', 'list', '--json'], { from: 'user' });
    } finally {
      spy.mockRestore();
      if (savedDir === undefined) delete process.env.OMC_CRASH_LOG_DIR;
      else process.env.OMC_CRASH_LOG_DIR = savedDir;
      if (savedSkip === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
      else process.env.OMC_CLI_SKIP_PARSE = savedSkip;
    }
    const groups = JSON.parse(lines.join('\n')) as Array<{ count: number }>;
    expect(groups).toHaveLength(1);
    expect(groups[0].count).toBe(1);
  });
});

describe('off-record: a marker that cannot be read writes no crash row', () => {
  it('a state directory that is a file makes the marker unreadable, so the session writes no row', () => {
    const blocked = join(directory, 'not-a-dir');
    writeFileSync(blocked, '');
    const offRecord = { ...env, OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: join(blocked, 'jev') };
    expect(recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3, sessionId: 's1' }, offRecord)).toBeUndefined();
    expect(existsSync(join(directory, 'crash', 'crashes.jsonl'))).toBe(false);
  });

  it('control: the same crash writes its row when the session has no marker', () => {
    const onRecord = { ...env, OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: join(directory, 'jev') };
    expect(recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3, sessionId: 's1' }, onRecord)).toBeDefined();
    expect(readCrashRows(join(directory, 'crash'))).toHaveLength(1);
  });
});

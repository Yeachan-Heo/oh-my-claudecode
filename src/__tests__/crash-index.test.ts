import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordCrash } from '../../scripts/lib/crash-log.cjs';
import { listCrashGroups, showCrash } from '../cli/commands/crash.js';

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
    const hook = join(directory, 'exit3.cjs');
    writeFileSync(hook, 'process.exit(3);');
    const pluginData = join(directory, 'plugin-data');
    const saved = process.env.CLAUDE_PLUGIN_DATA;
    const savedDir = process.env.OMC_CRASH_LOG_DIR;
    const savedSwitch = process.env.OMC_CRASH_LOG;
    process.env.CLAUDE_PLUGIN_DATA = pluginData;
    process.env.OMC_CRASH_LOG = '1';
    process.env.OMC_CRASH_LOG_DIR = join(directory, 'crash');
    try {
      await runCjs.runGenericChild(hook, [], 5000, null);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
      else process.env.CLAUDE_PLUGIN_DATA = saved;
      if (savedDir === undefined) delete process.env.OMC_CRASH_LOG_DIR;
      else process.env.OMC_CRASH_LOG_DIR = savedDir;
      if (savedSwitch === undefined) delete process.env.OMC_CRASH_LOG;
      else process.env.OMC_CRASH_LOG = savedSwitch;
    }
    const groups = listCrashGroups({ OMC_CRASH_LOG_DIR: join(directory, 'crash') });
    expect(groups).toHaveLength(1);
    expect(groups[0].count).toBe(1);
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

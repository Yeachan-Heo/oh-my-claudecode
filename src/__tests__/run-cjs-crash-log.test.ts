import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const runCjs = require('../../scripts/run.cjs');

interface CrashRow {
  kind: string;
  hook: string;
  exit_code: number;
  signature: string;
}

const SAVED_ENV = ['OMC_CRASH_LOG', 'OMC_CRASH_LOG_DIR', 'HOME', 'CLAUDE_PLUGIN_DATA'] as const;
let directory: string;
let logDir: string;
let savedEnv: Record<string, string | undefined>;

function rowsIn(dir: string): CrashRow[] {
  const file = join(dir, 'crashes.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as CrashRow);
}

function writeHook(name: string, source: string): string {
  const path = join(directory, name);
  writeFileSync(path, source);
  return path;
}

beforeEach(() => {
  savedEnv = Object.fromEntries(SAVED_ENV.map((key) => [key, process.env[key]]));
  directory = mkdtempSync(join(tmpdir(), 'omc-run-crash-'));
  logDir = join(directory, 'crash');
  process.env.OMC_CRASH_LOG = '1';
  process.env.OMC_CRASH_LOG_DIR = logDir;
});

afterEach(() => {
  for (const key of SAVED_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(directory, { recursive: true, force: true });
});

describe('run.cjs crash log (OMC_CRASH_LOG=1)', () => {
  it('a hook that exits 3 writes one exit-nonzero row with exit_code 3', async () => {
    const hook = writeHook('exit3.cjs', 'process.exit(3);');
    const status = await runCjs.runGenericChild(hook, [], 5000, null);
    expect(status).toBe(3);
    const rows = rowsIn(logDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'exit-nonzero', hook: 'exit3.cjs', exit_code: 3 });
  });

  it('a hook killed by a signal writes one row that names the signal, and run.cjs still exits 0', async () => {
    // A signal ends the child with no exit code; the row must not read as a clean exit.
    const hook = writeHook('kill.cjs', "process.kill(process.pid, 'SIGKILL');");
    expect(await runCjs.runGenericChild(hook, [], 5000, null)).toBe(0);
    const rows = rowsIn(logDir) as Array<CrashRow & { exit_code: number | null; message: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'exit-nonzero', hook: 'kill.cjs', exit_code: null, message: 'killed by SIGKILL' });
  });

  it('a hook that exits 2 (legal block in the hook protocol) writes no row', async () => {
    const hook = writeHook('exit2.cjs', 'process.exit(2);');
    expect(await runCjs.runGenericChild(hook, [], 5000, null)).toBe(2);
    expect(rowsIn(logDir)).toHaveLength(0);
  });

  it('a hook that sleeps past its limit writes one timeout row and run.cjs still exits 0', async () => {
    const hook = writeHook('sleep.cjs', 'setInterval(() => {}, 1000);');
    expect(await runCjs.runGenericChild(hook, [], 300, null)).toBe(0);
    const rows = rowsIn(logDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'timeout', hook: 'sleep.cjs', exit_code: 0 });
  });

  it('two identical failures have the same signature', async () => {
    const hook = writeHook('exit3.cjs', 'process.exit(3);');
    await runCjs.runGenericChild(hook, [], 5000, null);
    await runCjs.runGenericChild(hook, [], 5000, null);
    const rows = rowsIn(logDir);
    expect(rows).toHaveLength(2);
    expect(rows[0].signature).toBe(rows[1].signature);
  });

  it('a hook that writes a stack to stderr has a different signature from the same exit code without one', async () => {
    const plain = writeHook('exit3.cjs', 'process.exit(3);');
    const withStack = writeHook('stack3.cjs', [
      "process.stderr.write('Error: boom\\n    at run (/home/jan/projekt/x.js:10:5)\\n    at main (/home/jan/projekt/y.js:3:1)\\n');",
      'process.exit(3);',
    ].join('\n'));
    await runCjs.runGenericChild(plain, [], 5000, null);
    await runCjs.runGenericChild(withStack, [], 5000, null);
    const rows = rowsIn(logDir);
    expect(rows).toHaveLength(2);
    expect(rows[1].signature).not.toBe(rows[0].signature);
  });

  it('an unwritable log directory leaves the hook exit code unchanged and throws nothing', async () => {
    const blocker = join(directory, 'blocker');
    writeFileSync(blocker, 'a file where the log directory should be');
    process.env.OMC_CRASH_LOG_DIR = join(blocker, 'crash');
    const hook = writeHook('exit3.cjs', 'process.exit(3);');
    await expect(runCjs.runGenericChild(hook, [], 5000, null)).resolves.toBe(3);
    expect(existsSync(join(blocker, 'crash'))).toBe(false);
  });

  it('the default directory is under HOME and CLAUDE_PLUGIN_DATA does not change it', async () => {
    delete process.env.OMC_CRASH_LOG_DIR;
    const home = join(directory, 'home');
    const pluginData = join(directory, 'plugin-data');
    mkdirSync(home);
    process.env.HOME = home;
    process.env.CLAUDE_PLUGIN_DATA = pluginData;
    const hook = writeHook('exit3.cjs', 'process.exit(3);');
    await runCjs.runGenericChild(hook, [], 5000, null);
    expect(rowsIn(join(home, '.omc', 'state', 'crash'))).toHaveLength(1);
    expect(existsSync(pluginData)).toBe(false);
  });

  it('a worker hook that exits 3 writes one exit-nonzero row with exit_code 3', async () => {
    // The trusted-manifest path runs hooks in a worker thread; its exit goes through the same journal call.
    const hook = writeHook('worker3.mjs', 'process.exit(3);');
    expect(await runCjs.runWorker(hook, null, 5000)).toBe(3);
    const rows = rowsIn(logDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'exit-nonzero', hook: 'worker3.mjs', exit_code: 3 });
  });

  it('a worker hook that sleeps past its limit writes one timeout row and run.cjs still exits 0', async () => {
    const hook = writeHook('worker-sleep.mjs', 'setInterval(() => {}, 1000);');
    expect(await runCjs.runWorker(hook, null, 300)).toBe(0);
    const rows = rowsIn(logDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'timeout', hook: 'worker-sleep.mjs', exit_code: 0 });
  });

  it('without OMC_CRASH_LOG=1 nothing is written', async () => {
    delete process.env.OMC_CRASH_LOG;
    const hook = writeHook('exit3.cjs', 'process.exit(3);');
    expect(await runCjs.runGenericChild(hook, [], 5000, null)).toBe(3);
    expect(existsSync(logDir)).toBe(false);
  });
});

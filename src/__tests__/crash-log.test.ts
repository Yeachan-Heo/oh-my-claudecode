import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { crashSignature, normalizeFrame, recordCrash } from '../../scripts/lib/crash-log.cjs';

const CRASH_LOG_PATH = join(process.cwd(), 'scripts', 'lib', 'crash-log.cjs');
const MIB = 1024 * 1024;

let directory: string;
let logDir: string;

function rowsIn(dir: string): Array<Record<string, unknown>> {
  const file = join(dir, 'crashes.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'omc-crash-log-'));
  logDir = join(directory, 'crash');
  process.env.OMC_CRASH_LOG_DIR = logDir;
  process.env.OMC_CRASH_LOG = '1';
});

afterEach(() => {
  delete process.env.OMC_CRASH_LOG_DIR;
  delete process.env.OMC_CRASH_LOG;
  rmSync(directory, { recursive: true, force: true });
});

describe('crash-log recordCrash', () => {
  it('appends one JSON row with the fields of the crash journal to crashes.jsonl in OMC_CRASH_LOG_DIR', () => {
    recordCrash({ component: 'hook', hook: 'post-tool-verifier.mjs', kind: 'exit-nonzero', exitCode: 3, message: 'boom' });
    const rows = rowsIn(logDir);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]).sort()).toEqual(
      ['component', 'exit_code', 'hook', 'kind', 'message', 'node', 'platform', 'signature', 'ts', 'version'].sort(),
    );
    expect(rows[0]).toMatchObject({ component: 'hook', hook: 'post-tool-verifier.mjs', kind: 'exit-nonzero', exit_code: 3 });
    expect(Number.isNaN(Date.parse(String(rows[0].ts)))).toBe(false);
    expect(String(rows[0].signature)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('signs a row without frames as sha256 of kind, script and exit code', () => {
    const expected = createHash('sha256').update(['exit-nonzero', 'x.mjs', '3'].join('\n')).digest('hex');
    expect(crashSignature({ kind: 'exit-nonzero', hook: 'x.mjs', exitCode: 3, stack: '' })).toBe(expected);
  });

  it('signs the top three frames after removing absolute paths and column numbers', () => {
    const a = crashSignature({
      kind: 'uncaught',
      hook: 'mcp',
      exitCode: 1,
      stack: 'Error: x\n    at f (/home/jan/a/run.js:10:5)\n    at g (/home/jan/a/b.js:3:1)\n    at h (C:\\Users\\jan\\c.js:7:2)\n    at i (/x/y.js:1:1)',
    });
    const b = crashSignature({
      kind: 'uncaught',
      hook: 'mcp',
      exitCode: 1,
      stack: 'Error: other message\n    at f (/srv/z/run.js:10:9)\n    at g (/srv/z/b.js:3:4)\n    at h (D:\\work\\c.js:7:8)\n    at j (/x/k.js:1:1)',
    });
    expect(a).toBe(b);
    expect(normalizeFrame('    at f (/home/jan/a/run.js:10:5)')).toBe('at f (run.js:10)');
  });

  it('drops the directories of an ESM file:// frame, posix and Windows forms, so two roots give one signature', () => {
    expect(normalizeFrame('    at file:///home/jan/p/scripts/x.mjs:10:5')).toBe('at x.mjs:10');
    expect(normalizeFrame('    at file:///C:/Users/jan/x.mjs:10:5')).toBe('at x.mjs:10');
    const home = crashSignature({
      kind: 'uncaught',
      hook: 'x.mjs',
      exitCode: 1,
      stack: 'Error: boom\n    at file:///home/jan/.claude/plugins/cache/omc/x.mjs:10:5',
    });
    const srv = crashSignature({
      kind: 'uncaught',
      hook: 'x.mjs',
      exitCode: 1,
      stack: 'Error: boom\n    at file:///srv/work/clientX/x.mjs:10:5',
    });
    expect(home).toBe(srv);
  });

  it('replaces control characters in the message, an escape sequence among them, with spaces', () => {
    recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3, message: 'bad \u001b[31mred\u0007 end' });
    expect(rowsIn(logDir)[0].message).toBe('bad [31mred end');
  });

  it('creates the journal owner-only: a 0700 directory and a 0600 file', () => {
    recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3 });
    if (process.platform === 'win32') return;
    expect(statSync(logDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(logDir, 'crashes.jsonl')).mode & 0o777).toBe(0o600);
  });

  it('rotates crashes.jsonl at 2 MiB and keeps two old files', () => {
    mkdirSync(logDir);
    writeFileSync(join(logDir, 'crashes.jsonl'), 'x'.repeat(2 * MIB + 1));
    writeFileSync(join(logDir, 'crashes.jsonl.1'), 'older-one\n');
    writeFileSync(join(logDir, 'crashes.jsonl.2'), 'oldest\n');
    recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3 });
    expect(readFileSync(join(logDir, 'crashes.jsonl.1'), 'utf8').startsWith('x'.repeat(100))).toBe(true);
    expect(readFileSync(join(logDir, 'crashes.jsonl.2'), 'utf8')).toBe('older-one\n');
    expect(statSync(join(logDir, 'crashes.jsonl')).size).toBeLessThan(MIB);
  });

  it('never throws when the directory cannot be written', () => {
    writeFileSync(join(directory, 'blocker'), 'file');
    process.env.OMC_CRASH_LOG_DIR = join(directory, 'blocker', 'crash');
    expect(() => recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'timeout', exitCode: 0 })).not.toThrow();
  });
});

describe('crash-log installCrashHandlers', () => {
  it('a forced uncaught exception in a process with the handlers writes one uncaught row and exits 1', () => {
    const script = `require(${JSON.stringify(CRASH_LOG_PATH)}).installCrashHandlers('mcp'); setTimeout(() => { throw new Error('forced'); }, 1);`;
    const result = spawnSync(process.execPath, ['-e', script], { env: { ...process.env }, encoding: 'utf8' });
    expect(result.status).toBe(1);
    const rows = rowsIn(logDir);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ component: 'mcp', kind: 'uncaught', exit_code: 1 });
  });

  it('without OMC_CRASH_LOG=1 the handlers are not installed', () => {
    delete process.env.OMC_CRASH_LOG;
    const script = `require(${JSON.stringify(CRASH_LOG_PATH)}).installCrashHandlers('cli'); setTimeout(() => { throw new Error('forced'); }, 1);`;
    const result = spawnSync(process.execPath, ['-e', script], { env: { ...process.env }, encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(existsSync(logDir)).toBe(false);
  });
});

describe('package.json lookup in a bundle', () => {
  it('reads the version and the repository from the package root when the module sits in a bundle directory', () => {
    // esbuild puts the CLI in <root>/bridge, one level below the package root that scripts/lib sits two levels under.
    const root = mkdtempSync(join(tmpdir(), 'omc-crash-bundle-'));
    try {
      mkdirSync(join(root, 'bridge'));
      writeFileSync(join(root, 'package.json'), JSON.stringify({
        name: 'oh-my-claude-sisyphus',
        version: '9.9.9',
        repository: { url: 'git+https://github.com/owner/repo.git' },
      }));
      copyFileSync(CRASH_LOG_PATH, join(root, 'bridge', 'crash-log.cjs'));
      copyFileSync(join(process.cwd(), 'scripts', 'lib', 'memory-switch.cjs'), join(root, 'bridge', 'memory-switch.cjs'));
      const bundled = createRequire(import.meta.url)(join(root, 'bridge', 'crash-log.cjs')) as {
        packageVersion(): string;
        packageRepository(): string | undefined;
      };
      expect(bundled.packageVersion()).toBe('9.9.9');
      expect(bundled.packageRepository()).toBe('owner/repo');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

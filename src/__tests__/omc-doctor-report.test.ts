import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../scripts/omc-doctor.mjs', import.meta.url));

// Preloaded into the doctor process. It logs every spawn of claude, and with OMC_TEST_WIN32=1 it makes the doctor run as on win32:
// the platform says win32, a shell spawn of `claude --version` answers as claude.cmd does, a plain spawn of claude finds nothing,
// and any other shell spawn fails at once.
const SPY = `/* global process */
import childProcess from 'node:child_process';
import { appendFileSync } from 'node:fs';

const win32 = process.env.OMC_TEST_WIN32 === '1';
if (win32) Object.defineProperty(process, 'platform', { value: 'win32' });
const realSpawnSync = childProcess.spawnSync;
childProcess.spawnSync = (file, ...rest) => {
  const options = Array.isArray(rest[0]) ? rest[1] : rest[0];
  const shell = options?.shell === true;
  if (file === 'claude' || file === 'claude --version') {
    appendFileSync(process.env.OMC_TEST_SPAWN_LOG, JSON.stringify({ file, shell }) + '\\n');
  }
  if (win32 && file === 'claude --version' && shell) return { status: 0, stdout: 'claude 1.2.3\\n', stderr: '' };
  if (win32 && file === 'claude') return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('claude'), { code: 'ENOENT' }) };
  if (win32 && shell) return { status: 1, stdout: '', stderr: '' };
  return realSpawnSync(file, ...rest);
};
`;

interface Spawn {
  readonly file: string;
  readonly shell: boolean;
}

interface ReportRun {
  readonly text: string;
  readonly spawns: readonly Spawn[];
}

interface ReportOptions {
  /** The body of a `claude` script on PATH; without it PATH holds no program at all. */
  readonly claude?: string;
  readonly win32?: boolean;
}

const row = (message: string) =>
  JSON.stringify({
    ts: '2026-12-25T10:00:00Z',
    component: 'hook',
    hook: 'hook.mjs',
    kind: 'exit-nonzero',
    exit_code: 1,
    version: '5.29.1',
    node: 'v20.19.2',
    platform: 'linux',
    message,
  });

// Runs `omc-doctor report` with a throwaway HOME, a PATH that holds only the optional claude script and a crash journal holding
// the given lines (no journal when `lines` is undefined).
function report(lines?: string[], options: ReportOptions = {}): ReportRun {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-report-')));
  const bin = join(home, 'bin');
  const crashDir = join(home, 'crash');
  mkdirSync(bin);
  mkdirSync(crashDir);
  if (options.claude !== undefined) {
    const claude = join(bin, 'claude');
    writeFileSync(claude, options.claude);
    chmodSync(claude, 0o755);
  }
  if (lines !== undefined) writeFileSync(join(crashDir, 'crashes.jsonl'), `${lines.join('\n')}\n`);
  const spy = join(home, 'spy.mjs');
  const log = join(home, 'spawns.jsonl');
  writeFileSync(spy, SPY);
  try {
    const text = execFileSync(process.execPath, ['--import', pathToFileURL(spy).href, SCRIPT, 'report'], {
      encoding: 'utf8',
      env: {
        PATH: bin,
        HOME: home,
        USERPROFILE: home,
        OMC_CRASH_LOG_DIR: crashDir,
        OMC_TEST_SPAWN_LOG: log,
        OMC_TEST_WIN32: options.win32 === true ? '1' : '0',
      },
    });
    const spawns = existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as Spawn)
      : [];
    return { text, spawns };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe('omc-doctor report: crash journal rows', () => {
  it('masks a password given in quotes', () => {
    const { text } = report([row('login password="hunter2zz" failed')]);
    expect(text).toContain('message: login password=');
    expect(text).not.toContain('hunter2zz');
  });

  it('removes a Windows path written with doubled backslashes', () => {
    const { text } = report([row('failed at C:\\\\Users\\\\jan\\\\proj\\\\hook.mjs')]);
    expect(text).not.toContain('\\jan');
    expect(text).not.toContain('proj');
  });

  it('counts rows that do not parse and keeps the rest', () => {
    const { text } = report([row('first ok'), '{"ts":"2026-12-25T10:0', 'null']);
    expect(text).toContain('message: first ok');
    expect(text).toContain('unreadable rows skipped: 2');
  });
});

describe('omc-doctor report: Claude Code version', () => {
  // Skipped on win32: the claude script here has no extension, so Windows starts it only through a shell, and this case
  // spawns it directly. The next case covers the win32 branch through the spy.
  it.skipIf(process.platform === 'win32')('runs claude without a shell on Linux and macOS', () => {
    const { text, spawns } = report(undefined, { claude: '#!/bin/sh\necho "claude 1.2.3"\n' });
    expect(text).toContain('Claude Code: claude 1.2.3');
    expect(spawns).toEqual([{ file: 'claude', shell: false }]);
  });

  it('runs `claude --version` through a shell on win32, where claude is a .cmd file', () => {
    const { text, spawns } = report(undefined, { win32: true });
    expect(text).toContain('Claude Code: claude 1.2.3');
    expect(spawns).toContainEqual({ file: 'claude --version', shell: true });
  });

  it('reports unknown when claude is not installed', () => {
    const { text } = report(undefined);
    expect(text).toContain('Claude Code: unknown');
  });
});

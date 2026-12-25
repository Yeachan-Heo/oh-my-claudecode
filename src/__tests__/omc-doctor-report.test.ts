import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../scripts/omc-doctor.mjs', import.meta.url));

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

// Runs `omc-doctor report` with a throwaway HOME and a crash journal holding the given lines.
function report(lines: string[]): string {
  const home = mkdtempSync(join(tmpdir(), 'omc-report-'));
  const crashDir = join(home, 'crash');
  mkdirSync(crashDir);
  writeFileSync(join(crashDir, 'crashes.jsonl'), `${lines.join('\n')}\n`);
  try {
    return execFileSync(process.execPath, [SCRIPT, 'report'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, OMC_CRASH_LOG_DIR: crashDir },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe('omc-doctor report: crash journal rows', () => {
  it('masks a password given in quotes', () => {
    const text = report([row('login password="hunter2zz" failed')]);
    expect(text).toContain('message: login password=');
    expect(text).not.toContain('hunter2zz');
  });

  it('removes a Windows path written with doubled backslashes', () => {
    const text = report([row('failed at C:\\\\Users\\\\jan\\\\proj\\\\hook.mjs')]);
    expect(text).not.toContain('\\jan');
    expect(text).not.toContain('proj');
  });

  it('counts rows that do not parse and keeps the rest', () => {
    const text = report([row('first ok'), '{"ts":"2026-12-25T10:0', 'null']);
    expect(text).toContain('message: first ok');
    expect(text).toContain('unreadable rows skipped: 2');
  });
});

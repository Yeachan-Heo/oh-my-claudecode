/* global process, setTimeout, URL */
// Reproduces the quota guard defect of scripts/provider/provider-quota-guard.cjs (stopMatching, D118-N3, D04819, D04821):
// candidates come from pgrep and their command line from /proc only, so on macOS (no /proc) and Windows (no pgrep)
// the STOP marker is written but no marked process is stopped. Runs on darwin and win32 only; on Linux the /proc path works.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp } from '../provider/_helpers.mjs';

const require = createRequire(import.meta.url);
const { stopMatching } = require(fileURLToPath(new URL('../../../scripts/provider/provider-quota-guard.cjs', import.meta.url)));

const MARKER = `s5968-quota-stop-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe.runIf(process.platform === 'darwin' || process.platform === 'win32')('quota guard stops marked processes off Linux', () => {
  let tmp;
  beforeAll(() => { tmp = makeTmp('s5968-quota-stop-'); });
  afterAll(() => tmp.cleanup());

  it('[D118-N3] [D04819] [D04821] stopMatching terminates the process whose command line carries the marker', async () => {
    const dummy = join(tmp.dir, 'dummy.cjs');
    writeFileSync(dummy, 'setInterval(() => {}, 1000);\n');
    const child = spawn(process.execPath, [dummy, MARKER], { stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    try {
      await pause(500);
      const stopped = stopMatching(MARKER, tmp.dir, { OMC_PROVIDER_STOP_KILL_MS: '300' }, {});
      expect(stopped, 'number of marked processes stopped').toBe(1);
      const done = await Promise.race([exited, pause(10000).then(() => null)]);
      expect(done, 'marked process still running after stopMatching').not.toBeNull();
    } finally {
      child.kill('SIGKILL');
    }
  }, 30000);
});

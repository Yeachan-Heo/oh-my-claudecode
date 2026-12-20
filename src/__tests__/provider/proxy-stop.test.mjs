/* global process */
// Stopping the local provider proxy: a server that a signal cannot reach (EPERM) is still alive, so its state
// files stay and the stop is not reported as done. The signals are mocked, so no real process is touched.
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pidGone, stopServer } from '../../../scripts/provider/provider-proxy.mjs';

const errorWithCode = (code) => Object.assign(new Error(code), { code });
const STATE_FILES = ['proxy.pid', 'proxy.port', 'proxy.target'];

describe.skipIf(process.platform === 'win32')('provider proxy: stop keeps a server it cannot signal', () => {
  it('pidGone: only ESRCH means the process is gone; EPERM means it is alive', () => {
    const kill = vi.spyOn(process, 'kill');
    try {
      kill.mockImplementation(() => { throw errorWithCode('EPERM'); });
      expect(pidGone(4242)).toBe(false);
      kill.mockImplementation(() => { throw errorWithCode('ESRCH'); });
      expect(pidGone(4242)).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });

  it('stopServer: a server that still answers keeps its state files and is not reported stopped; a gone one loses them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'proxy-stop-'));
    try {
      for (const name of STATE_FILES) writeFileSync(join(dir, name), '1');
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw errorWithCode('EPERM'); });
      try {
        expect(await stopServer(dir, { pid: 4242 })).toBe(false);
      } finally {
        kill.mockRestore();
      }
      expect(STATE_FILES.every((name) => existsSync(join(dir, name)))).toBe(true);

      const gone = vi.spyOn(process, 'kill').mockImplementation(() => { throw errorWithCode('ESRCH'); });
      try {
        expect(await stopServer(dir, { pid: 4242 })).toBe(true);
      } finally {
        gone.mockRestore();
      }
      expect(STATE_FILES.some((name) => existsSync(join(dir, name)))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import { startLspDaemonServer } from '../server.js';
import { createDaemonTestHarness } from './daemon-test-helpers.js';

const probeState = vi.hoisted(() => ({ error: undefined as (Error & { code?: string }) | undefined }));

vi.mock('net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('net')>();
  return {
    ...actual,
    createConnection: ((...args: Parameters<typeof actual.createConnection>) => {
      const error = probeState.error;
      if (!error) return actual.createConnection(...args);
      const fake = {
        once(event: string, listener: (...listenerArgs: unknown[]) => void) {
          if (event === 'error') queueMicrotask(() => listener(error));
          return fake;
        },
        destroy() {
          return fake;
        },
      };
      return fake as unknown as ReturnType<typeof actual.createConnection>;
    }) as typeof actual.createConnection,
  };
});

const harness = createDaemonTestHarness();
const { pathsIn } = harness;

beforeEach(() => {
  harness.setup();
});

afterEach(async () => {
  probeState.error = undefined;
  await harness.cleanup();
});

describe('LSP daemon socket probe failures', () => {
  it.skipIf(process.platform === 'win32')(
    'a transient probe error preserves the existing socket and removes only the new pid file',
    async () => {
      const paths = pathsIn('probe-eagain');
      fs.writeFileSync(paths.socketPath, 'live socket marker');
      probeState.error = Object.assign(new Error('probe temporarily failed'), { code: 'EAGAIN' });

      await expect(
        startLspDaemonServer({ socketPath: paths.socketPath, pidPath: paths.pidPath, tools: [] }),
      ).rejects.toThrow('probe temporarily failed');

      expect(fs.readFileSync(paths.socketPath, 'utf8')).toBe('live socket marker');
      expect(fs.existsSync(paths.pidPath)).toBe(false);
    },
  );
});

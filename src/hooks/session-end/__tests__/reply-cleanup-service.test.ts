import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { serviceOwns } from '../../../features/service/status.js';
import { stopReplyListener } from '../../../notifications/reply-listener.js';
import { currentProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from '../../../team/team-owner-epoch.js';
import { cleanupSessionReplies } from '../index.js';

// The registry is empty once the session is removed, so the last session of the registry ends here.
vi.mock('../../../notifications/session-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../notifications/session-registry.js')>()),
  removeSession: vi.fn(() => true),
  loadAllMappings: vi.fn(() => []),
}));
vi.mock('../../../notifications/reply-listener.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../notifications/reply-listener.js')>()),
  stopReplyListener: vi.fn(async () => ({ success: true, message: 'Reply listener daemon stopped' })),
}));

const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_STATE_DIR'] as const;

let home: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-reply-cleanup-')));
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_STATE_DIR = join(home, 'state');
  vi.mocked(stopReplyListener).mockClear();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

/** Writes the record of the reply-listener service, as the program start keeps it in <home>/.omc/services, not under OMC_STATE_DIR. */
function writeServiceRecord(content: string | Record<string, unknown>): void {
  const path = join(home, '.omc', 'services', 'reply-listener.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}

/** A record of a program start that is the test process itself, so the start is alive for the whole test. */
function liveServiceRecord(): Record<string, unknown> {
  const startIdentity = currentProcessStartIdentity(process.pid, PROCESS_START_PROBE_TIMEOUT_MS);
  if (startIdentity === null) throw new Error('no start identity for the test process');
  return {
    pid: process.pid,
    start_identity: startIdentity,
    started_at: new Date().toISOString(),
    version: null,
    failures: [],
    last_exit: null,
    last_exit_at: null,
    stopped_at: null,
    gave_up_at: null,
    reason: null,
  };
}

describe('cleanupSessionReplies', () => {
  it('does not stop the listener of a running service when the last session ends', async () => {
    writeServiceRecord(liveServiceRecord());
    expect(serviceOwns('reply-listener')).toBe(true);

    await cleanupSessionReplies('session-last');

    expect(stopReplyListener).not.toHaveBeenCalled();
  });

  it('stops the listener when no service is installed and the last session ends', async () => {
    await cleanupSessionReplies('session-last');

    expect(stopReplyListener).toHaveBeenCalledTimes(1);
  });

  it('stops the listener when the service record cannot be read', async () => {
    writeServiceRecord('{"pid": 1, "start_identity": ');
    expect(serviceOwns('reply-listener')).toBe(false);

    await cleanupSessionReplies('session-last');

    expect(stopReplyListener).toHaveBeenCalledTimes(1);
  });
});

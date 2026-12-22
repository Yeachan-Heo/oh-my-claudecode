import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { notify } from '../index.js';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';

describe('notify in an off-record Claude Code session', () => {
  let dir: string;
  const SESSION = 'session-graph-off';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-notify-off-record-'));
    vi.stubEnv('OMC_JEV_LOG_DIR', path.join(dir, 'jev-logs'));
    vi.stubEnv('OMC_OFF_RECORD', '1');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', SESSION);
    setOffRecord({ sessionId: SESSION, offRecord: true });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('sends nothing for an event that names another id, such as a graph run', async () => {
    await expect(Promise.resolve(notify('approval-request', { sessionId: 'run-graph-1', message: 'approve?' }))).resolves.toBeNull();
  });
});

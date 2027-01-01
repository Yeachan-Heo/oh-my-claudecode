/**
 * `omc doctor cache`: the text report says how to turn the recording on only when no start run is recorded, and the
 * --json report keeps its shape.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordStartFingerprint, startFingerprintPath } from '../../../../scripts/lib/start-fingerprint.mjs';
import { getOmcRoot, resolveToWorktreeRoot } from '../../../lib/worktree-paths.js';
import { doctorCacheCommand } from '../doctor-cache.js';

const HINT = 'no start runs recorded yet; recording is turned on by OMC_START_FINGERPRINT=1';

let root = '';
let logged: string[] = [];

function repo(): string {
  return join(root, 'repo');
}

function omcRoot(): string {
  return getOmcRoot(resolveToWorktreeRoot(repo()));
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'doctor-cache-')));
  const home = join(root, 'home');
  mkdirSync(home);
  mkdirSync(repo());
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OMC_STATE_DIR', join(root, 'state'));
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('omc doctor cache', () => {
  it('says how to turn the recording on when no start run is recorded', async () => {
    expect(await doctorCacheCommand({}, repo())).toBe(0);
    expect(logged.join('\n')).toContain(HINT);
  });

  it('does not show the recording hint once a start run is recorded', async () => {
    recordStartFingerprint(omcRoot(), { sessionId: 's-1', source: 'startup', sections: ['[TREE]\na'] });
    expect(await doctorCacheCommand({}, repo())).toBe(0);
    const text = logged.join('\n');
    expect(text).toContain('[TREE]');
    expect(text).not.toContain('OMC_START_FINGERPRINT');
  });

  it('keeps the --json report unchanged and free of the hint', async () => {
    expect(await doctorCacheCommand({ json: true }, repo())).toBe(0);
    expect(JSON.parse(logged.join('\n'))).toEqual({
      file: startFingerprintPath(omcRoot()),
      runs: 0,
      sections: [],
      warnings: [],
      firstTurns: [],
    });
    expect(logged.join('\n')).not.toContain(HINT);
  });
});

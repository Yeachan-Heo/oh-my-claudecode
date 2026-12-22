import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { pruneOldStateFiles } from '../index.js';

describe('pruneOldStateFiles and the work context preference', () => {
  it('keeps an old work-context.json and still prunes an old plain state file', () => {
    const testDir = mkdtempSync(join(tmpdir(), 'prune-wc-'));
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = testDir;
    process.env.USERPROFILE = testDir;
    try {
      const stateDir = join(testDir, '.omc', 'state');
      mkdirSync(stateDir, { recursive: true });
      const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      for (const name of ['work-context.json', 'plain-state.json']) {
        const filePath = join(stateDir, name);
        writeFileSync(filePath, '{"mode":"knowledge"}');
        utimesSync(filePath, old, old);
      }
      pruneOldStateFiles(testDir, 1);
      expect(existsSync(join(stateDir, 'work-context.json'))).toBe(true);
      expect(existsSync(join(stateDir, 'plain-state.json'))).toBe(false);
    } finally {
      rmSync(testDir, { recursive: true, force: true });
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
    }
  });
});

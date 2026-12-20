import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fsControl = vi.hoisted(() => ({
  failPayloadLink: false,
  failTempUnlinkOnce: false,
}));

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    linkSync: ((from: string, to: string) => {
      if (fsControl.failPayloadLink && to.endsWith('.payload')) {
        throw Object.assign(new Error('EIO: payload publication refused'), { code: 'EIO' });
      }
      return actual.linkSync(from, to);
    }) as typeof actual.linkSync,
    unlinkSync: ((path: string) => {
      if (fsControl.failTempUnlinkOnce && /\.payload\..*\.tmp$/.test(path)) {
        fsControl.failTempUnlinkOnce = false;
        throw Object.assign(new Error('EPERM: temp cleanup denied'), { code: 'EPERM' });
      }
      return actual.unlinkSync(path);
    }) as typeof actual.unlinkSync,
  };
});

import { emergencyMutateStateFileIf, recoverEmergencyStateFile } from '../mode-state-io.js';

const directories: string[] = [];

function freshDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mode-state-emergency-publish-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  fsControl.failPayloadLink = false;
  fsControl.failTempUnlinkOnce = false;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('emergency publication failures', () => {
  it('publishes the payload when the post-link temp cleanup is denied once', () => {
    const path = join(freshDirectory(), 'state.json');
    writeFileSync(path, JSON.stringify({ active: true, run: 'temp-cleanup' }));
    fsControl.failTempUnlinkOnce = true;

    const mutated = emergencyMutateStateFileIf(
      path,
      (state) => state.run === 'temp-cleanup',
      (state) => ({ ...state, active: false }),
    );

    expect(mutated).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ active: false, run: 'temp-cleanup' });
    expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
  });

  it('leaves no live-owned journal when the payload publication fails', () => {
    const path = join(freshDirectory(), 'state.json');
    writeFileSync(path, JSON.stringify({ active: true, run: 'payload-failure' }));
    const predicate = (state: Record<string, unknown>) => state.run === 'payload-failure';
    const transform = (state: Record<string, unknown>) => ({ ...state, active: false });
    fsControl.failPayloadLink = true;

    expect(emergencyMutateStateFileIf(path, predicate, transform)).toBe(false);
    fsControl.failPayloadLink = false;

    expect(existsSync(`${path}.emergency-journal.json`)).toBe(false);
    expect(emergencyMutateStateFileIf(path, predicate, transform)).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ active: false, run: 'payload-failure' });
  });

  it('reconciles a dead publication temp next to a bare relative state path', () => {
    const previousCwd = process.cwd();
    process.chdir(freshDirectory());
    try {
      writeFileSync('state.json', JSON.stringify({ active: true }));
      const temp = `state.json.emergency-journal.json.999999999.abandoned.${randomUUID()}.tmp`;
      writeFileSync(temp, '{}');

      expect(recoverEmergencyStateFile('state.json')).toBe(true);
      expect(existsSync(temp)).toBe(false);
    } finally {
      process.chdir(previousCwd);
    }
  });
});

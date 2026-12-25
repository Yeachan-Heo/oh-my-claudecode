import { afterEach, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverEmergencyStateFile } from '../mode-state-io.js';

const directories: string[] = [];

function sha256(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('emergency recovery with a partial primary', () => {
  it('restores the quarantined original when the primary does not match the publish digest, keeping the partial file aside', () => {
    const directory = mkdtempSync(join(tmpdir(), 'mode-state-partial-'));
    directories.push(directory);
    const statePath = join(directory, 'state.json');
    const original = JSON.stringify({ run: 'original' });
    const intended = JSON.stringify({ run: 'new' });
    const partial = '{"run":"ne';
    const transactionId = randomUUID();
    const quarantinePath = `${statePath}.emergency-quarantine.${transactionId}`;
    const journalPath = `${statePath}.emergency-journal.json`;
    writeFileSync(quarantinePath, original);
    writeFileSync(statePath, partial);
    writeFileSync(journalPath, JSON.stringify({
      version: 1,
      transactionId,
      owner: { pid: 2147483646, processStart: 'dead', nonce: randomUUID() },
      quarantinePath,
      phase: 'quarantined',
      originalDigest: sha256(original),
      intent: 'publish',
      intendedDigest: sha256(intended),
    }));

    expect(recoverEmergencyStateFile(statePath)).toBe(true);
    expect(readFileSync(statePath, 'utf8')).toBe(original);
    expect(readFileSync(`${statePath}.emergency-partial.${transactionId}`, 'utf8')).toBe(partial);
    expect(existsSync(quarantinePath)).toBe(false);
    expect(existsSync(journalPath)).toBe(false);
  });
});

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

/** Sets up an interrupted publish: quarantined original, intended payload, and the given primary. */
function interruptedPublish(primary: string) {
  const directory = mkdtempSync(join(tmpdir(), 'mode-state-partial-'));
  directories.push(directory);
  const statePath = join(directory, 'state.json');
  const original = JSON.stringify({ run: 'original' });
  const intended = JSON.stringify({ run: 'new' });
  const transactionId = randomUUID();
  const quarantinePath = `${statePath}.emergency-quarantine.${transactionId}`;
  const journalPath = `${statePath}.emergency-journal.json`;
  writeFileSync(quarantinePath, original);
  writeFileSync(`${quarantinePath}.payload`, intended);
  writeFileSync(statePath, primary);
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
  return { statePath, original, intended, transactionId, quarantinePath, journalPath };
}

describe('emergency recovery with a partial primary', () => {
  it('restores the quarantined original when the primary is a truncated prefix of the payload, keeping the partial file aside', () => {
    const partial = '{"run":"ne';
    const { statePath, original, transactionId, quarantinePath, journalPath } = interruptedPublish(partial);

    expect(recoverEmergencyStateFile(statePath)).toBe(true);
    expect(readFileSync(statePath, 'utf8')).toBe(original);
    expect(readFileSync(`${statePath}.emergency-partial.${transactionId}`, 'utf8')).toBe(partial);
    expect(existsSync(quarantinePath)).toBe(false);
    expect(existsSync(journalPath)).toBe(false);
  });

  it('restores the original when the primary is empty', () => {
    const { statePath, original, transactionId } = interruptedPublish('');

    expect(recoverEmergencyStateFile(statePath)).toBe(true);
    expect(readFileSync(statePath, 'utf8')).toBe(original);
    expect(readFileSync(`${statePath}.emergency-partial.${transactionId}`, 'utf8')).toBe('');
  });

  it('keeps a complete newer primary untouched and discards only this transaction', () => {
    const newer = JSON.stringify({ run: 'replacement', untouched: true });
    const { statePath, transactionId, quarantinePath, journalPath } = interruptedPublish(newer);

    expect(recoverEmergencyStateFile(statePath)).toBe(true);
    expect(readFileSync(statePath, 'utf8')).toBe(newer);
    expect(existsSync(`${statePath}.emergency-partial.${transactionId}`)).toBe(false);
    expect(existsSync(quarantinePath)).toBe(false);
    expect(existsSync(journalPath)).toBe(false);
  });

  it('keeps a newer primary that is shorter than the payload but is not its prefix', () => {
    const newer = JSON.stringify({ x: 1 });
    const { statePath, transactionId, quarantinePath, journalPath, intended } = interruptedPublish(newer);
    expect(newer.length).toBeLessThan(intended.length);

    expect(recoverEmergencyStateFile(statePath)).toBe(true);
    expect(readFileSync(statePath, 'utf8')).toBe(newer);
    expect(existsSync(`${statePath}.emergency-partial.${transactionId}`)).toBe(false);
    expect(existsSync(quarantinePath)).toBe(false);
    expect(existsSync(journalPath)).toBe(false);
  });

  it('keeps a newer primary when the payload is missing, since no prefix can be verified', () => {
    const newer = '{"run":"ne';
    const { statePath, transactionId, quarantinePath, intended } = interruptedPublish(newer);
    rmSync(`${quarantinePath}.payload`);
    expect(intended.length).toBeGreaterThan(newer.length);

    recoverEmergencyStateFile(statePath);
    expect(readFileSync(statePath, 'utf8')).toBe(newer);
    expect(existsSync(`${statePath}.emergency-partial.${transactionId}`)).toBe(false);
  });
});

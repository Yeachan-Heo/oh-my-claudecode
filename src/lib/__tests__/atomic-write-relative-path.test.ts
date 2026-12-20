import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const atomicWriteUrl = pathToFileURL(join(__dirname, '..', '..', '..', 'scripts', 'lib', 'atomic-write.mjs')).href;

// A one-segment path such as "state.json" has dirname "." and must still name
// its own temp files; the probe runs with the fixture as its working directory.
function runInDirectory(directory: string, script: string): string {
  return execFileSync(process.execPath, ['--input-type=module', '-e', script, atomicWriteUrl], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test' },
  });
}

describe('emergency recovery with a one-segment relative path', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses recovery while an unattributable recovery claim temp is present', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-relative-claim-'));
    directories.push(directory);
    writeFileSync(join(directory, 'state.json'), '{"sessionId":"s"}\n');
    const claimTemp = join(directory, 'state.json.emergency-recovery.claim.1234.deadstart.aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.tmp');
    writeFileSync(claimTemp, '{}');
    const script = `
      const { recoverEmergencyStateFile } = await import(process.argv[1]);
      process.stdout.write(JSON.stringify(recoverEmergencyStateFile('state.json', { authorizeState: () => true })));
    `;

    expect(JSON.parse(runInDirectory(directory, script))).toBe(false);
    expect(existsSync(claimTemp)).toBe(true);
  });

  it('unlinks a stale journal temp of a dead owner', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-relative-journal-'));
    directories.push(directory);
    writeFileSync(join(directory, 'state.json'), '{"sessionId":"s"}\n');
    const staleJournal = join(directory, 'state.json.emergency-journal.json.999999.1.aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.tmp');
    writeFileSync(staleJournal, '{"stale":true}');
    const script = `
      const { recoverEmergencyStateFile } = await import(process.argv[1]);
      process.stdout.write(JSON.stringify(recoverEmergencyStateFile('state.json')));
    `;

    expect(JSON.parse(runInDirectory(directory, script))).toBe(true);
    expect(existsSync(staleJournal)).toBe(false);
  });
});

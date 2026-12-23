import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const atomicWriteUrl = pathToFileURL(join(__dirname, '..', '..', '..', 'scripts', 'lib', 'atomic-write.mjs')).href;
const UUID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

// Recovery runs in a child process whose working directory holds the fixture.
// The relative path "state.json" has dirname "." and must name its own temp files,
// as the absolute path of the same file does (the control).
function recover(directory: string, filePath: string, authorize: boolean): boolean {
  const script = `
    const { recoverEmergencyStateFile } = await import(process.argv[1]);
    const options = process.argv[3] === 'authorize' ? { authorizeState: () => true } : undefined;
    process.stdout.write(JSON.stringify(recoverEmergencyStateFile(process.argv[2], options)));
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script, atomicWriteUrl, filePath, authorize ? 'authorize' : 'plain'], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test' },
  });
  return JSON.parse(output);
}

describe('emergency recovery with a one-segment relative path', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // The pid of a child that has already exited: processStartIdentity reports it as absent.
  const exitedPid = (): number => spawnSync(process.execPath, ['-e', '']).pid;

  function fixture(prefix: string): string {
    const directory = mkdtempSync(join(tmpdir(), prefix));
    directories.push(directory);
    writeFileSync(join(directory, 'state.json'), '{"sessionId":"s"}\n');
    return directory;
  }

  function writeClaimTemp(directory: string): string {
    const pid = exitedPid();
    const path = join(directory, `state.json.emergency-recovery.claim.${pid}.deadstart.${UUID}.tmp`);
    writeFileSync(path, JSON.stringify({ version: 1, pid, processStart: 'deadstart', createdAt: new Date().toISOString(), nonce: UUID }));
    return path;
  }

  function writeJournalTemp(directory: string): string {
    const path = join(directory, `state.json.emergency-journal.json.${exitedPid()}.1.${UUID}.tmp`);
    writeFileSync(path, '{"stale":true}');
    return path;
  }

  it.skipIf(process.platform !== 'linux')('refuses recovery of a relative path while an unattributable claim temp is present', () => {
    const directory = fixture('atomic-write-relative-claim-');
    const claimTemp = writeClaimTemp(directory);

    expect(recover(directory, 'state.json', true)).toBe(false);
    expect(existsSync(claimTemp)).toBe(true);
  });

  it.skipIf(process.platform !== 'linux')('control: the absolute path refuses the same claim temp', () => {
    const directory = fixture('atomic-write-absolute-claim-');
    const claimTemp = writeClaimTemp(directory);

    expect(recover(directory, join(directory, 'state.json'), true)).toBe(false);
    expect(existsSync(claimTemp)).toBe(true);
  });

  it.skipIf(process.platform !== 'linux')('unlinks a stale journal temp of a dead owner for a relative path', () => {
    const directory = fixture('atomic-write-relative-journal-');
    const staleJournal = writeJournalTemp(directory);

    expect(recover(directory, 'state.json', false)).toBe(true);
    expect(existsSync(staleJournal)).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('control: the absolute path unlinks the same stale journal temp', () => {
    const directory = fixture('atomic-write-absolute-journal-');
    const staleJournal = writeJournalTemp(directory);

    expect(recover(directory, join(directory, 'state.json'), false)).toBe(true);
    expect(existsSync(staleJournal)).toBe(false);
  });
});

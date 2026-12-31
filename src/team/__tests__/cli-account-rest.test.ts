import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { tmpdir } from 'os';
import { join } from 'path';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { readRestingAccounts, restCliAccount } from '../cli-account-rest.js';

const NOW = Date.parse('2026-12-31T02:00:00.000Z');
const HOUR = 60 * 60_000;
const DIR = '/home/me/.codex-2';

let home: string;
let savedOmcHome: string | undefined;

function writeAccountsFile(content: string): void {
  const file = getGlobalOmcStatePath('team-cli-accounts.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'omc-cli-account-rest-'));
  savedOmcHome = process.env.OMC_HOME;
  process.env.OMC_HOME = home;
});

afterEach(() => {
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(home, { recursive: true, force: true });
});

describe('restCliAccount', () => {
  it('rests an account for 60 minutes when the reset time is unknown', async () => {
    await restCliAccount('codex', DIR, null, NOW);

    expect(readRestingAccounts(NOW)).toEqual([
      {
        provider: 'codex',
        dir: DIR,
        until: new Date(NOW + HOUR).toISOString(),
        reset_known: false,
        at: new Date(NOW).toISOString(),
      },
    ]);
  });

  it('rests an account until a known reset time', async () => {
    const reset = '2026-12-31T03:00:00.000Z';
    await restCliAccount('codex', DIR, reset, NOW);

    expect(readRestingAccounts(NOW)).toEqual([
      expect.objectContaining({ provider: 'codex', dir: DIR, until: reset, reset_known: true }),
    ]);
  });

  it('keeps the later end when two writes disagree, in either order', async () => {
    const early = '2026-12-31T02:30:00.000Z';
    const late = '2026-12-31T04:00:00.000Z';

    await restCliAccount('codex', DIR, late, NOW);
    await restCliAccount('codex', DIR, early, NOW);
    expect(readRestingAccounts(NOW)).toEqual([expect.objectContaining({ until: late })]);

    await restCliAccount('codex', DIR, early, NOW);
    await restCliAccount('codex', DIR, late, NOW);
    expect(readRestingAccounts(NOW)).toEqual([expect.objectContaining({ until: late })]);
  });

  it('keeps the later end when an unknown reset (60 minutes) is written after a known earlier one', async () => {
    await restCliAccount('codex', DIR, '2026-12-31T02:10:00.000Z', NOW);
    await restCliAccount('codex', DIR, null, NOW);

    expect(readRestingAccounts(NOW)).toEqual([
      expect.objectContaining({ until: new Date(NOW + HOUR).toISOString(), reset_known: false }),
    ]);
  });

  it('keeps a directory with a colon, as a Windows path has', async () => {
    const winDir = 'C:\\Users\\me\\.codex-2';
    await restCliAccount('codex', winDir, null, NOW);

    expect(readRestingAccounts(NOW)).toEqual([expect.objectContaining({ provider: 'codex', dir: winDir })]);
  });

  it('refuses a provider that holds a colon, since the key would be ambiguous', async () => {
    await expect(restCliAccount('co:dex', DIR, null, NOW)).rejects.toThrow('invalid provider');
  });

  it.skipIf(process.platform === 'win32')('writes the file with mode 0600', async () => {
    await restCliAccount('codex', DIR, null, NOW);

    expect(statSync(getGlobalOmcStatePath('team-cli-accounts.json')).mode & 0o777).toBe(0o600);
  });
});

describe('readRestingAccounts', () => {
  it('leaves out an account whose rest has ended', () => {
    const record = { reset_known: true, at: '2026-12-31T00:00:00.000Z' };
    writeAccountsFile(JSON.stringify({
      schema_version: 1,
      resting: {
        [`codex:${DIR}`]: { ...record, until: '2026-12-31T01:00:00.000Z' },
        'codex:/home/me/.codex-3': { ...record, until: '2026-12-31T03:00:00.000Z' },
      },
    }));

    expect(readRestingAccounts(NOW).map((account) => account.dir)).toEqual(['/home/me/.codex-3']);
  });

  it('reads as no accounts when the file is corrupt', () => {
    writeAccountsFile('{"schema_version":1,');
    expect(readRestingAccounts(NOW)).toEqual([]);
  });

  it('reads as no accounts for a file of another schema version', () => {
    writeAccountsFile(
      JSON.stringify({ schema_version: 2, resting: { [`codex:${DIR}`]: { until: '2026-12-31T03:00:00.000Z', reset_known: true, at: '2026-12-31T02:00:00.000Z' } } }),
    );
    expect(readRestingAccounts(NOW)).toEqual([]);
  });

  it('skips an entry that is not a complete record and keeps the others', () => {
    writeAccountsFile(
      JSON.stringify({
        schema_version: 1,
        resting: {
          [`codex:${DIR}`]: { until: 'soon', reset_known: true, at: '2026-12-31T02:00:00.000Z' },
          'codex-without-colon': { until: '2026-12-31T03:00:00.000Z', reset_known: true, at: '2026-12-31T02:00:00.000Z' },
          'codex:/home/me/.codex-3': { until: '2026-12-31T03:00:00.000Z', reset_known: true, at: '2026-12-31T02:00:00.000Z' },
        },
      }),
    );
    expect(readRestingAccounts(NOW).map((account) => account.dir)).toEqual(['/home/me/.codex-3']);
  });
});

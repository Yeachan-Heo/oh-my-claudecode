import { describe, test, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCommand, STEP1 } from './helpers/omc-doctor-cache-fixture.js';

// An npm install (npm i -g oh-my-claude-sisyphus, then omc setup) records its version in <configDir>/.omc-version.json.
const run = (record?: string, cached?: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'omc-doctor-npm-installed-'));
  try {
    mkdirSync(path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', cached ?? ''), { recursive: true });
    if (record !== undefined) writeFileSync(path.join(dir, '.omc-version.json'), record);
    const result = runCommand(STEP1, dir, { timeout: 20_000 });
    expect(result.status).toBe(0);
    return result.stdout.replaceAll(dir + path.sep, '<config>/');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const record = (version: unknown) => JSON.stringify({ version });
const npm = (installed: string, ...notes: string[]) => ['Channel: npm', `Installed: ${installed}`, ...notes, 'Updater: omc update', ''].join('\n');

describe('omc-doctor step1: the installed version of an npm install', () => {
  test('the version in .omc-version.json is installed, without a leading v', () => {
    expect(run(record('v5.8.10'))).toBe(npm('5.8.10'));
  });

  // omc update rewrites the record every time, so a higher cached version beside it is a leftover of an earlier
  // marketplace install and must not hide an outdated npm install.
  test('the record decides over the cache, which answers only without a record', () => {
    expect(run(record('5.8.10'), '5.9.0')).toBe(npm('5.8.10'));
    expect(run(record('5.9.1'), '5.9.0')).toBe(npm('5.9.1'));
    expect(run(undefined, '5.9.0')).toBe(npm('5.9.0'));
  });

  test('a record whose version cannot be read means an install of unknown version, even beside a cached version', () => {
    const note = 'Note: the install record <config>/.omc-version.json cannot be read, so its version is unknown';
    for (const text of ['not json', '﻿' + record('5.8.10'), record(5), record('latest'), '{}', 'null']) {
      expect({ text, out: run(text) }).toEqual({ text, out: npm('(unknown)', note) });
    }
    expect(run('not json', '5.9.0')).toBe(npm('(unknown)', note));
  });

  test('with neither a record nor a cached version nothing is installed', () => {
    expect(run()).toBe(npm('(none)'));
  });
});

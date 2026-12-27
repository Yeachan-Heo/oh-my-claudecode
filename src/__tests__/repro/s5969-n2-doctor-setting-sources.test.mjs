/* global process, URL */
// Reproduces D04835. provider-task doctor starts `claude -p` without `--setting-sources user`, so the hooks and the project
// settings of the directory the doctor runs in are loaded with the provider token in the child environment. Correct
// behaviour: the smoke test starts claude with `--setting-sources user`, as the worker does. The fake claude only records
// its argv (a temporary directory, no network, no real claude, no key outside the fixture).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile } from '../provider/_helpers.mjs';

const TASK = fileURLToPath(new URL('../../../scripts/provider/provider-task.cjs', import.meta.url));

describe.skipIf(process.platform === 'win32')('D04835 provider-task doctor starts claude with the user settings source', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('repro-s5969-n2-doctor-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  it('[D04835] the doctor smoke test passes --setting-sources user to claude', () => {
    const dir = join(tmp.dir, 'doctor');
    const { env } = writeProfile(dir);
    const home = join(dir, 'home');
    const bin = join(dir, 'bin');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const argvFile = join(dir, 'argv.json');
    const claude = join(bin, 'claude-fake.cjs');
    const fake = [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));`,
      "process.stdout.write(JSON.stringify({ result: 'ok', modelUsage: {} }) + '\\n');",
    ].join('\n') + '\n';
    writeFileSync(claude, fake, { mode: 0o755 });
    chmodSync(claude, 0o755);

    spawnSync(process.execPath, [TASK, 'doctor'], {
      encoding: 'utf8',
      env: { ...env, HOME: home, OMC_PROVIDER_CLAUDE_BIN: claude },
      timeout: 60000,
    });

    expect(existsSync(argvFile), 'the doctor did not start claude').toBe(true);
    const argv = JSON.parse(readFileSync(argvFile, 'utf8'));
    const at = argv.indexOf('--setting-sources');
    expect(at, `argv has no --setting-sources: ${argv.join(' ')}`).toBeGreaterThan(-1);
    expect(argv[at + 1]).toBe('user');
  }, 90000);
});

/* global process, URL */
// Reproduces the Windows PATH defect of scripts/provider/lib/settings.cjs (resolveClaudeBinary): PATH is split on ":" only
// (Windows separates with ";" and a drive letter contains ":"), and the claude file is searched without .exe and .cmd.
// Windows only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp } from '../provider/_helpers.mjs';

const require = createRequire(import.meta.url);
const { resolveClaudeBinary } = require(fileURLToPath(new URL('../../../scripts/provider/lib/settings.cjs', import.meta.url)));

describe.runIf(process.platform === 'win32')('provider claude binary search on Windows', () => {
  let tmp;
  beforeAll(() => { tmp = makeTmp('s5968-win32-path-'); });
  afterAll(() => tmp.cleanup());

  it('[D04666] [D04700] [D04859] [D169-N1] [D04571] claude.exe in a PATH directory is found when PATH is ";"-separated and contains drive letters', () => {
    const bin = join(tmp.dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'claude.exe'), 'not a real claude\n');
    const env = { PATH: `${bin};C:\\Windows\\System32`, HOME: tmp.home, CLAUDE_CONFIG_DIR: join(tmp.dir, 'claude-config') };
    expect(resolveClaudeBinary({}, env, null)).toBe(join(bin, 'claude.exe'));
  });
});

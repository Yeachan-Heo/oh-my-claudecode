/**
 * Lint: the meeting libraries are not installed by default.
 *
 * They are loaded only with OMC_MEETINGS=1 and OMC_DISCORD_VOICE=1 (or when a browser meeting opens), so npm must not
 * install them for every user. They stay in devDependencies so that tsc resolves their types and the tests run.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PACKAGE_JSON = join(import.meta.dirname, '../../package.json');
const MEETING_LIBS = ['@discordjs/rest', '@discordjs/voice', '@discordjs/ws', 'opusscript', 'playwright'];

type PackageJson = Record<string, Record<string, string> | undefined>;

describe('meeting libraries are not part of the default install', () => {
  const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf-8')) as PackageJson;

  it('keeps them out of dependencies and optionalDependencies', () => {
    for (const name of MEETING_LIBS) {
      expect(pkg.dependencies?.[name], `${name} in dependencies`).toBeUndefined();
      expect(pkg.optionalDependencies?.[name], `${name} in optionalDependencies`).toBeUndefined();
    }
  });

  it('leaves them external in the CLI bundle', () => {
    const buildCli = readFileSync(join(import.meta.dirname, '../../scripts/build-cli.mjs'), 'utf-8');
    const external = buildCli.slice(buildCli.indexOf('const sharedExternal'), buildCli.indexOf('const cliConfig'));
    for (const name of MEETING_LIBS) {
      expect(external, `${name} in sharedExternal`).toContain(`'${name}'`);
    }
  });

  it('keeps them in devDependencies', () => {
    for (const name of MEETING_LIBS) {
      expect(pkg.devDependencies?.[name], `${name} in devDependencies`).toBeDefined();
    }
  });
});

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sandbox, type Sandbox } from './helpers.js';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const BUILD_CLI = join(REPO, 'scripts', 'build-cli.mjs');
const BUILD_TIMEOUT = 120_000;

// The bundle is built from the current sources into <tmp>/bridge/cli.cjs under a directory at the repo root, so the
// packages kept external resolve as they do for the shipped bundle. The package root of a bundle is the parent of bridge/,
// and it holds the agent prompts (agents/) and the principles skill (skills/principles/): copies of the repo's are put
// there. The committed bridge/cli.cjs is not used: a stale or unbuilt bundle must not pass or fail this test.
let buildDir: string;
let bundle: string;

let box: Sandbox & { restore: () => void };

beforeAll(() => {
  buildDir = mkdtempSync(join(REPO, 'tuner-bundle-'));
  mkdirSync(join(buildDir, 'bridge'));
  cpSync(join(REPO, 'agents'), join(buildDir, 'agents'), { recursive: true });
  mkdirSync(join(buildDir, 'skills'));
  cpSync(join(REPO, 'skills', 'principles'), join(buildDir, 'skills', 'principles'), { recursive: true });
  bundle = join(buildDir, 'bridge', 'cli.cjs');
  execFileSync(process.execPath, [BUILD_CLI, bundle], { cwd: REPO, stdio: 'pipe', timeout: BUILD_TIMEOUT });
}, BUILD_TIMEOUT);

afterAll(() => {
  rmSync(buildDir, { recursive: true, force: true });
});

beforeEach(() => {
  box = sandbox();
});

afterEach(() => {
  box.restore();
});

describe('bundled CLI', () => {
  it('loads the tuner module from a bundle built from the sources and answers `tune status`', () => {
    const result = spawnSync(process.execPath, [bundle, 'tune', 'status'], {
      cwd: box.project,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
      killSignal: 'SIGKILL',
    });

    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('tuner: off');
  }, 30_000);
});

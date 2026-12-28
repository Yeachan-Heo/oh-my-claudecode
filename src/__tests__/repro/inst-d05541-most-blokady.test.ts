import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { provisionStandaloneStateLockBridge } from '../../installer/index.js';

// Reproduces D05541 on origin/dev. Each `it` asserts the correct behaviour.
// The bridge is written by the standalone installer (provisionStandaloneStateLockBridge)
// and imported from disk. The fixture package is a copy of the real state-lock helper.

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const REPO_PACKAGE = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { name: string; version: string };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-repro-d05541-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function makePackage(packageDir: string, version: string): void {
  mkdirSync(join(packageDir, 'scripts', 'lib'), { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: REPO_PACKAGE.name, version }));
  for (const file of ['state-lock.mjs', 'regular-file.mjs']) {
    cpSync(join(REPO_ROOT, 'scripts', 'lib', file), join(packageDir, 'scripts', 'lib', file));
  }
}

describe('[D05541] standalone state-lock bridge after an npm update', () => {
  it('loads the helper right after the bridge is provisioned (control)', async () => {
    const packageDir = join(root, 'npm', 'node_modules', REPO_PACKAGE.name);
    makePackage(packageDir, REPO_PACKAGE.version);
    const bridgePath = join(root, 'hooks', 'state-lock-bridge.mjs');

    provisionStandaloneStateLockBridge(packageDir, bridgePath);
    expect(existsSync(bridgePath)).toBe(true);

    const bridge = await import(pathToFileURL(bridgePath).href);
    expect(bridge.acquireStateFileLockSync).toBeTypeOf('function');
  });

  it('keeps the bridge loadable after npm replaces the package with a newer version in place', async () => {
    const packageDir = join(root, 'npm', 'node_modules', REPO_PACKAGE.name);
    makePackage(packageDir, REPO_PACKAGE.version);
    const bridgePath = join(root, 'hooks', 'state-lock-bridge.mjs');
    provisionStandaloneStateLockBridge(packageDir, bridgePath);

    // `npm i -g oh-my-claude-sisyphus` rewrites the same package directory with a new version.
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: REPO_PACKAGE.name, version: `${REPO_PACKAGE.version}-npm-update` }));

    const bridge = await import(pathToFileURL(bridgePath).href);
    expect(bridge.acquireStateFileLockSync).toBeTypeOf('function');
    expect(bridge.isStateFileLockingSupported).toBeTypeOf('function');
  });
});

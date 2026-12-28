/**
 * The feature-panel adapters find the package files from the package root (getRuntimePackageRoot). Two locations are checked:
 * the source tree (run by vitest) and a bundle in bridge/. The bundle is built here from the adapters with the external list of
 * scripts/build-cli.mjs, so the test does not need `npm run build`.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import * as esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browserLauncherPath } from '../adapters/browser.js';
import { omcBinPath } from '../adapters/command.js';
import { hudSetupPath, settingsMergePath } from '../adapters/local.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const ADAPTERS = resolve(import.meta.dirname, '../adapters');

// The package files the adapters run. The bundle test copies them next to the bundle, so each path can be checked to exist.
const PACKAGE_FILES = [
  join('scripts', 'browser-mcp.mjs'),
  join('bin', 'oh-my-claudecode.js'),
  join('scripts', 'hud-setup.mjs'),
  join('scripts', 'settings-merge.mjs'),
];

// Same as `external` in scripts/build-cli.mjs: these packages are required at run time, not bundled.
const BUILD_EXTERNAL = [
  '@ast-grep/napi', 'better-sqlite3', 'jsonc-parser', '@anthropic-ai/claude-agent-sdk',
  '@discordjs/rest', '@discordjs/voice', '@discordjs/ws', 'opusscript', 'playwright',
];

// Runs in a child process before any adapter is loaded. It records every fs *Sync call and every child_process start.
const HARNESS = `
const fs = require('node:fs');
const childProcess = require('node:child_process');
const events = [];
for (const name of Object.keys(fs)) {
  const original = fs[name];
  if (typeof original !== 'function' || !name.endsWith('Sync')) continue;
  fs[name] = function (...args) {
    events.push({ module: 'fs', name, path: String(args[0]) });
    return original.apply(this, args);
  };
}
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[name] = function () {
    events.push({ module: 'child_process', name, path: '' });
    throw new Error('child process started: ' + name);
  };
}
const probe = require(process.argv[2]);
const afterImport = events.splice(0);
const paths = {
  browser: probe.browser.browserLauncherPath(),
  bin: probe.command.omcBinPath(),
  hud: probe.local.hudSetupPath(),
  settings: probe.local.settingsMergePath(),
};
process.stdout.write(JSON.stringify({ afterImport, paths }));
`;

interface Event {
  module: string;
  name: string;
  path: string;
}

interface Probe {
  afterImport: Event[];
  paths: Record<'browser' | 'bin' | 'hud' | 'settings', string>;
}

// Calls that only inspect a path. Any other fs *Sync call during import (writes, opens) fails the test.
const INSPECT_ONLY = new Set(['existsSync', 'statSync', 'lstatSync', 'accessSync', 'realpathSync']);
// Calls that return file content. Only the bundle, the install's package.json and the files of the BUILD_EXTERNAL packages in the
// repo's node_modules may be read: those packages are external to the bundle, so Node reads them from node_modules when it loads it.
const CONTENT_READS = new Set(['readFileSync', 'readdirSync']);

describe('feature-panel adapter paths', () => {
  describe('source tree', () => {
    it('points at package files that exist', () => {
      expect(browserLauncherPath()).toBe(join(REPO_ROOT, 'scripts', 'browser-mcp.mjs'));
      expect(omcBinPath()).toBe(join(REPO_ROOT, 'bin', 'oh-my-claudecode.js'));
      expect(hudSetupPath()).toBe(join(REPO_ROOT, 'scripts', 'hud-setup.mjs'));
      expect(settingsMergePath()).toBe(join(REPO_ROOT, 'scripts', 'settings-merge.mjs'));
      for (const path of [browserLauncherPath(), omcBinPath(), hudSetupPath(), settingsMergePath()]) {
        expect(existsSync(path)).toBe(true);
      }
    });
  });

  describe('bundle in bridge/', () => {
    let dir: string | undefined;
    let pkg = '';
    let bundle = '';
    let probe: Probe;

    beforeAll(async () => {
      // Node loads the bundle by its real path, and the installer builds paths from that, so the test uses real paths too.
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-adapter-paths-')));
      pkg = join(dir, 'pkg');
      bundle = join(pkg, 'bridge', 'cli-probe.cjs');
      mkdirSync(join(pkg, 'bridge'), { recursive: true });
      writeFileSync(join(pkg, 'package.json'), '{"name":"oh-my-claudecode","version":"0.0.0"}\n');
      for (const rel of PACKAGE_FILES) {
        mkdirSync(join(pkg, dirname(rel)), { recursive: true });
        copyFileSync(join(REPO_ROOT, rel), join(pkg, rel));
      }

      // Imports every adapter file, so the probe covers everything the CLI loads for the feature panel.
      const entry = join(dir, 'entry.ts');
      writeFileSync(entry, [
        `export * as browser from ${JSON.stringify(join(ADAPTERS, 'browser.ts'))};`,
        `export * as command from ${JSON.stringify(join(ADAPTERS, 'command.ts'))};`,
        `export * as local from ${JSON.stringify(join(ADAPTERS, 'local.ts'))};`,
        `export * as policies from ${JSON.stringify(join(ADAPTERS, 'policies.ts'))};`,
        `export * as servers from ${JSON.stringify(join(ADAPTERS, 'servers.ts'))};`,
        `export * as index from ${JSON.stringify(join(ADAPTERS, 'index.ts'))};`,
        '',
      ].join('\n'));

      await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        platform: 'node',
        target: 'node18',
        format: 'cjs',
        outfile: bundle,
        logLevel: 'silent',
        banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename);' },
        define: { 'import.meta.url': 'importMetaUrl' },
        external: BUILD_EXTERNAL,
      });

      const harness = join(dir, 'harness.cjs');
      writeFileSync(harness, HARNESS);
      const run = spawnSync(process.execPath, [harness, bundle], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 120_000,
        env: { ...process.env, NODE_PATH: join(REPO_ROOT, 'node_modules') },
      });
      if (run.status !== 0) throw new Error(`probe exited with ${run.status}: ${run.stderr}`);
      probe = JSON.parse(run.stdout) as Probe;
    }, 180_000);

    afterAll(() => {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    });

    it('resolves the package files from the package root above bridge/', () => {
      expect(probe.paths).toEqual({
        browser: join(pkg, 'scripts', 'browser-mcp.mjs'),
        bin: join(pkg, 'bin', 'oh-my-claudecode.js'),
        hud: join(pkg, 'scripts', 'hud-setup.mjs'),
        settings: join(pkg, 'scripts', 'settings-merge.mjs'),
      });
      for (const path of Object.values(probe.paths)) expect(existsSync(path)).toBe(true);
    });

    it('starts no child process and writes nothing when the adapters are imported', () => {
      expect(probe.afterImport.filter((event) => event.module === 'child_process')).toEqual([]);
      expect(probe.afterImport.filter((event) => !INSPECT_ONLY.has(event.name) && !CONTENT_READS.has(event.name))).toEqual([]);
    });

    it('reads no file except the bundle, the package.json of the install and the files of the external packages', () => {
      const reads = probe.afterImport.filter((event) => CONTENT_READS.has(event.name));
      const externalDirs = BUILD_EXTERNAL.map((name) => join(REPO_ROOT, 'node_modules', name) + sep);
      const unexpected = reads.filter(
        (event) =>
          event.path !== bundle &&
          event.path !== join(pkg, 'package.json') &&
          !externalDirs.some((dir) => event.path.startsWith(dir)),
      );
      expect(unexpected).toEqual([]);
    });
  });
});

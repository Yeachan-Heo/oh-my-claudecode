#!/usr/bin/env node
/**
 * Build script for the shared LSP daemon bundle.
 * Bundles src/tools/lsp/daemon/entry.ts into bridge/lsp-daemon.cjs. bridge/ is gitignored, but `plugin:shipping:stage`
 * (scripts/plugin-shipping-surface.mjs) force-adds the runtime closure, which includes this bundle, into the release commit.
 * The preamble mirrors scripts/build-mcp-server.mjs so native packages resolve the same way.
 */

import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';
import { dirname } from 'path';

// The output path is an argument so a test can build into a scratch location; the default is the path the runtime reads.
const outfile = process.argv[2] ?? 'bridge/lsp-daemon.cjs';

await mkdir(dirname(outfile), { recursive: true });

const banner = `
if (process.platform === 'win32') {
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase() === 'NODEFAULTCURRENTDIRECTORYINEXEPATH') delete process.env[key];
  }
  process.env.NoDefaultCurrentDirectoryInExePath = '1';
}

const importMetaUrl = require("url").pathToFileURL(__filename);

// Resolve global npm modules for native package imports
try {
  var _cp = require('child_process');
  var _Module = require('module');
  var _globalRoot = _cp.execSync('npm root -g', { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
  if (_globalRoot) {
    var _sep = process.platform === 'win32' ? ';' : ':';
    process.env.NODE_PATH = _globalRoot + (process.env.NODE_PATH ? _sep + process.env.NODE_PATH : '');
    _Module._initPaths();
  }
} catch (_e) { /* npm not available - native modules will gracefully degrade */ }
`;

await esbuild.build({
  entryPoints: ['src/tools/lsp/daemon/entry.ts'],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile,
  banner: { js: banner },
  define: {
    'import.meta.url': 'importMetaUrl',
  },
  // Prefer ESM entry points so UMD packages get properly bundled
  mainFields: ['module', 'main'],
  external: ['@ast-grep/napi', 'better-sqlite3'],
});

console.error(`Built ${outfile}`);

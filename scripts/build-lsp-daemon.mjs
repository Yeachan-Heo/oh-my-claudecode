#!/usr/bin/env node
/**
 * Build script for the shared LSP daemon bundle.
 * Bundles src/tools/lsp/daemon/entry.ts into bridge/lsp-daemon.cjs (bridge/ is not committed).
 * The preamble mirrors scripts/build-mcp-server.mjs so native packages resolve the same way.
 */

import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';

const outfile = 'bridge/lsp-daemon.cjs';

await mkdir('bridge', { recursive: true });

const banner = `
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

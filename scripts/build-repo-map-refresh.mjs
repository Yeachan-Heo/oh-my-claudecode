#!/usr/bin/env node
/**
 * Build script for the repo map refresh child: bridge/repo-map-refresh.cjs.
 * Bundles src/tools/repo-map-refresh.ts with zod inlined. @ast-grep/napi stays external and is resolved at run time by the
 * same banner as bridge/mcp-server.cjs (the global npm root joins NODE_PATH), so the plugin cache can find it.
 */

import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';

// Output to bridge/. bridge/ is gitignored, but `plugin:shipping:stage` (scripts/plugin-shipping-surface.mjs)
// force-adds the runtime closure, which includes this bundle, into the release commit.
const outfile = 'bridge/repo-map-refresh.cjs';

await mkdir('bridge', { recursive: true });

// Same preamble as build-mcp-server.mjs: resolve global npm modules so the externalized native package can be found.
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

const buildConfig = {
  entryPoints: ['src/tools/repo-map-refresh.ts'],
  bundle: true,
  preserveSymlinks: true,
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
  external: ['@ast-grep/napi'],
};

await esbuild.build(buildConfig);
console.error(`Built ${outfile}`);

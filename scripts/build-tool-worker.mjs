#!/usr/bin/env node
/* global console */
/**
 * Build script for the tool worker bundle (bridge/tool-worker.cjs). The worker runs tool tasks off the MCP server's
 * thread, so that a slow task can be stopped by its time limit (see src/tools/run-in-worker.ts).
 */

import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';

// Output to bridge/ directory (not gitignored), next to the other plugin bundles.
const outfile = 'bridge/tool-worker.cjs';

await mkdir('bridge', { recursive: true });

await esbuild.build({
  entryPoints: ['src/tools/worker/entry.ts'],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile,
  metafile: true,
  legalComments: 'eof',
  // Built into Node 22.13 and later; loaded at run time by the SQLite task, never bundled.
  external: ['node:sqlite'],
  // The SQLite task resolves better-sqlite3 next to this bundle, so import.meta.url must name the bundle file.
  banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename).href;' },
  define: { 'import.meta.url': 'importMetaUrl' },
});
console.error(`Built ${outfile}`);

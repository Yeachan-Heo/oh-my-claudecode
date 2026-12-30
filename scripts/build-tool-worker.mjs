#!/usr/bin/env node
/* global console */
/**
 * Build script for the tool worker bundle (bridge/tool-worker.cjs). The worker runs tool tasks off the MCP server's
 * thread, so that a slow task can be stopped by its time limit (see src/tools/run-in-worker.ts).
 */

import * as esbuild from 'esbuild';
import { mkdir, rename } from 'fs/promises';
import { dirname, join } from 'path';

// Output to bridge/ directory (not gitignored), next to the other plugin bundles. A path given as the first argument
// replaces it: the jq tests build the worker into a temporary directory so that the tracked bridge file is not rewritten.
const outfile = process.argv[2] ?? 'bridge/tool-worker.cjs';
// esbuild truncates its outfile before it writes. A run that reads the bundle meanwhile would load half of it, so the bundle
// is written to a per-process file and renamed over the output, which replaces it in one step. With the default outfile the
// per-process file goes to .tmp at the repo root, off bridge/. With an outfile given as an argument it stays beside the
// outfile, because that directory may be on another disk and the rename would then fail.
const tempDir = process.argv[2] === undefined ? '.tmp' : dirname(outfile);
const tempFile = join(tempDir, `.tool-worker.${process.pid}.tmp.cjs`);

await mkdir(tempDir, { recursive: true });
await mkdir(dirname(outfile), { recursive: true });

await esbuild.build({
  entryPoints: ['src/tools/worker/entry.ts'],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  // The native ast-grep runtime is loaded at run time from node_modules, as in bridge/mcp-server.cjs. Built into Node 22.16
  // and later, node:sqlite is loaded at run time by the SQLite task, never bundled.
  external: ['@ast-grep/napi', 'node:sqlite'],
  outfile: tempFile,
  metafile: true,
  legalComments: 'eof',
  // The SQLite task resolves better-sqlite3 next to this bundle, so import.meta.url must name the bundle file.
  banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename).href;' },
  define: { 'import.meta.url': 'importMetaUrl' },
});
await rename(tempFile, outfile);
console.error(`Built ${outfile}`);

#!/usr/bin/env node
/* global console */
/**
 * Build script for the tool worker bundle (bridge/tool-worker.cjs). The worker runs tool tasks off the MCP server's
 * thread, so that a slow task can be stopped by its time limit (see src/tools/run-in-worker.ts).
 */

import * as esbuild from 'esbuild';
import { mkdir, rename } from 'fs/promises';

// Output to bridge/ directory (not gitignored), next to the other plugin bundles.
const outfile = 'bridge/tool-worker.cjs';
// esbuild truncates its outfile before it writes. A run that reads the bundle meanwhile would load half of it, so the bundle
// is written to a per-process file and renamed over the output, which replaces it in one step.
const tempFile = `bridge/.tool-worker.${process.pid}.tmp.cjs`;

await mkdir('bridge', { recursive: true });

await esbuild.build({
  entryPoints: ['src/tools/worker/entry.ts'],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile: tempFile,
  metafile: true,
  legalComments: 'eof',
});
await rename(tempFile, outfile);
console.error(`Built ${outfile}`);

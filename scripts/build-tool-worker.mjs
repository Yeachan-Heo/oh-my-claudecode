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
  // The native ast-grep runtime is loaded at run time from node_modules, as in bridge/mcp-server.cjs.
  external: ['@ast-grep/napi'],
  outfile,
  metafile: true,
  legalComments: 'eof',
});
console.error(`Built ${outfile}`);

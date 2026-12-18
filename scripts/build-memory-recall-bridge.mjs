#!/usr/bin/env node
/**
 * Build script for the memory recall bridge bundle, dist/hooks/memory-recall-bridge.mjs.
 * Bundles src/hooks/memory-recall/bridge.ts as an ES module, so import.meta.url keeps working for the
 * native better-sqlite3 lookup that the wiki index does at run time. scripts/memory-recall.mjs imports it.
 */

import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';
import { dirname } from 'path';

const outfile = 'dist/hooks/memory-recall-bridge.mjs';

await mkdir(dirname(outfile), { recursive: true });

await esbuild.build({
  entryPoints: ['src/hooks/memory-recall/bridge.ts'],
  bundle: true,
  preserveSymlinks: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  outfile,
});
console.error(`Built ${outfile}`);

#!/usr/bin/env node
/**
 * Build script for the memory utility bridge bundle, dist/hooks/memory-utility-bridge.cjs.
 * Bundles src/hooks/memory-utility/bridge.ts as CommonJS, like the memory recall bridge (see build-memory-recall-bridge.mjs).
 * scripts/memory-utility-posttool.mjs and scripts/memory-recall.mjs load the bundle with require().
 */

import * as esbuild from 'esbuild';
import { mkdir, rename } from 'fs/promises';
import { dirname } from 'path';

const outfile = 'dist/hooks/memory-utility-bridge.cjs';
// Written under its own name first and renamed into place, so a hook that loads the bundle during a rebuild never reads half of it.
const partial = `${outfile}.${process.pid}.tmp`;

await mkdir(dirname(outfile), { recursive: true });

await esbuild.build({
  entryPoints: ['src/hooks/memory-utility/bridge.ts'],
  bundle: true,
  preserveSymlinks: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile: partial,
  banner: { js: "const __importMetaUrl = require('url').pathToFileURL(__filename).href;" },
  define: { 'import.meta.url': '__importMetaUrl' },
});
await rename(partial, outfile);
console.error(`Built ${outfile}`);

#!/usr/bin/env node
/**
 * Build script for the memory recall bridge bundle, dist/hooks/memory-recall-bridge.cjs.
 * Bundles src/hooks/memory-recall/bridge.ts as CommonJS, the format of the skill bridge, so the bundled CJS
 * dependencies can require their builtins. import.meta.url is replaced by the bundle's own file URL: the wiki
 * index loads better-sqlite3 with createRequire(import.meta.url) when the module loads.
 * scripts/memory-recall.mjs loads the bundle with require().
 */

import * as esbuild from 'esbuild';
import { mkdir, rename } from 'fs/promises';
import { basename, dirname } from 'path';

const outfile = 'dist/hooks/memory-recall-bridge.cjs';
// Written under its own name first and renamed into place, so a hook that loads the bundle during a rebuild never reads half of it.
// The temporary file lives in .tmp at the repo root, not in dist/hooks: a copy of dist made meanwhile would list a file that is gone a moment later. The rename needs .tmp and dist on one disk.
const partial = `.tmp/${basename(outfile)}.${process.pid}.tmp`;

await mkdir('.tmp', { recursive: true });
await mkdir(dirname(outfile), { recursive: true });

await esbuild.build({
  entryPoints: ['src/hooks/memory-recall/bridge.ts'],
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

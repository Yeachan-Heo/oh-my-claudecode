#!/usr/bin/env node
/**
 * Build script for the memory recall bridge bundle, dist/hooks/memory-recall-bridge.cjs.
 * Bundles src/hooks/memory-recall/bridge.ts as CommonJS, the format of the skill bridge, so the bundled CJS
 * dependencies can require their builtins. import.meta.url is replaced by the bundle's own file URL: the wiki
 * index loads better-sqlite3 with createRequire(import.meta.url) when the module loads.
 * scripts/memory-recall.mjs loads the bundle with require().
 */

import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';
import { dirname } from 'path';

const outfile = 'dist/hooks/memory-recall-bridge.cjs';

await mkdir(dirname(outfile), { recursive: true });

await esbuild.build({
  entryPoints: ['src/hooks/memory-recall/bridge.ts'],
  bundle: true,
  preserveSymlinks: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile,
  banner: { js: "const __importMetaUrl = require('url').pathToFileURL(__filename).href;" },
  define: { 'import.meta.url': '__importMetaUrl' },
});
console.error(`Built ${outfile}`);

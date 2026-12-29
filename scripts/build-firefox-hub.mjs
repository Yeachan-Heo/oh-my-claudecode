#!/usr/bin/env node
/**
 * Build script for the Firefox hub bundle: bridge/firefox-hub.cjs by default, or the path given as the first argument.
 * The bundle carries its own dependencies (ws is inlined), so it runs from a folder without node_modules.
 */

import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';
import { dirname } from 'path';

const outfile = process.argv[2] ?? 'bridge/firefox-hub.cjs';
await mkdir(dirname(outfile), { recursive: true });

await esbuild.build({
  entryPoints: ['scripts/firefox-hub/entry.mjs'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile,
  banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename).href;' },
  define: { 'import.meta.url': 'importMetaUrl' },
});

console.error(`Built ${outfile}`);

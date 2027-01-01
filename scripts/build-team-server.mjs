#!/usr/bin/env node
/**
 * Build script for the Team MCP server bundle.
 * Bundles src/mcp/team-server.ts into bridge/team-mcp.cjs for plugin distribution.
 */

import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';

const outfile = 'bridge/team-mcp.cjs';
await mkdir('bridge', { recursive: true });

const watchMode = process.argv.includes('--watch');

const buildConfig = {
  entryPoints: ['src/mcp/team-server.ts'],
  bundle: true,
  preserveSymlinks: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile,
  // Inject import.meta.url polyfill for CJS format
  banner: {
    js: 'const importMetaUrl = require("url").pathToFileURL(__filename);',
  },
  define: {
    'import.meta.url': 'importMetaUrl',
  },
  external: [
    'fs', 'fs/promises', 'path', 'os', 'util', 'stream', 'events',
    'buffer', 'crypto', 'http', 'https', 'url',
    'child_process', 'assert', 'module', 'net', 'tls',
    'dns', 'readline', 'tty', 'worker_threads',
    // Meeting libraries are not part of the default install: resolved from node_modules when a meeting feature starts.
    '@discordjs/rest', '@discordjs/voice', '@discordjs/ws', 'opusscript',
  ],
};

if (watchMode) {
  const ctx = await esbuild.context(buildConfig);
  await ctx.watch();
  console.error(`Watching ${outfile}...`);
} else {
  await esbuild.build(buildConfig);
  console.error(`Built ${outfile}`);
}

#!/usr/bin/env node
/* global console */
/**
 * Build script for the omc-channel MCP server bundle.
 * Bundles src/mcp/channel-server-main.ts into bridge/channel-mcp.cjs.
 */

import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';

const outfile = 'bridge/channel-mcp.cjs';
await mkdir('bridge', { recursive: true });

const buildConfig = {
  entryPoints: ['src/mcp/channel-server-main.ts'],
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
  ],
};

await esbuild.build(buildConfig);
console.error(`Built ${outfile}`);

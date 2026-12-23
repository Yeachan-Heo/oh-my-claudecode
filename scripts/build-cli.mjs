#!/usr/bin/env node
import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';
import console from 'node:console';
import process from 'node:process';
import { resolve } from 'node:path';

const watchMode = process.argv.includes('--watch');
const outfile = 'bridge/cli.cjs';
await mkdir('bridge', { recursive: true });

const sharedExternal = [
  'fs', 'fs/promises', 'path', 'os', 'util', 'stream', 'events',
  'buffer', 'crypto', 'http', 'https', 'url',
  'child_process', 'assert', 'module', 'net', 'tls',
  'dns', 'readline', 'tty', 'worker_threads',
  '@ast-grep/napi', 'better-sqlite3',
  // Avoid bundling jsonc-parser's UMD internals
  'jsonc-parser',
  // Avoid bundling the Agent SDK and its vulnerable fast-uri in the CLI bundle.
  '@anthropic-ai/claude-agent-sdk',
];

const cliConfig = {
  entryPoints: ['src/cli/index.ts'],
  bundle: true,
  preserveSymlinks: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile,
  // Keep the session factory in the published ESM library. Bundling it here
  // would turn its static SDK import into require(esm) on older Node versions.
  // Every dynamic import of src/index.ts is external, whichever module makes it (the CLI and the agent sessions).
  plugins: [{
    name: 'external-session-entry',
    setup(build) {
      build.onResolve({ filter: /index\.js$/ }, ({ path, resolveDir, kind }) => {
        if (kind === 'dynamic-import' && resolve(resolveDir, path) === resolve('src/index.js')) {
          return { path: '../dist/index.js', external: true };
        }
      });
    },
  }],
  // Inject import.meta.url polyfill for CJS format
  banner: {
    js: 'const importMetaUrl = require("url").pathToFileURL(__filename);',
  },
  define: {
    'import.meta.url': 'importMetaUrl',
  },
  external: sharedExternal,
};

if (watchMode) {
  const cliCtx = await esbuild.context(cliConfig);
  await cliCtx.watch();
  console.error(`Watching ${outfile}...`);
} else {
  await esbuild.build(cliConfig);
  console.error(`Built ${outfile}`);
}

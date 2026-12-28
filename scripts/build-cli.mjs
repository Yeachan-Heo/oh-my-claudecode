#!/usr/bin/env node
import * as esbuild from 'esbuild';
import { mkdir } from 'fs/promises';
import console from 'node:console';
import process from 'node:process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const watchMode = process.argv.includes('--watch');
const outfile = process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? 'bridge/cli.cjs';
await mkdir('bridge', { recursive: true });

const sharedExternal = [
  'fs', 'fs/promises', 'path', 'os', 'util', 'stream', 'events',
  'buffer', 'crypto', 'http', 'https', 'url',
  'child_process', 'assert', 'module', 'net', 'tls',
  'dns', 'readline', 'tty', 'worker_threads',
  '@ast-grep/napi', 'better-sqlite3',
  // Avoid bundling the Agent SDK and its vulnerable fast-uri in the CLI bundle.
  '@anthropic-ai/claude-agent-sdk',
  // Meeting libraries are not part of the default install: resolved from node_modules when a meeting feature starts.
  '@discordjs/rest', '@discordjs/voice', '@discordjs/ws', 'opusscript', 'playwright',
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
      // src may be a symlink (tests/index.test.ts links it into a temporary package), so both sides are real paths.
      const sessionEntry = resolve(realpathSync('src'), 'index.js');
      build.onResolve({ filter: /index\.js$/ }, ({ path, resolveDir, kind }) => {
        if (kind === 'dynamic-import' && resolve(realpathSync(resolveDir), path) === sessionEntry) {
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
  // A plugin install has no node_modules, so jsonc-parser is bundled. Its UMD main has requires that esbuild cannot
  // follow; the ES module entry has none.
  alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
};

if (watchMode) {
  const cliCtx = await esbuild.context(cliConfig);
  await cliCtx.watch();
  console.error(`Watching ${outfile}...`);
} else {
  await esbuild.build(cliConfig);
  console.error(`Built ${outfile}`);
}

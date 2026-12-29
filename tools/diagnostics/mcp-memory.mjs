#!/usr/bin/env node
/* global console, process */
/**
 * Measures the memory and start time of the MCP tool server.
 *
 * Compares four variants: an idle Node process, bridge/mcp-server.cjs as built, a fresh bundle of the same
 * source (control) and a bundle where the LSP, debugger and Python tool modules are empty stubs (the largest
 * gain lazy loading could give). Each run starts one process, sends `initialize` over stdio, and reads the
 * memory 10 s after start: PSS on Linux, RSS elsewhere. The 10-at-once part starts 10 processes together and
 * reports the summed memory divided by 10. The npm root -g call from the bundle banner is timed on its own.
 *
 * Nothing is written into the repository. The bundles and the working directory live in a temporary directory
 * that is removed at the end. The script calls no model and uses no network.
 *
 *   node tools/diagnostics/mcp-memory.mjs [--runs N]
 *
 * esbuild comes from the repository's node_modules or, when those are missing, from NODE_PATH, for example:
 *   NODE_PATH=/path/to/other/tree/node_modules node tools/diagnostics/mcp-memory.mjs --runs 5
 * The 10-at-once part runs only when at least 6 GB of memory is available.
 */

import { execFile, execSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { loadavg, tmpdir, freemem, platform } from 'node:os';
import { delimiter, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const SRC = join(REPO, 'src');
const ENTRY = join(SRC, 'mcp', 'standalone-server.ts');
const BRIDGE_DIR = join(REPO, 'bridge');
const BRIDGE_BUNDLE = join(BRIDGE_DIR, 'mcp-server.cjs');

const DEFAULT_RUNS = 5;
const PARALLEL = 10;
const PARALLEL_MIN_AVAILABLE_MB = 6 * 1024;
const SAMPLE_AT_MS = 10_000;
const INIT_TIMEOUT_MS = 60_000;
const STOP_GRACE_MS = 5_000;
const MB = 1024 * 1024;

// The LSP, debugger and Python tool modules. Every import of these files is replaced by a stub.
const STUB_FILES = new Set(['tools/lsp-tools']);
const STUB_DIRS = ['tools/lsp/', 'tools/debug/', 'tools/python-repl/'];

// Banner, define and externals are copied from scripts/build-mcp-server.mjs. That script writes into bridge/
// and has no export, so it cannot be reused here. Keep the two in step when the build changes.
const BANNER = `
const importMetaUrl = require("url").pathToFileURL(__filename);

// Resolve global npm modules for native package imports
try {
  var _cp = require('child_process');
  var _Module = require('module');
  var _globalRoot = _cp.execSync('npm root -g', { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
  if (_globalRoot) {
    var _sep = process.platform === 'win32' ? ';' : ':';
    process.env.NODE_PATH = _globalRoot + (process.env.NODE_PATH ? _sep + process.env.NODE_PATH : '');
    _Module._initPaths();
  }
} catch (_e) { /* npm not available - native modules will gracefully degrade */ }
`;

const EXTERNAL = [
  'fs', 'path', 'os', 'util', 'stream', 'events',
  'buffer', 'crypto', 'http', 'https', 'url',
  'child_process', 'assert', 'module', 'net', 'tls',
  'dns', 'readline', 'tty', 'worker_threads',
  '@ast-grep/napi',
  'better-sqlite3',
  '@discordjs/rest', '@discordjs/voice', '@discordjs/ws', 'opusscript',
  'node:sqlite',
];

const INIT_REQUEST = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mcp-memory', version: '1.0.0' } },
});

const live = new Set();
let tempRoot = null;

process.on('exit', () => {
  for (const child of live) child.kill('SIGKILL');
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function waitUntil(condition, ms) {
  const until = performance.now() + ms;
  while (!condition()) {
    if (performance.now() > until) return false;
    await sleep(10);
  }
  return true;
}

function parseRuns(args) {
  if (args.length === 0) return DEFAULT_RUNS;
  if (args.length !== 2 || args[0] !== '--runs') throw new Error('usage: mcp-memory.mjs [--runs N]');
  const runs = Number(args[1]);
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs needs a positive integer');
  return runs;
}

// ---- bundles ----

function loadEsbuild() {
  try {
    return require('esbuild');
  } catch (err) {
    throw new Error(`esbuild not found (${err.code ?? err.message}); install dependencies or set NODE_PATH to a tree that has them`);
  }
}

function isStubbedRel(rel) {
  return STUB_FILES.has(rel) || STUB_DIRS.some((dir) => `${rel}/`.startsWith(dir));
}

function findModuleFile(base) {
  const candidates = ['.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.js'].map((ext) => base + ext);
  const found = candidates.find((file) => existsSync(file) && statSync(file).isFile());
  if (!found) throw new Error(`stub target not found: ${base}`);
  return found;
}

// Names a module exports. A regex is enough here: the stub only has to define each name the bundle imports.
function exportNames(source) {
  const names = new Set();
  const declared = /export\s+(?:declare\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|enum)\s+([A-Za-z_$][\w$]*)/g;
  for (const match of source.matchAll(declared)) names.add(match[1]);
  for (const match of source.matchAll(/export\s+(type\s+)?\{([^}]*)\}/g)) {
    if (match[1]) continue;
    for (const part of match[2].split(',')) {
      const text = part.trim();
      if (!text || text.startsWith('type ')) continue;
      names.add(text.split(/\s+as\s+/).pop());
    }
  }
  if (/export\s+default\b/.test(source)) names.add('default');
  return names;
}

// Tool lists become empty arrays, tool objects become empty objects, everything else a no-op function.
function stubValue(name) {
  if (name.endsWith('Tools')) return '[]';
  if (name.endsWith('Tool')) return '{}';
  return '() => undefined';
}

function stubSource(source) {
  const lines = [];
  for (const name of exportNames(source)) {
    lines.push(name === 'default' ? 'export default () => undefined;' : `export const ${name} = ${stubValue(name)};`);
  }
  return `${lines.join('\n')}\n`;
}

function stubPlugin(stubbedFiles) {
  return {
    name: 'mcp-memory-stubs',
    setup(build) {
      build.onResolve({ filter: /^\.\.?(\/|$)/ }, (args) => {
        const base = resolve(args.resolveDir, args.path).replace(/\.(js|ts|tsx|mjs|cjs)$/, '');
        const rel = relative(SRC, base).split(sep).join('/');
        if (rel === '..' || rel.startsWith('../') || !isStubbedRel(rel)) return undefined;
        const file = findModuleFile(base);
        stubbedFiles.add(relative(SRC, file).split(sep).join('/'));
        return { path: file, namespace: 'mcp-memory-stub' };
      });
      build.onLoad({ filter: /.*/, namespace: 'mcp-memory-stub' }, async (args) => ({
        contents: stubSource(await readFile(args.path, 'utf8')),
        loader: 'js',
      }));
    },
  };
}

function packageName(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

// A package that this tree cannot resolve becomes an empty module, so the bundle still builds. The names are
// reported, because the bundle then lacks their code.
function missingPackagesPlugin(missing) {
  return {
    name: 'mcp-memory-missing-packages',
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, async (args) => {
        if (args.pluginData?.probe || EXTERNAL.includes(args.path) || args.path.startsWith('node:')) return undefined;
        const probe = await build.resolve(args.path, {
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { probe: true },
        });
        if (probe.errors.length === 0) return undefined;
        missing.add(packageName(args.path));
        return { path: args.path, namespace: 'mcp-memory-missing' };
      });
      build.onLoad({ filter: /.*/, namespace: 'mcp-memory-missing' }, () => ({
        contents: 'module.exports = {};',
        loader: 'js',
      }));
    },
  };
}

function bundleConfig(outfile, plugins) {
  return {
    absWorkingDir: REPO,
    entryPoints: [ENTRY],
    bundle: true,
    preserveSymlinks: true,
    platform: 'node',
    target: 'node18',
    format: 'cjs',
    outfile,
    banner: { js: BANNER },
    define: {
      'import.meta.url': 'importMetaUrl',
      'import.meta.resolve': 'undefined',
    },
    mainFields: ['module', 'main'],
    external: EXTERNAL,
    nodePaths: (process.env.NODE_PATH ?? '').split(delimiter).filter(Boolean),
    plugins,
    logLevel: 'silent',
  };
}

async function buildBundles(dir) {
  const esbuild = loadEsbuild();
  const missing = new Set();
  const stubbedFiles = new Set();
  const fresh = join(dir, 'fresh.cjs');
  const stubbed = join(dir, 'stubbed.cjs');
  try {
    await esbuild.build(bundleConfig(fresh, [missingPackagesPlugin(missing)]));
    await esbuild.build(bundleConfig(stubbed, [stubPlugin(stubbedFiles), missingPackagesPlugin(missing)]));
  } finally {
    // The JS API keeps an esbuild service child process alive until stop() is called.
    esbuild.stop();
  }
  const sizes = { fresh: (await stat(fresh)).size, stubbed: (await stat(stubbed)).size };
  return { fresh, stubbed, missing: [...missing].sort(), stubbedFiles: [...stubbedFiles].sort(), sizes };
}

// ---- processes ----

function processTable() {
  return new Promise((done, fail) => {
    const ps = execFile('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { maxBuffer: 16 * MB }, (err, stdout) => {
      if (err) return fail(err);
      const table = new Map();
      for (const line of stdout.split('\n')) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        // The ps process itself is a child of this script; it is not part of the server's tree.
        if (Number.isInteger(pid) && Number.isInteger(ppid) && pid !== ps.pid) table.set(pid, ppid);
      }
      done(table);
    });
  });
}

async function descendantsOf(pid) {
  const table = await processTable();
  const found = [];
  const queue = [pid];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const [child, childParent] of table) {
      if (childParent === parent) {
        found.push(child);
        queue.push(child);
      }
    }
  }
  return found;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function memoryMB(pid) {
  if (platform() === 'linux') {
    // PSS splits shared pages between the processes that map them, so the sum over 10 servers is the real cost.
    const rollup = await readFile(`/proc/${pid}/smaps_rollup`, 'utf8');
    const match = /^Pss:\s+(\d+) kB/m.exec(rollup);
    if (!match) throw new Error(`no Pss line in /proc/${pid}/smaps_rollup`);
    return Number(match[1]) / 1024;
  }
  return new Promise((done, fail) => {
    execFile('ps', ['-o', 'rss=', '-p', String(pid)], (err, stdout) => {
      if (err) return fail(err);
      done(Number(stdout.trim()) / 1024);
    });
  });
}

function availableMB() {
  if (platform() === 'linux') {
    const meminfo = readFileSync('/proc/meminfo', 'utf8');
    const match = /^MemAvailable:\s+(\d+) kB/m.exec(meminfo);
    if (match) return Number(match[1]) / 1024;
  }
  return freemem() / MB;
}

function launch(variant, cwd) {
  const child = spawn(variant.command, variant.args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const session = { child, started: performance.now(), initMs: null, exited: false, exitInfo: '' };
  live.add(child);
  child.on('exit', (code, signal) => {
    session.exited = true;
    session.exitInfo = `code ${code}, signal ${signal}`;
    live.delete(child);
  });
  child.on('error', (err) => {
    session.exited = true;
    session.exitInfo = err.message;
    live.delete(child);
  });
  // The server may exit while a request is being written; that shows up as exitInfo, not as a stream error.
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8');
  let buffered = '';
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    let end = buffered.indexOf('\n');
    while (end !== -1) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (session.initMs === null && isInitResponse(line)) session.initMs = performance.now() - session.started;
      end = buffered.indexOf('\n');
    }
  });
  if (variant.init) child.stdin.write(`${INIT_REQUEST}\n`);
  return session;
}

function isInitResponse(line) {
  try {
    const message = JSON.parse(line);
    return message.id === 1 && 'result' in message;
  } catch {
    return false;
  }
}

async function waitForInit(session) {
  while (session.initMs === null) {
    if (session.exited) throw new Error(`server exited before initialize (${session.exitInfo})`);
    if (performance.now() - session.started > INIT_TIMEOUT_MS) {
      throw new Error(`no initialize response within ${INIT_TIMEOUT_MS / 1000} s`);
    }
    await sleep(10);
  }
}

async function sample(session) {
  await sleep(Math.max(0, session.started + SAMPLE_AT_MS - performance.now()));
  if (session.exited) throw new Error(`server exited before ${SAMPLE_AT_MS / 1000} s (${session.exitInfo})`);
  const pid = session.child.pid;
  return { memMB: await memoryMB(pid), descendants: await descendantsOf(pid) };
}

// Stops one process and kills any of its descendants that are still alive. Returns how many were left.
async function stop(session, descendants) {
  if (!session.exited) {
    session.child.kill('SIGTERM');
    if (!(await waitUntil(() => session.exited, STOP_GRACE_MS))) session.child.kill('SIGKILL');
    await waitUntil(() => session.exited, STOP_GRACE_MS);
  }
  const leftover = descendants.filter(alive);
  for (const pid of leftover) process.kill(pid, 'SIGKILL');
  return leftover.length;
}

async function runOnce(variant, cwd) {
  const session = launch(variant, cwd);
  let descendants = [];
  try {
    if (variant.init) await waitForInit(session);
    const initMs = session.initMs;
    const sampled = await sample(session);
    descendants = sampled.descendants;
    const leftover = await stop(session, descendants);
    return { initMs, memMB: sampled.memMB, children: descendants.length, leftover };
  } finally {
    if (!session.exited) session.child.kill('SIGKILL');
  }
}

async function runParallel(variant, cwd) {
  const available = availableMB();
  if (available < PARALLEL_MIN_AVAILABLE_MB) {
    return { skipped: `MemAvailable ${Math.round(available)} MB < ${PARALLEL_MIN_AVAILABLE_MB} MB` };
  }
  const sessions = Array.from({ length: PARALLEL }, () => launch(variant, cwd));
  let samples = [];
  let leftover = 0;
  try {
    if (variant.init) await Promise.all(sessions.map(waitForInit));
    samples = await Promise.all(sessions.map(sample));
  } finally {
    for (let i = 0; i < sessions.length; i++) {
      leftover += await stop(sessions[i], samples[i]?.descendants ?? []);
    }
    for (const session of sessions) if (!session.exited) session.child.kill('SIGKILL');
  }
  const total = samples.reduce((sum, item) => sum + item.memMB, 0);
  return { perSessionMB: total / PARALLEL, leftover };
}

// ---- report ----

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function fmt(value, digits = 1) {
  return value === null || value === undefined ? '-' : value.toFixed(digits);
}

function timeNpmRootGlobal() {
  const started = performance.now();
  execSync('npm root -g', { encoding: 'utf8', timeout: 5000, windowsHide: true });
  return performance.now() - started;
}

async function snapshot(dir) {
  const names = (await readdir(dir)).sort();
  const lines = [];
  for (const name of names) {
    const info = await stat(join(dir, name));
    lines.push(`${name} ${info.size} ${info.mtimeMs}`);
  }
  return lines.join('\n');
}

async function main() {
  const runs = parseRuns(process.argv.slice(2));
  if (!existsSync(BRIDGE_BUNDLE)) throw new Error(`missing ${BRIDGE_BUNDLE}`);
  const bridgeBefore = await snapshot(BRIDGE_DIR);

  tempRoot = await mkdtemp(join(tmpdir(), 'omc-mcp-memory-'));
  const cwd = join(tempRoot, 'cwd');
  await mkdir(cwd);

  try {
    const bundles = await buildBundles(tempRoot);
    console.log(`packages not resolvable here, empty in the fresh and stubbed bundles: ${bundles.missing.join(', ') || 'none'}`);
    console.log(`stubbed modules: ${bundles.stubbedFiles.length} (${bundles.stubbedFiles.join(', ')})`);
    console.log(`bundle size, MB: fresh ${fmt(bundles.sizes.fresh / MB, 2)}, stubbed ${fmt(bundles.sizes.stubbed / MB, 2)}`);
    const variants = [
      { name: 'idle Node', command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], init: false },
      { name: 'bridge/mcp-server.cjs', command: process.execPath, args: [BRIDGE_BUNDLE], init: true },
      { name: 'fresh build (control)', command: process.execPath, args: [bundles.fresh], init: true },
      { name: 'stubbed bundle', command: process.execPath, args: [bundles.stubbed], init: true },
    ];

    const npmMs = [];
    for (let run = 0; run < runs; run++) npmMs.push(timeNpmRootGlobal());

    console.log(`machine: load ${loadavg()[0].toFixed(2)}, MemAvailable ${Math.round(availableMB())} MB (timings rough: machine busy)`);
    console.log(`memory: ${platform() === 'linux' ? 'PSS' : 'RSS'} 10 s after start; init = spawn to initialize response; runs ${runs}`);
    console.log('');
    console.log('variant                    run  init_ms  mem_MB  children  left_after_stop');

    const summary = [];
    for (const variant of variants) {
      const results = [];
      for (let run = 1; run <= runs; run++) {
        const result = await runOnce(variant, cwd);
        results.push(result);
        console.log(
          `${variant.name.padEnd(26)} ${String(run).padStart(3)}  ${fmt(result.initMs, 0).padStart(7)}  ${fmt(result.memMB).padStart(6)}  ${String(result.children).padStart(8)}  ${String(result.leftover).padStart(16)}`,
        );
      }
      const parallel = await runParallel(variant, cwd);
      summary.push({
        name: variant.name,
        initMs: median(results.map((r) => r.initMs).filter((v) => v !== null)),
        memMB: median(results.map((r) => r.memMB)),
        parallel,
      });
    }

    console.log('');
    console.log(`variant                    init_ms(median)  mem_MB(median)  10 at once: MB per session  left_after_stop`);
    for (const row of summary) {
      const parallel = row.parallel.skipped
        ? `skipped: ${row.parallel.skipped}`
        : `${fmt(row.parallel.perSessionMB).padStart(27)}  ${String(row.parallel.leftover).padStart(16)}`;
      console.log(`${row.name.padEnd(26)} ${fmt(row.initMs, 0).padStart(15)}  ${fmt(row.memMB).padStart(14)}  ${parallel}`);
    }

    const byName = Object.fromEntries(summary.map((row) => [row.name, row]));
    const idle = byName['idle Node'];
    const bridge = byName['bridge/mcp-server.cjs'];
    const fresh = byName['fresh build (control)'];
    const stubbed = byName['stubbed bundle'];
    console.log('');
    // The gain of stubbing comes from the fresh build of the same source; bridge/ may be an older build.
    console.log('difference per session, MB (median of single runs; 10-at-once in brackets)');
    console.log(`  bridge minus idle Node:                 ${diffText(bridge.memMB - idle.memMB, bridge, idle)}`);
    console.log(`  fresh build minus stubbed (gain):       ${diffText(fresh.memMB - stubbed.memMB, fresh, stubbed)}`);
    console.log('');
    console.log(`npm root -g (bundle banner), ms: median ${fmt(median(npmMs), 0)}; runs ${npmMs.map((v) => fmt(v, 0)).join(', ')}`);

    const leftoverChildren = await descendantsOf(process.pid);
    console.log(`children of this script left: ${leftoverChildren.length}`);
    for (const pid of leftoverChildren) {
      const detail = await new Promise((done) => execFile('ps', ['-o', 'pid=,ppid=,stat=,args=', '-p', String(pid)], (err, out) => done(err ? `gone: ${err.message}` : out.trim())));
      console.log(`  ${detail.slice(0, 200)}`);
    }
    const bridgeAfter = await snapshot(BRIDGE_DIR);
    console.log(`bridge/ unchanged: ${bridgeAfter === bridgeBefore ? 'yes' : 'NO'}`);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  }
}

function diffText(value, a, b) {
  const single = `${value >= 0 ? '+' : ''}${value.toFixed(1)}`;
  if (a.parallel.perSessionMB === undefined || b.parallel.perSessionMB === undefined) return single;
  const parallelDiff = a.parallel.perSessionMB - b.parallel.perSessionMB;
  return `${single}  [${parallelDiff >= 0 ? '+' : ''}${parallelDiff.toFixed(1)}]`;
}

main().catch((err) => {
  console.error(`mcp-memory: ${err.message}`);
  process.exitCode = 1;
});

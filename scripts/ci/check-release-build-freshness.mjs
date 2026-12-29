#!/usr/bin/env node
/**
 * Verify that the committed plugin runtime closure matches a fresh build.
 *
 * Release branches into main carry dist/ and bridge/ in Git; marketplace plugin
 * installs copy that committed tree. This check builds from the checked-out
 * source and compares the fresh closure with the committed tree at --commit.
 * The committed side is read from Git objects, never from files the build just
 * overwrote.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)));
const DEFAULT_SHIPPING_SURFACE = resolve(SCRIPT_DIR, '..', 'plugin-shipping-surface.mjs');
const SHA = /^[0-9a-f]{40}$/;
const MAX_REPORTED_FILES = 10;
const GENERATED_ROOTS = ['dist', 'bridge'];
// Hand-written files inside the generated roots; no build step recreates them.
const HAND_WRITTEN_FILES = new Set(['bridge/run-mcp-server.sh']);

function fail(message) {
  throw new Error(message);
}

function git(root, args, { buffer = false } = {}) {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: buffer ? 'buffer' : 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) fail(`git ${args[0]} could not start: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (buffer ? result.stderr.toString('utf8') : result.stderr).trim();
    fail(`git ${args[0]} failed: ${detail || `exit ${result.status}`}`);
  }
  return result;
}

function parseArguments(argv) {
  let commit = 'HEAD';
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--commit' && index + 1 < argv.length && !argv[index + 1].startsWith('-')) {
      commit = argv[index + 1];
      index += 1;
    } else {
      fail(`unexpected argument: ${arg}`);
    }
  }
  return { commit };
}

function resolveCommit(root, value) {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${value}^{commit}`], {
    cwd: root,
    encoding: 'utf8',
  });
  if (result.error) fail(`git could not start: ${result.error.message}`);
  if (result.status !== 0) fail(`commit is not available: ${value}`);
  const sha = result.stdout.trim().toLowerCase();
  if (!SHA.test(sha)) fail(`commit did not resolve to a canonical SHA: ${value}`);
  return sha;
}

function normalizePath(path) {
  const normalized = path.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/')
    || normalized.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    fail(`unsafe repository path: ${JSON.stringify(path)}`);
  }
  return normalized;
}

function isGeneratedPath(repoPath, roots) {
  return roots.some(root => repoPath === root || repoPath.startsWith(`${root}/`));
}

function gitBlobOid(content) {
  return createHash('sha1')
    .update(Buffer.from(`blob ${content.length}\0`))
    .update(content)
    .digest('hex');
}

function readCommittedGeneratedEntries(root, commit, roots) {
  const result = git(root, ['ls-tree', '-r', '-z', commit, '--', ...roots], { buffer: true });
  const entries = new Map();
  for (const record of result.stdout.toString('utf8').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) fail('git ls-tree returned a malformed entry');
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    const repoPath = normalizePath(record.slice(tab + 1));
    if (!isGeneratedPath(repoPath, roots)) fail(`git ls-tree returned a path outside generated roots: ${repoPath}`);
    entries.set(repoPath, { mode, type, oid });
  }
  return entries;
}

function ensureCleanSourceCheckout(root) {
  const status = git(root, [
    'status', '--porcelain=v1', '--untracked-files=all', '--', '.',
    ...GENERATED_ROOTS.map(generatedRoot => `:(exclude)${generatedRoot}`),
  ]).stdout;
  if (status.trim()) {
    fail('release build freshness requires a clean source checkout of the exact commit before building');
  }
}

/**
 * Empty the generated roots so a committed file that the build no longer
 * produces cannot be compared with itself.
 */
function removeGeneratedFiles(root) {
  for (const generatedRoot of GENERATED_ROOTS) {
    const directory = join(root, generatedRoot);
    if (!existsSync(directory)) continue;
    if (!lstatSync(directory).isDirectory()) fail(`generated root is not a directory: ${generatedRoot}`);
    for (const name of readdirSync(directory)) {
      if (HAND_WRITTEN_FILES.has(`${generatedRoot}/${name}`)) continue;
      rmSync(join(directory, name), { recursive: true, force: true });
    }
  }
}

function runBuild(root) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['run', 'build'], { cwd: root, stdio: 'inherit' });
  if (result.error) fail(`npm run build could not start: ${result.error.message}`);
  if (result.status !== 0) fail(`npm run build failed with exit ${result.status}`);
}

function summarize(paths) {
  if (paths.length <= MAX_REPORTED_FILES) return paths.join(', ');
  return `${paths.slice(0, MAX_REPORTED_FILES).join(', ')} (+${paths.length - MAX_REPORTED_FILES} more)`;
}

export async function checkReleaseBuildFreshness(root = process.cwd(), {
  commit = 'HEAD',
  shippingSurfacePath = null,
  build = runBuild,
} = {}) {
  const canonicalCommit = resolveCommit(root, commit);
  const head = resolveCommit(root, 'HEAD');
  if (head !== canonicalCommit) {
    fail(`checked-out HEAD ${head} does not match --commit ${canonicalCommit}`);
  }
  ensureCleanSourceCheckout(root);

  const repoShippingSurface = join(root, 'scripts', 'plugin-shipping-surface.mjs');
  const surfacePath = shippingSurfacePath
    ?? (existsSync(repoShippingSurface) ? repoShippingSurface : DEFAULT_SHIPPING_SURFACE);
  const shipping = await import(pathToFileURL(surfacePath).href);
  if (typeof shipping.collectPluginRuntimeClosure !== 'function') {
    fail(`plugin shipping surface does not export collectPluginRuntimeClosure: ${surfacePath}`);
  }

  removeGeneratedFiles(root);
  build(root);

  const surface = shipping.collectPluginRuntimeClosure(root);
  const roots = surface.generatedRoots ?? GENERATED_ROOTS;
  const requiredGenerated = surface.requiredPaths
    .map(normalizePath)
    .filter(repoPath => isGeneratedPath(repoPath, roots))
    .sort((left, right) => left.localeCompare(right));
  if (requiredGenerated.length === 0) {
    fail('fresh build produced no generated plugin runtime closure files');
  }

  const committed = readCommittedGeneratedEntries(root, canonicalCommit, roots);
  const missing = [];
  const different = [];
  for (const repoPath of requiredGenerated) {
    const absolutePath = join(root, repoPath);
    if (!existsSync(absolutePath) || !lstatSync(absolutePath).isFile()) {
      fail(`fresh build did not produce a regular file required by the runtime closure: ${repoPath}`);
    }
    const freshOid = gitBlobOid(readFileSync(absolutePath));
    const committedEntry = committed.get(repoPath);
    if (!committedEntry) {
      missing.push(repoPath);
    } else if (committedEntry.type !== 'blob' || committedEntry.oid !== freshOid) {
      different.push(repoPath);
    }
  }

  if (missing.length > 0 || different.length > 0) {
    const details = [];
    if (missing.length > 0) details.push(`  missing: ${summarize(missing)}`);
    if (different.length > 0) details.push(`  differs: ${summarize(different)}`);
    fail(
      `committed plugin runtime closure does not match a fresh build of ${canonicalCommit}\n`
      + `${details.join('\n')}\n`
      + 'Fix: run `npm run build`, then `npm run plugin:shipping:stage`, and commit the refreshed plugin runtime.',
    );
  }

  return {
    commit: canonicalCommit,
    requiredGenerated,
    missing,
    different,
  };
}

async function main() {
  const { commit } = parseArguments(process.argv.slice(2));
  const result = await checkReleaseBuildFreshness(process.cwd(), { commit });
  console.log(
    `release build freshness verified: ${result.requiredGenerated.length} committed plugin runtime file(s) match a fresh build of ${result.commit}.`,
  );
}

const entrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (entrypoint) {
  main().catch(error => {
    console.error(`release build freshness check failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

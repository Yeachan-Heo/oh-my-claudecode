/**
 * Java profile for verify-pr. Each arm (head, or the base commit) gets its own Maven repository, seeded inside a
 * container: the sanitized source is copied in, the container gets only a mirror-only settings file, and the
 * copied-out repository carries a seed.json marker. The battery runs Maven offline with --network none, as the host
 * user, against the arm's repository mounted read-only; a writing row runs on its own copy. A Java round is prepared
 * with the waived execution, because no PR code runs on the host. Recipe: qwen-code
 * docs/design/2026-11-14-verify-pr-java-container-recipe.md (Apache-2.0); the code is written for this repository.
 */
import { randomBytes } from 'node:crypto';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { ContainerRuntime } from '../../team/container-launch.js';
import { runtimeCall } from './container.js';
import type { PrepareContext } from './prepare.js';

/** Maven and Temurin JDK 21 image; the digest is the index digest of the tag, resolved on the Docker Hub tag API. */
export const JAVA_IMAGE = 'maven:3.9.11-eclipse-temurin-21@sha256:6fdc855a6ed81d288ca7ca37ac6ff5e9308b612485c0801d70b25a858c83d237';
/** Default Maven mirror for the seed; it is the only egress the seed settings name. */
export const DEFAULT_MIRROR = 'https://repo.maven.apache.org/maven2';
export const JAVA_ARMS = ['head', 'base'] as const;
export type JavaArm = (typeof JAVA_ARMS)[number];

const DIGEST_PIN = /@sha256:[0-9a-f]{64}$/;
const HTTPS_MIRROR = /^https:\/\/[^\s<>"&]+$/;
const ROW_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Pre-recipe directories filled by PR code on the host: never a valid seed. */
const LEGACY_DIRS = ['m2repo-head', 'm2repo-prev'];
const SEED_MARKER = 'seed.json';
/** Local repository inside the seed container; copied out as the arm's seed. */
const SEED_REPO = '/omc-m2';
/** The mirror settings file, the same in both containers: the seed writes it, the battery names it with -s. */
const SETTINGS_DIR = '/tmp/omc';
const SETTINGS_FILE = `${SETTINGS_DIR}/settings.xml`;
/** Writes stdin to the settings file as the container's user, mode 600; /tmp is writable for any user. */
const SETTINGS_WRITE = ['sh', '-c', `mkdir -p ${SETTINGS_DIR} && umask 077 && cat > ${SETTINGS_FILE}`];
const SEED_TIMEOUT_SEC = 3600;

/** A refusal carries the exit code the command returns: 2 for an unpinned image, 4 for a host-seeded directory, 1 otherwise. */
export class JavaRefusal extends Error {
  readonly exitCode: number;

  constructor(exitCode: number, message: string) {
    super(message);
    this.name = 'JavaRefusal';
    this.exitCode = exitCode;
  }
}

export interface SeedMarker {
  schema: 1;
  arm: JavaArm;
  sha: string;
  pr: number;
  image: string;
  mirror: string;
  credentialFree: true;
  gate: null;
  attestation: { container: string; boundary: string; mirror: string };
}

export interface BatteryResult {
  exitCode: number;
  logFile: string;
}

export function assertPinnedImage(image: string): void {
  if (!DIGEST_PIN.test(image)) throw new JavaRefusal(2, `image must be pinned by digest (name@sha256:<64 hex>): ${image}`);
}

export function parseArm(value: string): JavaArm {
  if ((JAVA_ARMS as readonly string[]).includes(value)) return value as JavaArm;
  throw new JavaRefusal(1, `--arm must be one of ${JAVA_ARMS.join(', ')}`);
}

export function armSha(context: PrepareContext, arm: JavaArm): string {
  return arm === 'head' ? context.headSha : context.baseSha;
}

export function sourceDir(roundDir: string, arm: JavaArm): string {
  return join(roundDir, `java-src-${arm}`);
}

export function m2RepoDir(roundDir: string, arm: JavaArm): string {
  return join(roundDir, `m2repo-sbx-${arm}`);
}

/**
 * A build `<extensions>` list that holds `<extension>`. A comment in the list ends at its own first `-->`: a lazy
 * `<!--[\s\S]*?-->` may run on past that `-->` and backtrack exponentially when no `<extension` follows.
 */
const BUILD_EXTENSIONS = /<extensions>(?:\s|<!--(?:(?!-->)[\s\S])*-->)*<extension[\s/>][\s\S]*?<\/extensions>/g;

/**
 * Removes `<repositories>` and `<pluginRepositories>`, and the build `<extensions>` (the ones that list `<extension>`,
 * so a plugin's `<extensions>true</extensions>` stays). A regex strip, not an XML parser.
 */
export function stripPomRepositories(xml: string): string {
  return xml
    .replace(/<(pluginRepositories|repositories)>[\s\S]*?<\/\1>/g, '')
    .replace(/<build>[\s\S]*?<\/build>/g, (block) => block.replace(BUILD_EXTENSIONS, ''));
}

/** Settings the seed and the battery get: one mirror for every repository, and no credentials. */
export function mirrorSettings(mirror: string): string {
  return [
    '<settings>',
    '  <mirrors>',
    '    <mirror>',
    '      <id>omc-mirror</id>',
    '      <mirrorOf>*</mirrorOf>',
    `      <url>${mirror}</url>`,
    '    </mirror>',
    '  </mirrors>',
    '</settings>',
    '',
  ].join('\n');
}

function must(result: SpawnSyncReturns<string | Buffer>, label: string): void {
  if (result.status !== 0) throw new Error(`${label} failed: ${String(result.stderr ?? '').trim()}`);
}

function mustRun(runtime: ContainerRuntime, args: readonly string[], label: string, input?: string): void {
  const result = runtimeCall(runtime, args, input);
  if (result.status !== 0) throw new Error(`${label} failed: ${result.stderr.trim()}`);
}

/** Podman copies its proxy variables into a container unless told not to: the host's proxy address must not reach PR code. */
function proxyArgs(runtime: ContainerRuntime): string[] {
  return runtime === 'podman' ? ['--http-proxy=false'] : [];
}

function requireWaived(context: PrepareContext): void {
  if (context.executionApproval.mode !== 'waived') {
    throw new JavaRefusal(1, 'java rounds need prepare --execution waived: the PR code runs only in containers');
  }
}

function assertMirror(mirror: string): void {
  if (!HTTPS_MIRROR.test(mirror)) throw new JavaRefusal(1, '--mirror must be an https URL without spaces, quotes or ampersands');
}

/** The host user's uid:gid for `--user`: the copy the battery writes belongs to the host user, so the container runs as it. */
function hostUser(): string {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) throw new JavaRefusal(1, 'java battery needs POSIX user and group ids');
  return `${uid}:${gid}`;
}

/**
 * Whether the runtime runs containers rootless: root inside the container is then the host user, so the copy already
 * belongs to it and `--user` and `cp -a` are not used. Undefined when the runtime does not answer; the caller then keeps
 * the rootful arguments.
 */
function rootlessRuntime(runtime: ContainerRuntime): boolean | undefined {
  if (runtime === 'docker') {
    const info = runtimeCall(runtime, ['info', '--format', '{{json .SecurityOptions}}']);
    if (info.status === 0) {
      try {
        const options = JSON.parse(info.stdout) as unknown;
        return Array.isArray(options) && options.some((option) => String(option).includes('rootless'));
      } catch {
        return undefined;
      }
    }
    // A podman-docker shim answers docker's info with podman's fields: SecurityOptions fails there, so ask the podman field.
  }
  const info = runtimeCall(runtime, ['info', '--format', '{{.Host.Security.Rootless}}']);
  if (info.status !== 0) return undefined;
  const value = info.stdout.trim();
  return value === 'true' ? true : value === 'false' ? false : undefined;
}

function containerName(kind: string, arm: JavaArm, context: PrepareContext, roundDir: string): string {
  return `omc-java-${kind}-${arm}-pr${context.pr}-${basename(roundDir)}-${randomBytes(3).toString('hex')}`;
}

/** Walks the extracted tree: symlinks are removed (never followed), `.mvn/` is removed, every pom.xml is stripped. */
function sanitizeTree(dir: string): void {
  rmSync(join(dir, '.mvn'), { recursive: true, force: true });
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) rmSync(path, { force: true });
    else if (entry.isDirectory()) sanitizeTree(path);
    else if (entry.isFile() && entry.name === 'pom.xml') {
      const text = readFileSync(path, 'utf8');
      const stripped = stripPomRepositories(text);
      if (stripped !== text) writeFileSync(path, stripped);
    }
  }
}

/**
 * The copied-out seed must be a real directory on the host. A link the seed container left at that path is unlinked (only
 * the link: its target is never read or written) and the seed fails.
 */
function requireCopiedDirectory(dir: string): void {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined) throw new Error('seeded repository was not copied out');
  if (stat.isSymbolicLink()) {
    unlinkSync(dir);
    throw new Error('seeded repository was a symbolic link, not a directory: the link is removed, seed again');
  }
  if (!stat.isDirectory()) throw new Error('seeded repository is not a directory');
}

/** Removes the symbolic links of a copied-out tree: a link the seed container wrote must not be followed on the host. */
function removeSymlinks(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) rmSync(path, { force: true });
    else if (entry.isDirectory()) removeSymlinks(path);
  }
}

/** Fetches the commit by its SHA when the round clone does not hold it (the base commit usually does not). */
function ensureCommit(clone: string, repo: string, sha: string): void {
  if (spawnSync('git', ['-C', clone, 'cat-file', '-e', `${sha}^{commit}`], { windowsHide: true }).status === 0) return;
  must(spawnSync('git', ['-C', clone, 'fetch', '-q', `https://github.com/${repo}.git`, sha], { encoding: 'utf8', windowsHide: true }), 'git fetch');
}

/**
 * Writes the sanitized tree of one arm: the files of its commit, checked out, symlinks removed, poms stripped.
 * Not `git archive`: archive drops the `export-ignore` paths and expands `export-subst` from the PR's own .gitattributes.
 * checkout-index keeps every path; it applies only the eol and filter attributes of a normal checkout.
 */
function materializeSource(roundDir: string, context: PrepareContext, arm: JavaArm): string {
  const round = resolve(roundDir);
  const clone = join(round, 'clone');
  const sha = armSha(context, arm);
  ensureCommit(clone, context.repo, sha);
  const dest = resolve(sourceDir(round, arm));
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const index = resolve(round, `index-${arm}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  rmSync(index, { force: true });
  try {
    must(spawnSync('git', ['-C', clone, 'read-tree', sha], { env, encoding: 'utf8', windowsHide: true }), 'git read-tree');
    must(spawnSync('git', ['-C', clone, 'checkout-index', '-a', `--prefix=${dest}/`], { env, encoding: 'utf8', windowsHide: true }), 'git checkout-index');
  } finally {
    rmSync(index, { force: true });
  }
  sanitizeTree(dest);
  return dest;
}

export interface SeedOptions {
  roundDir: string;
  context: PrepareContext;
  arm: JavaArm;
  runtime: ContainerRuntime;
  image: string;
  mirror: string;
}

/** A command log: the argv, a timeout note, stdout, stderr and the exit code. */
function commandLog(argv: readonly string[], run: SpawnSyncReturns<string>, exitCode: number, timeoutSec: number): string {
  const timedOut = run.error !== undefined && (run.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
  return [
    `$ ${argv.join(' ')}`,
    ...(timedOut ? [`timed out after ${timeoutSec}s`] : []),
    run.stdout ?? '',
    run.stderr ?? '',
    `exit ${exitCode}`,
    '',
  ].join('\n');
}

/** Seeds one arm's Maven repository in a container and writes its seed.json marker. Refuses before any container starts. */
export function seedArm(options: SeedOptions): SeedMarker {
  const { roundDir, context, arm, runtime, image, mirror } = options;
  assertPinnedImage(image);
  assertMirror(mirror);
  requireWaived(context);
  for (const name of LEGACY_DIRS) {
    const legacy = join(roundDir, name);
    if (existsSync(legacy)) {
      throw new JavaRefusal(4, `${legacy} was seeded on the host and is not a valid seed; remove it first: rm -rf ${legacy}`);
    }
  }
  const source = materializeSource(roundDir, context, arm);
  const m2 = m2RepoDir(roundDir, arm);
  rmSync(m2, { recursive: true, force: true });
  const name = containerName('seed', arm, context, roundDir);
  mustRun(runtime, ['create', '--name', name, ...proxyArgs(runtime), '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', image, 'sleep', 'infinity'], 'create seed container');
  try {
    mustRun(runtime, ['start', name], 'start seed container');
    mustRun(runtime, ['cp', `${source}/.`, `${name}:/work`], 'copy sanitized source in');
    mustRun(runtime, ['exec', '-i', name, ...SETTINGS_WRITE], 'write mirror settings', mirrorSettings(mirror));
    // The test phase runs too, so the Surefire providers reach the repository; failing tests do not stop the seed.
    const argv = ['mvn', '-B', '-ntp', '-s', SETTINGS_FILE, `-Dmaven.repo.local=${SEED_REPO}`, '-Dmaven.test.failure.ignore=true', 'install'];
    const build = runtimeCall(runtime, ['exec', '-w', '/work', name, ...argv], undefined, SEED_TIMEOUT_SEC * 1000);
    const status = build.status ?? 124;
    const logsDir = join(roundDir, 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, `seed-${arm}.log`), commandLog(argv, build, status, SEED_TIMEOUT_SEC));
    if (status !== 0) throw new Error(`seed build failed (exit ${status}), see logs/seed-${arm}.log`);
    mustRun(runtime, ['cp', `${name}:${SEED_REPO}`, m2], 'copy seeded repository out');
  } finally {
    runtimeCall(runtime, ['rm', '-f', name]);
  }
  requireCopiedDirectory(m2);
  removeSymlinks(m2);
  const marker: SeedMarker = {
    schema: 1,
    arm,
    sha: armSha(context, arm),
    pr: context.pr,
    image,
    mirror,
    credentialFree: true,
    gate: null,
    attestation: {
      container: image,
      boundary: 'host-constructed: no environment variables or env file, no host settings.xml, mirror-only settings',
      mirror,
    },
  };
  writeFileSync(join(m2, SEED_MARKER), `${JSON.stringify(marker, null, 2)}\n`);
  return marker;
}

function readSeedMarker(roundDir: string, arm: JavaArm, context: PrepareContext): SeedMarker {
  const dir = m2RepoDir(roundDir, arm);
  // A link here would send the marker read, and the battery mount, to its target: only a real directory is a seed.
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat !== undefined && !dirStat.isDirectory()) throw new JavaRefusal(1, `the ${arm} seed is not a directory: seed again`);
  const path = join(dir, SEED_MARKER);
  if (!existsSync(path)) throw new JavaRefusal(1, `no seed for ${arm}: run java seed first`);
  const marker = JSON.parse(readFileSync(path, 'utf8')) as SeedMarker;
  if (marker.sha !== armSha(context, arm)) {
    throw new JavaRefusal(1, `the ${arm} seed was made for ${marker.sha}, not this round's commit: seed again`);
  }
  return marker;
}

export interface BatteryOptions {
  roundDir: string;
  context: PrepareContext;
  arm: JavaArm;
  runtime: ContainerRuntime;
  image: string;
  timeoutSec: number;
  /** Maven goals and options, appended after the fixed offline prefix. */
  mavenArgs: readonly string[];
  /** A writing row: runs on its own read-write copy of the arm's repository. */
  writableRow?: string;
}

/** Starts the created battery container, copies the source in, writes the mirror settings, runs Maven, and removes the container. */
function runBatteryContainer(runtime: ContainerRuntime, name: string, source: string, settings: string, argv: readonly string[], timeoutSec: number, rootless: boolean): { exitCode: number; output: string } {
  try {
    mustRun(runtime, ['start', name], 'start battery container');
    // Rootful: -a keeps the host ownership of the copy, so the container user (--user) can write target/ in it.
    const copyFlags = rootless ? [] : ['-a'];
    mustRun(runtime, ['cp', ...copyFlags, `${source}/.`, `${name}:/work`], 'copy sanitized source in');
    mustRun(runtime, ['exec', '-i', name, ...SETTINGS_WRITE], 'write mirror settings', settings);
    const run = runtimeCall(runtime, ['exec', '-w', '/work', name, ...argv], undefined, timeoutSec * 1000);
    const timedOut = run.error !== undefined && (run.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    const exitCode = timedOut ? 124 : (run.status ?? 1);
    return { exitCode, output: commandLog(argv, run, exitCode, timeoutSec) };
  } finally {
    runtimeCall(runtime, ['rm', '-f', name]);
  }
}

/** Runs Maven offline with --network none against the arm's seeded repository, mounted read-only unless a row writes. */
export function runBattery(options: BatteryOptions): BatteryResult {
  const { roundDir, context, arm, runtime, image, timeoutSec, mavenArgs, writableRow } = options;
  assertPinnedImage(image);
  requireWaived(context);
  if (writableRow !== undefined && !ROW_NAME.test(writableRow)) throw new JavaRefusal(1, '--row must be lowercase letters, digits and dashes');
  const marker = readSeedMarker(roundDir, arm, context);
  const source = sourceDir(roundDir, arm);
  if (!existsSync(source)) throw new JavaRefusal(1, `no sanitized source for ${arm}: run java seed first`);
  const rootless = rootlessRuntime(runtime) === true;
  const userArgs = rootless ? [] : ['--user', hostUser()];

  let mount = m2RepoDir(roundDir, arm);
  let mode: 'ro' | 'rw' = 'ro';
  if (writableRow !== undefined) {
    mount = join(roundDir, `m2repo-row-${writableRow}-${arm}`);
    rmSync(mount, { recursive: true, force: true });
    cpSync(m2RepoDir(roundDir, arm), mount, { recursive: true });
    mode = 'rw';
  }

  const name = containerName('battery', arm, context, roundDir);
  // The settings are the seed's own mirror settings: Maven tracks the repository an artifact came from by its id.
  const argv = ['mvn', '-o', '-B', '-ntp', '-s', SETTINGS_FILE, '-Dmaven.repo.local=/m2', ...mavenArgs];
  mustRun(runtime, ['create', '--name', name, ...userArgs, ...proxyArgs(runtime), '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '-v', `${mount}:/m2:${mode}`, image, 'sleep', 'infinity'], 'create battery container');
  const { exitCode, output } = runBatteryContainer(runtime, name, source, mirrorSettings(marker.mirror), argv, timeoutSec, rootless);

  const logsDir = join(roundDir, 'logs');
  mkdirSync(logsDir, { recursive: true });
  const row = writableRow === undefined ? '' : `-${writableRow}`;
  const logFile = `battery-${arm}${row}-${readdirSync(logsDir).filter((file) => file.startsWith('battery-')).length + 1}.log`;
  writeFileSync(join(logsDir, logFile), output);
  return { exitCode, logFile };
}

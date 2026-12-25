/**
 * Java profile for verify-pr. Each arm (head, or the base commit) gets its own Maven repository, seeded inside a
 * container: the sanitized source is copied in, the container gets only a mirror-only settings file, and the
 * copied-out repository carries a seed.json marker. The battery runs Maven offline with --network none against the
 * arm's repository mounted read-only; a writing row runs on its own copy. A Java round is prepared with the waived
 * execution, because no PR code runs on the host. Recipe: qwen-code docs/design/2026-11-14-verify-pr-java-container-recipe.md
 * (Apache-2.0); the code is written for this repository.
 */
import { randomBytes } from 'node:crypto';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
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
const SEED_TIMEOUT_SEC = 3600;
const MAX_BUFFER = 256 * 1024 * 1024;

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

/** Removes `<repositories>`, `<pluginRepositories>` and the `<extensions>` inside `<build>`. A regex strip, not an XML parser. */
export function stripPomRepositories(xml: string): string {
  return xml
    .replace(/<(pluginRepositories|repositories)>[\s\S]*?<\/\1>/g, '')
    .replace(/<build>[\s\S]*?<\/build>/g, (block) => block.replace(/<extensions>[\s\S]*?<\/extensions>/g, ''));
}

/** Settings the seed container gets: one mirror for every repository, and no credentials. */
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

function requireWaived(context: PrepareContext): void {
  if (context.executionApproval.mode !== 'waived') {
    throw new JavaRefusal(1, 'java rounds need prepare --execution waived: the PR code runs only in containers');
  }
}

function assertMirror(mirror: string): void {
  if (!HTTPS_MIRROR.test(mirror)) throw new JavaRefusal(1, '--mirror must be an https URL without spaces, quotes or ampersands');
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

/** Fetches the commit by its SHA when the round clone does not hold it (the base commit usually does not). */
function ensureCommit(clone: string, repo: string, sha: string): void {
  if (spawnSync('git', ['-C', clone, 'cat-file', '-e', `${sha}^{commit}`], { windowsHide: true }).status === 0) return;
  must(spawnSync('git', ['-C', clone, 'fetch', '-q', `https://github.com/${repo}.git`, sha], { encoding: 'utf8', windowsHide: true }), 'git fetch');
}

/** Writes the sanitized tree of one arm: `git archive` of its commit, extracted, symlinks removed, poms stripped. */
function materializeSource(roundDir: string, context: PrepareContext, arm: JavaArm): string {
  const clone = join(roundDir, 'clone');
  const sha = armSha(context, arm);
  ensureCommit(clone, context.repo, sha);
  const dest = sourceDir(roundDir, arm);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  const archive = spawnSync('git', ['-C', clone, 'archive', '--format=tar', sha], { maxBuffer: MAX_BUFFER, windowsHide: true });
  must(archive, 'git archive');
  must(spawnSync('tar', ['-x', '-f', '-', '-C', dest], { input: archive.stdout, maxBuffer: MAX_BUFFER }), 'tar extract');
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
  mustRun(runtime, ['create', '--name', name, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', image, 'sleep', 'infinity'], 'create seed container');
  try {
    mustRun(runtime, ['start', name], 'start seed container');
    mustRun(runtime, ['cp', `${source}/.`, `${name}:/work`], 'copy sanitized source in');
    mustRun(runtime, ['exec', '-i', name, 'sh', '-c', 'mkdir -p /opt/omc && umask 077 && cat > /opt/omc/settings.xml'], 'write mirror settings', mirrorSettings(mirror));
    const build = runtimeCall(runtime, ['exec', '-w', '/work', name, 'mvn', '-B', '-ntp', '-s', '/opt/omc/settings.xml', `-Dmaven.repo.local=${SEED_REPO}`, '-DskipTests', 'install'], undefined, SEED_TIMEOUT_SEC * 1000);
    if (build.status !== 0) throw new Error(`seed build failed (exit ${build.status ?? 124}): ${build.stderr.trim()}`);
    mustRun(runtime, ['cp', `${name}:${SEED_REPO}`, m2], 'copy seeded repository out');
  } finally {
    runtimeCall(runtime, ['rm', '-f', name]);
  }
  if (!existsSync(m2)) throw new Error('seeded repository was not copied out');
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
  const path = join(m2RepoDir(roundDir, arm), SEED_MARKER);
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

/** Starts the created battery container, copies the source in, runs Maven, and removes the container. */
function runBatteryContainer(runtime: ContainerRuntime, name: string, source: string, argv: readonly string[], timeoutSec: number): { exitCode: number; output: string } {
  try {
    mustRun(runtime, ['start', name], 'start battery container');
    mustRun(runtime, ['cp', `${source}/.`, `${name}:/work`], 'copy sanitized source in');
    const run = runtimeCall(runtime, ['exec', '-w', '/work', name, ...argv], undefined, timeoutSec * 1000);
    const timedOut = run.error !== undefined && (run.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    const exitCode = timedOut ? 124 : (run.status ?? 1);
    const output = [
      `$ ${argv.join(' ')}`,
      ...(timedOut ? [`timed out after ${timeoutSec}s`] : []),
      run.stdout ?? '',
      run.stderr ?? '',
      `exit ${exitCode}`,
      '',
    ].join('\n');
    return { exitCode, output };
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
  readSeedMarker(roundDir, arm, context);
  const source = sourceDir(roundDir, arm);
  if (!existsSync(source)) throw new JavaRefusal(1, `no sanitized source for ${arm}: run java seed first`);

  let mount = m2RepoDir(roundDir, arm);
  let mode: 'ro' | 'rw' = 'ro';
  if (writableRow !== undefined) {
    mount = join(roundDir, `m2repo-row-${writableRow}-${arm}`);
    rmSync(mount, { recursive: true, force: true });
    cpSync(m2RepoDir(roundDir, arm), mount, { recursive: true });
    mode = 'rw';
  }

  const name = containerName('battery', arm, context, roundDir);
  const argv = ['mvn', '-o', '-B', '-ntp', '-Dmaven.repo.local=/m2', ...mavenArgs];
  mustRun(runtime, ['create', '--name', name, '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '-v', `${mount}:/m2:${mode}`, image, 'sleep', 'infinity'], 'create battery container');
  const { exitCode, output } = runBatteryContainer(runtime, name, source, argv, timeoutSec);

  const logsDir = join(roundDir, 'logs');
  mkdirSync(logsDir, { recursive: true });
  const row = writableRow === undefined ? '' : `-${writableRow}`;
  const logFile = `battery-${arm}${row}-${readdirSync(logsDir).filter((file) => file.startsWith('battery-')).length + 1}.log`;
  writeFileSync(join(logsDir, logFile), output);
  return { exitCode, logFile };
}

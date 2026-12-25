/**
 * Container round for verify-pr. The PR code runs only inside a container that holds the PR clone read-write and
 * nothing else. Secrets never enter the container: the host builds the environment from an allowlist and scrubs
 * the docker client's own environment too. The container gets a random nonce file; the host keeps only its hash
 * (boundary-gate.json) and checks it before each exec, so a replaced nonce stops the round.
 *
 * This is process enforcement, not a system boundary: the PR code shares the container with its own nonce.
 */
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { buildContainerRunArgv, type ContainerRuntime } from '../../team/container-launch.js';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { sha256Hex } from './check.js';
import type { PrepareContext } from './prepare.js';

export const CONTAINER_IMAGE = 'node:22-bookworm';
export const CONTAINER_HOME = '/tmp/home';
const NONCE_FILE = '.omc-verify-nonce';
/** Limit of `run -d`. The first start also pulls the image, which takes minutes on a slow link. */
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
const REMOVE_TIMEOUT_MS = 60 * 1000;
/** The only host variables forwarded into the container; `CI=1` is set literally. */
const FORWARDED_ENV = ['PATH', 'LANG'];
/** Host-written files: the scan covers what the PR code produced, not the host's own records. */
const HOST_FILES = new Set(['boundary.json', 'boundary-gate.json', 'comments-before.json', 'context.json']);
/** Machine-validated counts: the checker parses them and their keys (such as `pass`) read as credentials to the masker. */
const STRUCTURED_FILES = new Set(['assertions.json', 'mutations.json']);
/** Round directories that hold PR code or a copy of it, not artifacts: the clone and the Java source and seed copies. */
const CODE_DIRS = /^(clone|java-src-(head|base)|m2repo-[a-z0-9-]+)$/;
const SECRET_ENV = /^(ANTHROPIC_|GH_TOKEN$|GITHUB_TOKEN$)|_API_KEY$|_TOKEN$|_SECRET$/;

export interface ContainerGate {
  mode: 'container';
  runtime: ContainerRuntime;
  name: string;
  image: string;
  nonceSha256: string;
}

export interface ExecResult {
  exitCode: number;
  logFile: string;
}

/** The docker client sees the host environment minus every secret-shaped variable. */
export function scrubbedEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && !SECRET_ENV.test(name)) env[name] = value;
  }
  return env;
}

export function runtimeCall(runtime: ContainerRuntime, args: readonly string[], input?: string, timeoutMs?: number) {
  return spawnSync(runtime, [...args], {
    encoding: 'utf8',
    env: scrubbedEnv(),
    input,
    timeout: timeoutMs,
    // The limit is for a hung client, which may also ignore SIGTERM; spawnSync would then keep waiting.
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

function readGate(roundDir: string): ContainerGate {
  const path = join(roundDir, 'boundary-gate.json');
  if (!existsSync(path)) throw new Error('container round has no boundary-gate.json; run start first');
  return JSON.parse(readFileSync(path, 'utf8')) as ContainerGate;
}

/** Builds and starts the sleeping container in the background, writes the nonce into it, and writes the gate and boundary files. */
export function startContainer(options: {
  context: PrepareContext;
  runtime: ContainerRuntime;
  uid: number;
  gid: number;
  image?: string;
  runTimeoutMs?: number;
}): ContainerGate {
  const { context, runtime } = options;
  const image = options.image ?? CONTAINER_IMAGE;
  const runTimeoutMs = options.runTimeoutMs ?? RUN_TIMEOUT_MS;
  const name = `omc-verify-${context.pr}-${basename(context.roundDir)}`;
  const argv = buildContainerRunArgv({
    name,
    runtime,
    image,
    workspace: join(context.roundDir, 'clone'),
    envNames: FORWARDED_ENV,
    env: { CI: '1' },
    mounts: [],
    maskGit: false,
    uid: options.uid,
    gid: options.gid,
    tty: false,
    detach: true,
    // A root caller has no uid to keep in a podman user namespace.
    ...(options.uid === 0 ? { keepId: false as const } : {}),
    // Podman copies the host proxy variables, which can hold a password, into a container unless told not to.
    ...(runtime === 'podman' ? { httpProxy: false as const } : {}),
    providerArgv: ['sleep', 'infinity'],
  });
  const run = runtimeCall(runtime, argv, undefined, runTimeoutMs);
  if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    // The container may already exist although the client did not return.
    runtimeCall(runtime, ['rm', '-f', name], undefined, REMOVE_TIMEOUT_MS);
    throw new Error(
      `container start failed: ${runtime} run did not finish within ${runTimeoutMs / 1000}s; ` +
        `pull the image first (${runtime} pull ${image}), then run start again`,
    );
  }
  if (run.status !== 0) throw new Error(`container start failed: ${(run.stderr ?? run.error?.message ?? '').trim()}`);

  try {
    const nonce = randomBytes(32).toString('hex');
    const write = runtimeCall(
      runtime,
      ['exec', '-i', name, 'sh', '-c', `mkdir -p "$HOME" && umask 077 && cat > "$HOME/${NONCE_FILE}"`],
      nonce,
    );
    if (write.status !== 0) throw new Error(`container nonce write failed: ${(write.stderr ?? write.error?.message ?? '').trim()}`);

    const gate: ContainerGate = { mode: 'container', runtime, name, image, nonceSha256: sha256Hex(nonce) };
    writeFileSync(join(context.roundDir, 'boundary-gate.json'), `${JSON.stringify(gate, null, 2)}\n`);
    writeFileSync(join(context.roundDir, 'boundary.json'), `${JSON.stringify({ mode: 'container', detail: 'boundary-gate.json' })}\n`);
    return gate;
  } catch (error) {
    // The gate is not written yet, so removeContainer could not find this container: remove it here.
    runtimeCall(runtime, ['rm', '-f', name]);
    throw error;
  }
}

/** Runs one command in the started container, in the PR clone, after checking the nonce. Output is wrapped in a log. */
export function execInContainer(options: { roundDir: string; timeoutSec: number; argv: readonly string[] }): ExecResult {
  const gate = readGate(options.roundDir);
  const nonceRead = runtimeCall(gate.runtime, ['exec', gate.name, 'sh', '-c', `cat "$HOME/${NONCE_FILE}"`]);
  if (nonceRead.status !== 0) throw new Error(`container nonce read failed: ${(nonceRead.stderr ?? nonceRead.error?.message ?? '').trim()}`);
  const nonce = nonceRead.stdout.trim();
  if (sha256Hex(nonce) !== gate.nonceSha256) throw new Error('container nonce does not match boundary-gate.json');

  const workspace = join(options.roundDir, 'clone');
  // `timeout` runs inside the container, so the command itself is stopped; 124 is its timeout exit code. The host-side
  // limit is only a backstop for a docker client that hangs.
  const result = runtimeCall(
    gate.runtime,
    ['exec', '-w', workspace, gate.name, 'timeout', '-k', '5', String(options.timeoutSec), ...options.argv],
    undefined,
    (options.timeoutSec + 10) * 1000,
  );
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' || result.status === 124;
  const runtimeFailed = result.error !== undefined && !timedOut;
  const exitCode = timedOut ? 124 : runtimeFailed ? 125 : (result.status ?? 1);

  const logsDir = join(options.roundDir, 'logs');
  mkdirSync(logsDir, { recursive: true });
  const logFile = `exec-${readdirSync(logsDir).filter((file) => file.startsWith('exec-')).length + 1}.log`;
  const body = [
    `container-nonce: ${nonce}`,
    `$ ${options.argv.join(' ')}`,
    ...(timedOut ? [`timed out after ${options.timeoutSec}s`] : []),
    ...(runtimeFailed ? [`runtime error: ${result.error?.message ?? 'unknown'}`] : []),
    result.stdout ?? '',
    result.stderr ?? '',
    `exit ${exitCode}`,
    '',
  ].join('\n');
  writeFileSync(join(logsDir, logFile), body);
  return { exitCode, logFile };
}

/** Removes the container by name; a container that is already gone is not an error. */
export function removeContainer(roundDir: string): void {
  const gate = readGate(roundDir);
  runtimeCall(gate.runtime, ['rm', '-f', gate.name]);
}

function listFiles(dir: string, root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (!(dir === root && CODE_DIRS.test(entry))) files.push(...listFiles(path, root));
    } else {
      files.push(path);
    }
  }
  return files;
}

function gateNonceHash(roundDir: string): string | undefined {
  const path = join(roundDir, 'boundary-gate.json');
  if (!existsSync(path)) return undefined;
  const gate = JSON.parse(readFileSync(path, 'utf8')) as { nonceSha256?: unknown };
  return typeof gate.nonceSha256 === 'string' ? gate.nonceSha256 : undefined;
}

/** Every string value of a structured file, one per line; keys are left out. Text that is not JSON is returned as it is. */
function structuredStrings(raw: string): string {
  const values: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === 'string') values.push(value);
    else if (Array.isArray(value)) value.forEach((item) => walk(item));
    else if (value && typeof value === 'object') Object.values(value).forEach((item) => walk(item));
  };
  try {
    walk(JSON.parse(raw));
  } catch {
    return raw;
  }
  return values.join('\n');
}

/** Names (relative to the round) of PR-produced artifacts in which maskSecrets changes the text. PNG files are skipped. */
export function scanArtifacts(roundDir: string): string[] {
  const nonceHash = gateNonceHash(roundDir);
  const flagged: string[] = [];
  for (const path of listFiles(roundDir, roundDir)) {
    const name = relative(roundDir, path);
    if (HOST_FILES.has(name) || path.endsWith('.png')) continue;
    const raw = readFileSync(path, 'utf8');
    // Only the host's own nonce line is left out: a line whose value hashes to the gate's nonce hash.
    const text = STRUCTURED_FILES.has(name)
      ? structuredStrings(raw)
      : raw.split('\n').filter((line) => !isGateNonceLine(line, nonceHash)).join('\n');
    if (maskSecrets(text) !== text) flagged.push(name);
  }
  return flagged.sort();
}

function isGateNonceLine(line: string, nonceHash: string | undefined): boolean {
  const match = /^container-nonce: (\S+)$/.exec(line);
  return match !== null && nonceHash !== undefined && sha256Hex(match[1]) === nonceHash;
}

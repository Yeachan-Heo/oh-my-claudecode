/**
 * Execution for verify-pr rounds. A container round runs the PR code only inside a container that holds the PR clone
 * read-write and nothing else. Secrets never enter the container: the host builds the environment from an allowlist and
 * scrubs the docker client's own environment too. The container gets a random nonce file; the host keeps only its hash
 * (boundary-gate.json) and checks it before each exec, so a replaced nonce stops the round.
 *
 * A vm or host round runs its commands on this machine, in the PR clone, once the maintainer has approved it in prepare.
 * It has no container, so `start` refuses it and `stop` has nothing to remove. Its exec logs have the same numbering.
 *
 * The container is process enforcement, not a system boundary: the PR code shares the container with its own nonce.
 */
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { buildContainerRunArgv, type ContainerRuntime } from '../../team/container-launch.js';
import { maskHighConfidenceSecrets, maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { sha256Hex } from './check.js';
import { readConsent, type PrepareContext, type RoundConsent } from './prepare.js';

export const CONTAINER_IMAGE = 'node:22-bookworm';
export const CONTAINER_HOME = '/tmp/home';
const NONCE_FILE = '.omc-verify-nonce';
/** Where the clone of a Windows host is mounted: a Linux container cannot hold a drive-letter path. */
const WINDOWS_CLONE_MOUNT = '/workspace';
/** The only host variables forwarded into the container; `CI=1` is set literally. PATH is not forwarded: the image's own PATH finds sleep, sh and node. */
const FORWARDED_ENV = ['LANG'];
/** The only host variables a host or vm command gets. The PR code runs as the operator, so every other variable stays out. */
const HOST_ENV = ['PATH', 'LANG'];
/** The HOME of a host or vm command, inside the round: the operator's home with its tool credentials is not handed to the PR code. */
const HOST_HOME_DIR = 'home';
/** A git object id as it appears in text: 40 lowercase hex digits, not part of a longer hex run. */
const GIT_ID = /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/g;
/** Limit of `run -d`. The first start also pulls the image, which takes minutes on a slow link. */
const RUN_TIMEOUT_MS = 10 * 60 * 1000;
const REMOVE_TIMEOUT_MS = 60 * 1000;
/** How long the output pipes of a host command may stay open after its process has exited: a process that left the group can hold them. */
const EXIT_GRACE_MS = 1_000;
/** Host-written files: the scan covers what the PR code produced, not the host's own records. */
const HOST_FILES = new Set(['boundary.json', 'boundary-gate.json', 'comments-before.json', 'context.json']);
/** Machine-validated counts: the checker parses them and their keys (such as `pass`) read as credentials to the masker. */
const STRUCTURED_FILES = new Set(['assertions.json', 'mutations.json']);
/** Round directories that hold PR code or a copy of it, not artifacts: the clone and the Java source and seed copies. */
const CODE_DIRS = /^(clone|java-src-(head|base)|m2repo-[a-z0-9-]+)$/;
const SECRET_ENV = /^(ANTHROPIC_|GH_TOKEN$|GITHUB_TOKEN$)|_API_KEY$|_TOKEN$|_SECRET$/;
const OUTPUT_MAX_BYTES = 64 * 1024 * 1024;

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

interface Outcome {
  exitCode: number;
  timedOut: boolean;
  runtimeError?: string;
  stdout: string;
  stderr: string;
}

/** The docker client sees the host environment minus every secret-shaped variable. */
export function scrubbedEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && !SECRET_ENV.test(name)) env[name] = value;
  }
  return env;
}

/** The environment of a host or vm command: CI=1 as in the container, the round's own HOME, and the HOST_ENV variables of this process. */
function hostEnv(roundDir: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = join(roundDir, HOST_HOME_DIR);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = { CI: '1', HOME: home };
  for (const name of HOST_ENV) {
    if (source[name] !== undefined) env[name] = source[name];
  }
  return env;
}

export function runtimeCall(runtime: ContainerRuntime, args: readonly string[], input?: string, timeoutMs?: number): SpawnSyncReturns<string> {
  return spawnSync(runtime, [...args], {
    encoding: 'utf8',
    env: scrubbedEnv(),
    input,
    timeout: timeoutMs,
    // The limit is for a hung client, which may also ignore SIGTERM; spawnSync would then keep waiting.
    killSignal: 'SIGKILL',
    maxBuffer: OUTPUT_MAX_BYTES,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

const CONTAINER_RUNTIMES: readonly string[] = ['docker', 'podman'];

function readGate(roundDir: string): ContainerGate {
  const path = join(roundDir, 'boundary-gate.json');
  if (!existsSync(path)) throw new Error('container round has no boundary-gate.json; run start first');
  const gate = JSON.parse(readFileSync(path, 'utf8')) as ContainerGate;
  // The gate's runtime is the binary that exec runs, so only the runtimes start can write are accepted.
  if (!CONTAINER_RUNTIMES.includes(gate.runtime)) throw new Error('boundary-gate.json runtime must be docker or podman');
  return gate;
}

/**
 * The consent of a host, vm or microvm round, or undefined for a container round. The consent is the record prepare wrote in the user's
 * OMC state directory, outside every repository, and the round's boundary.json must equal the approval in it. The PR code writes inside the round, so a
 * boundary.json that names host or vm without a record is refused, and so is a record for another round, or one whose mode or
 * head disagrees with its approval.
 */
export function consentOf(roundDir: string): RoundConsent | undefined {
  const boundaryPath = join(roundDir, 'boundary.json');
  const boundary: unknown = existsSync(boundaryPath) ? JSON.parse(readFileSync(boundaryPath, 'utf8')) : undefined;
  const consent = readConsent(roundDir);
  if (consent === undefined) {
    const mode = (boundary as { mode?: unknown } | undefined)?.mode;
    if (mode === 'host' || mode === 'vm' || mode === 'microvm') throw new Error(`${mode} round has no consent from prepare; its commands do not run`);
    return undefined;
  }
  if (consent.roundDir !== realpathSync(roundDir)) throw new Error(`consent record names another round: ${consent.roundDir}`);
  if ((consent.mode !== 'host' && consent.mode !== 'vm' && consent.mode !== 'microvm') || consent.approval.mode !== consent.mode || consent.approval.head !== consent.headSha) {
    throw new Error('consent record does not agree on mode and head; its commands do not run');
  }
  if (JSON.stringify(boundary) !== JSON.stringify(consent.approval)) {
    throw new Error('boundary.json does not match the approval prepare recorded; its commands do not run');
  }
  return consent;
}

/** The clone's path inside the container: its host path, or a fixed one on a Windows host. */
function cloneInContainer(roundDir: string): string {
  return process.platform === 'win32' ? WINDOWS_CLONE_MOUNT : join(roundDir, 'clone');
}

/** Builds and starts the detached container, writes the nonce into it, and writes the gate and boundary files. */
export function startContainer(options: {
  context: PrepareContext;
  runtime: ContainerRuntime;
  uid: number;
  gid: number;
  image?: string;
  runTimeoutMs?: number;
}): ContainerGate {
  const { context, runtime } = options;
  // A host or vm round keeps its approved mode: start must not write a container gate over it.
  if (context.executionApproval.mode !== 'container') {
    throw new Error(`start is for container rounds only; this round runs in ${context.executionApproval.mode} mode`);
  }
  const image = options.image ?? CONTAINER_IMAGE;
  const runTimeoutMs = options.runTimeoutMs ?? RUN_TIMEOUT_MS;
  const name = `omc-verify-${context.pr}-${basename(context.roundDir)}`;
  const argv = buildContainerRunArgv({
    // A root caller has no uid to keep in a rootless Podman user namespace, so keep-id is left out.
    ...(options.uid === 0 ? { keepId: false as const } : {}),
    // Podman copies its proxy variables into the container unless told not to: the host's proxy address must not reach PR code.
    ...(runtime === 'podman' ? { httpProxy: false as const } : {}),
    name,
    runtime,
    image,
    workspace: join(context.roundDir, 'clone'),
    mountPoint: cloneInContainer(context.roundDir),
    envNames: FORWARDED_ENV,
    env: { CI: '1' },
    mounts: [],
    maskGit: false,
    uid: options.uid,
    gid: options.gid,
    tty: false,
    // A foreground `run` holds this call until the container ends, and the sleeping container never ends.
    detach: true,
    providerArgv: ['sleep', 'infinity'],
  });
  const run = runtimeCall(runtime, argv, undefined, runTimeoutMs);
  if (run.status !== 0) {
    // A failed or timed-out run may have created the container already: remove it by name.
    runtimeCall(runtime, ['rm', '-f', name], undefined, REMOVE_TIMEOUT_MS);
    if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
      throw new Error(
        `container start failed: ${runtime} run did not finish within ${runTimeoutMs / 1000}s; ` +
          `pull the image first (${runtime} pull ${image}), then run start again`,
      );
    }
    throw new Error(`container start failed: ${(run.stderr ?? run.error?.message ?? '').trim()}`);
  }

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
    // The gate is not written yet, so stopRound could not find this container: remove it here.
    runtimeCall(runtime, ['rm', '-f', name]);
    throw error;
  }
}

function outcomeOf(result: SpawnSyncReturns<string>): Outcome {
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' || result.status === 124;
  const runtimeFailed = result.error !== undefined && !timedOut;
  return {
    exitCode: timedOut ? 124 : runtimeFailed ? 125 : (result.status ?? 1),
    timedOut,
    runtimeError: runtimeFailed ? (result.error?.message ?? 'unknown') : undefined,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

/** Writes the next logs/exec-<n>.log of the round: the optional header lines first, then the command, its output and exit code. */
function writeExecLog(roundDir: string, header: readonly string[], argv: readonly string[], timeoutSec: number, outcome: Outcome): ExecResult {
  const logsDir = join(roundDir, 'logs');
  mkdirSync(logsDir, { recursive: true });
  const logFile = `exec-${readdirSync(logsDir).filter((file) => file.startsWith('exec-')).length + 1}.log`;
  const body = [
    ...header,
    `$ ${argv.join(' ')}`,
    ...(outcome.timedOut ? [`timed out after ${timeoutSec}s`] : []),
    ...(outcome.runtimeError !== undefined ? [`runtime error: ${outcome.runtimeError}`] : []),
    outcome.stdout,
    outcome.stderr,
    `exit ${outcome.exitCode}`,
    '',
  ].join('\n');
  writeFileSync(join(logsDir, logFile), body);
  return { exitCode: outcome.exitCode, logFile };
}

/** Runs one command for a container round, in its started container, after checking the nonce. */
function execInGate(options: { roundDir: string; timeoutSec: number; argv: readonly string[] }): ExecResult {
  const gate = readGate(options.roundDir);
  const nonceRead = runtimeCall(gate.runtime, ['exec', gate.name, 'sh', '-c', `cat "$HOME/${NONCE_FILE}"`]);
  if (nonceRead.status !== 0) throw new Error(`container nonce read failed: ${(nonceRead.stderr ?? nonceRead.error?.message ?? '').trim()}`);
  const nonce = nonceRead.stdout.trim();
  if (sha256Hex(nonce) !== gate.nonceSha256) throw new Error('container nonce does not match boundary-gate.json');

  // `timeout` runs inside the container, so the command itself is stopped; 124 is its timeout exit code. The host-side
  // limit is only a backstop for a docker client that hangs.
  const result = runtimeCall(
    gate.runtime,
    ['exec', '-w', cloneInContainer(options.roundDir), gate.name, 'timeout', '-k', '5', String(options.timeoutSec), ...options.argv],
    undefined,
    (options.timeoutSec + 10) * 1000,
  );
  return writeExecLog(options.roundDir, [`container-nonce: ${nonce}`], options.argv, options.timeoutSec, outcomeOf(result));
}

/**
 * Runs one command for a host or vm round on this machine, in the PR clone, with the HOST_ENV environment only. The command
 * leads its own process group and the time limit kills the whole group, so the command's children do not outlive it.
 */
async function execOnHost(options: { roundDir: string; timeoutSec: number; argv: readonly string[] }): Promise<ExecResult> {
  const [command, ...args] = options.argv;
  if (command === undefined) throw new Error('exec needs a command');
  const outcome = await new Promise<Outcome>((resolveOutcome) => {
    const child = spawn(command, args, {
      cwd: join(options.roundDir, 'clone'),
      env: hostEnv(options.roundDir),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let timedOut = false;
    let runtimeError: string | undefined;
    let bytes = 0;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const killGroup = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const collect = (chunks: Buffer[]) => (chunk: Buffer): void => {
      bytes += chunk.length;
      if (bytes > OUTPUT_MAX_BYTES) {
        runtimeError ??= `output exceeded ${OUTPUT_MAX_BYTES} bytes`;
        killGroup();
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    // Omc's own signals stop the command too: its group is killed, and the call settles with a runtime error.
    const signals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const onSignal = (signal: NodeJS.Signals): void => {
      runtimeError ??= `interrupted by ${signal}`;
      killGroup();
    };
    let settled = false;
    let limit: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    const settle = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      clearTimeout(grace);
      for (const signal of signals) process.off(signal, onSignal);
      // A process that left the group can keep the output pipes open; the output read so far is the output.
      child.stdout.destroy();
      child.stderr.destroy();
      resolveOutcome({
        exitCode: timedOut ? 124 : runtimeError !== undefined ? 125 : (code ?? 1),
        timedOut,
        runtimeError,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    };
    for (const signal of signals) process.on(signal, onSignal);
    limit = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, options.timeoutSec * 1000);
    // The command has exited, so its group is stopped; its pipes get a short grace to drain before the call settles.
    child.on('exit', (code) => {
      killGroup();
      grace = setTimeout(() => settle(code), EXIT_GRACE_MS);
    });
    child.on('error', (error) => {
      runtimeError = error.message;
    });
    child.on('close', (code) => settle(code));
  });
  return writeExecLog(options.roundDir, [], options.argv, options.timeoutSec, outcome);
}

/**
 * Runs one command for the round, with its numbered exec log: in the started container for a container round, on this
 * machine in the PR clone for a host or vm round.
 */
export async function execInRound(options: { roundDir: string; timeoutSec: number; argv: readonly string[] }): Promise<ExecResult> {
  if (options.argv.length === 0) throw new Error('exec needs a command');
  const consent = consentOf(options.roundDir);
  if (consent?.mode === 'microvm') throw new Error('microvm round: its commands run in the VM, not here; exec them with --execution microvm');
  return consent ? execOnHost(options) : execInGate(options);
}

/** The mode that boundary.json names, or undefined when the round has no boundary.json. */
function boundaryModeOf(roundDir: string): unknown {
  const boundaryPath = join(roundDir, 'boundary.json');
  if (!existsSync(boundaryPath)) return undefined;
  return (JSON.parse(readFileSync(boundaryPath, 'utf8')) as { mode?: unknown } | null)?.mode;
}

/**
 * Removes the round's container by name; a container that is already gone is not an error. A host, vm or waived round has none.
 * A waived round has no gate, so it is recognised by boundary.json alone. Once a gate exists the container is removed, whatever
 * boundary.json says, because the PR code can rewrite boundary.json.
 */
export function stopRound(roundDir: string): void {
  // A round with a gate and no consent is a container round. Its container goes before boundary.json is read: the PR code can
  // rewrite boundary.json to host, vm or unreadable JSON, and consentOf would refuse that before the container was removed.
  if (readConsent(roundDir) === undefined && existsSync(join(roundDir, 'boundary-gate.json'))) {
    removeGateContainer(roundDir);
    return;
  }
  // A host or vm round has no container, but the PR code wrote into its home inside the round: that directory is removed.
  // consentOf has checked that roundDir is the round the consent names.
  if (consentOf(roundDir)) {
    rmSync(join(roundDir, HOST_HOME_DIR), { recursive: true, force: true });
    return;
  }
  if (!existsSync(join(roundDir, 'boundary-gate.json')) && boundaryModeOf(roundDir) === 'waived') return;
  removeGateContainer(roundDir);
}

/** Removes the container that the round's gate names, with the runtime the gate records. */
function removeGateContainer(roundDir: string): void {
  const gate = readGate(roundDir);
  runtimeCall(gate.runtime, ['rm', '-f', gate.name]);
}

function listFiles(dir: string, root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (!(dir === root && CODE_DIRS.test(entry)) && path !== join(root, HOST_HOME_DIR)) files.push(...listFiles(path, root));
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

/** The git object ids of a round's context: the only 40-digit hex strings an artifact may carry. */
export interface ScanContext {
  headSha: string;
  baseSha: string;
  productionCommits: readonly string[];
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// The chunks that hold the compressed picture (IDAT, and fdAT in an animation): their bytes are pixels, not text.
const PNG_PICTURE_CHUNKS = new Set(['IDAT', 'fdAT']);

/**
 * The text of a PNG that a secret can hide in: the data of every chunk except the picture chunks, and the bytes after IEND.
 * A file whose chunks do not parse, or that has no IEND, is returned whole, so a broken file is searched in full.
 */
function pngText(file: Buffer): string {
  if (!file.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return file.toString('latin1');
  const parts: string[] = [];
  let pos = PNG_SIGNATURE.length;
  // A chunk is a 4-byte length, a 4-byte type, the data and a 4-byte CRC; the CRC is not read.
  while (pos + 8 <= file.length) {
    const length = file.readUInt32BE(pos);
    const type = file.toString('latin1', pos + 4, pos + 8);
    const end = pos + 12 + length;
    if (end > file.length) break;
    if (!PNG_PICTURE_CHUNKS.has(type)) parts.push(file.toString('latin1', pos + 8, pos + 8 + length));
    pos = end;
    if (type === 'IEND') {
      parts.push(file.toString('latin1', end));
      // Joined with a line end: no rule matches across a line end, so no match runs from one part into the next.
      return parts.join('\n');
    }
  }
  return file.toString('latin1');
}

/**
 * Names (relative to the round) of PR-produced artifacts in which maskSecrets changes the text. A PNG file is uploaded
 * as it is, so its text is checked too (see pngText), with the narrow maskHighConfidenceSecrets profile: this finds a secret
 * stored as plain bytes (a text chunk, data appended after IEND), not one that shows in the picture.
 * The report's `Verified head`, mutations.json and the per-commit list carry git object ids of the round's own context, and
 * those are let through. Any other 40- or 64-digit hex string is treated as a possible secret.
 */
export function scanArtifacts(roundDir: string, context: ScanContext): string[] {
  const nonceHash = gateNonceHash(roundDir);
  const known = new Set([context.headSha, context.baseSha, ...context.productionCommits]);
  const flagged: string[] = [];
  for (const path of listFiles(roundDir, roundDir)) {
    const name = relative(roundDir, path);
    if (HOST_FILES.has(name)) continue;
    if (path.endsWith('.png')) {
      const pngContent = pngText(readFileSync(path));
      if (maskHighConfidenceSecrets(pngContent) !== pngContent) flagged.push(name);
      continue;
    }
    const raw = readFileSync(path, 'utf8');
    // Only the host's own nonce line is left out: a line whose value hashes to the gate's nonce hash.
    const text = STRUCTURED_FILES.has(name)
      ? structuredStrings(raw)
      : raw.split('\n').filter((line) => !isGateNonceLine(line, nonceHash)).join('\n');
    const withoutIds = text.replace(GIT_ID, (id) => (known.has(id) ? 'KNOWN-GIT-ID' : id));
    if (maskSecrets(withoutIds) !== withoutIds) flagged.push(name);
  }
  return flagged.sort();
}

function isGateNonceLine(line: string, nonceHash: string | undefined): boolean {
  const match = /^container-nonce: (\S+)$/.exec(line);
  return match !== null && nonceHash !== undefined && sha256Hex(match[1]) === nonceHash;
}

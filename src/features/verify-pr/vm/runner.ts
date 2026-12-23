/**
 * One VM round. The host stages the round bundle, fixes the manifest (and checks an optional digest pin before
 * anything starts), serves the inputs and collects the output over the host channels, and launches the VMM with an
 * environment that holds PATH only. The guest's logs are written into the round as logs/exec-N-head.log and
 * logs/exec-N-base.log, one pair per exec.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import type { PrepareContext } from '../prepare.js';
import { listenForOutput, serveInputs, stageBundle, type ChannelServer, type GuestLog, type GuestOutput, type OutputChannel } from './channel.js';
import {
  buildVmmInvocation,
  INPUT_PORT,
  INPUT_SCHEMA,
  manifestSha256,
  manifestText,
  MAX_SCENARIO_BYTES,
  newEntropyHex,
  OUTPUT_PORT,
  parseManifest,
  roundDeadlineMs,
  type VmConfig,
} from './plan.js';

/** After the VMM exits, the guest still gets this long to return its logs. */
const EXIT_GRACE_MS = 2000;

export interface VmRunResult {
  manifestSha256: string;
  headExit: number;
  baseExit: number;
  /** Round-relative names of this exec's log files. */
  logs: { head: string; base: string };
}

export interface VmRunOptions {
  roundDir: string;
  context: PrepareContext;
  config: VmConfig;
  /** Scenario script: run with sh in the head checkout and again in the base checkout. */
  scriptPath: string;
  /** Deadline for the whole round; defaults to roundDeadlineMs(config.timeoutSec). */
  deadlineMs?: number;
}

/** Runs the scenario in both checkouts of one prepared round. Protocol and VMM failures throw; the scenario's own exit codes are returned. */
export async function runVmRound(options: VmRunOptions): Promise<VmRunResult> {
  const { roundDir, context } = options;
  if (context.executionApproval.mode !== 'microvm') {
    throw new Error(`not a microvm round: the approval mode is ${context.executionApproval.mode}`);
  }
  const scenario = readFileSync(options.scriptPath);
  if (scenario.length === 0 || scenario.length > MAX_SCENARIO_BYTES) {
    throw new Error(`scenario script must be 1 to ${MAX_SCENARIO_BYTES} bytes`);
  }
  for (const asset of [options.config.kernel, options.config.rootfs]) {
    if (!existsSync(asset)) throw new Error(`VM asset is missing: ${asset}`);
  }
  // The host reads the VMM, kernel and root image: a path the PR code can write would let it swap them before the VMM starts.
  // The checks and the VMM config use real paths, so a symlink cannot point them elsewhere after the check.
  const binary = resolveBinary(options.config);
  const config: VmConfig = { ...options.config, kernel: realpathSync(options.config.kernel), rootfs: realpathSync(options.config.rootfs) };
  assertOutsideWritableTrees('VMM', binary, roundDir);
  assertOutsideWritableTrees('kernel', config.kernel, roundDir);
  assertOutsideWritableTrees('rootfs', config.rootfs, roundDir);
  // Short directory under /tmp: UDS paths are length-limited, and the directory is removed in every case.
  const work = mkdtempSync('/tmp/omc-vm-');
  const socketBase = join(work, 'vsock');
  const configPath = join(work, 'vmm.json');
  let inputs: ChannelServer | undefined;
  let outputs: OutputChannel | undefined;
  let vmm: RunningVmm | undefined;
  try {
    const clone = join(roundDir, 'clone');
    ensureBaseCommit(clone, context.baseSha);
    const bundle = await stageBundle({
      clone,
      baseOid: context.baseSha,
      headOid: context.headSha,
      dest: join(work, 'round.bundle'),
      budgetBytes: config.maxBundleBytes,
    });
    // The run id comes from the entropy, not from the round directory, so a pinned manifest digest holds across rounds.
    const entropyHex = config.entropyHex ?? newEntropyHex();
    const manifest = parseManifest({
      schemaVersion: INPUT_SCHEMA,
      runId: `pr${context.pr}-${entropyHex.slice(0, 16)}`,
      repository: context.repo,
      pr: context.pr,
      baseOid: context.baseSha,
      headOid: context.headSha,
      bundleSha256: bundle.sha256,
      bundleBytes: bundle.bytes,
      entropyHex,
      timeoutSec: config.timeoutSec,
    });
    const digest = manifestSha256(manifest);
    if (config.manifestSha256 !== undefined && config.manifestSha256 !== digest) {
      throw new Error(`manifest digest ${digest} does not match manifestSha256; the pin is stale`);
    }
    const invocation = buildVmmInvocation(config, { socketBase, configPath });
    outputs = await listenForOutput(`${socketBase}_${OUTPUT_PORT}`);
    inputs = await serveInputs(`${socketBase}_${INPUT_PORT}`, {
      manifest: Buffer.from(manifestText(manifest)),
      scenario,
      bundlePath: bundle.path,
      bundleBytes: bundle.bytes,
    });
    writeFileSync(configPath, invocation.configText, { mode: 0o600 });
    vmm = launchVmm(binary, invocation.args);
    const deadlineMs = options.deadlineMs ?? roundDeadlineMs(config.timeoutSec);
    const output = await awaitOutput(outputs.result, vmm, deadlineMs);
    return writeLogs(roundDir, basename(options.scriptPath), output, digest);
  } finally {
    vmm?.stop();
    await inputs?.close();
    await outputs?.close();
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * The round clone gets its refs from the cache, which holds the PR refs as they were when the cache was made. A base
 * commit that landed later is not there, so the exact commit is fetched from the cache's origin (the PR repository)
 * into the cache, then from the cache into the clone. The round then has the base commit whatever the cache holds.
 * Both fetches are forced: the cache ref keeps the previous round's base, which need not be an ancestor of this one.
 */
function ensureBaseCommit(clone: string, baseOid: string): void {
  if (spawnSync('git', ['-C', clone, 'cat-file', '-e', `${baseOid}^{commit}`], { stdio: 'ignore', windowsHide: true }).status === 0) return;
  const cache = execFileSync('git', ['-C', clone, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', windowsHide: true }).trim();
  execFileSync('git', ['-C', cache, 'fetch', '-q', '--', 'origin', `+${baseOid}:refs/omc/fetch/base`], { stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['-C', clone, 'fetch', '-q', '--', cache, '+refs/omc/fetch/base:refs/omc/fetch/base'], { stdio: 'pipe', windowsHide: true });
}

interface RunningVmm {
  exited: Promise<number | null>;
  diagnostics(): string;
  stop(): void;
}

/** The VMM binary: the first executable of that name in an absolute host PATH entry, by its real path, so the file checked is the file started. A relative entry is skipped, since the PR code could write under it. */
function resolveBinary(config: VmConfig): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, config.vmm);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch {
      // not here; keep looking
    }
  }
  throw new Error(`${config.vmm} is not an executable in an absolute PATH entry`);
}

/** git's message outside any repository: the one failure that leaves no working tree to protect. */
const NOT_A_REPOSITORY = /not a git repository/;
/** A listing of a large repository runs to megabytes; execFileSync's 1 MiB default would fail the round on it. */
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/** Runs one git command for the working-tree check. Outside a repository it returns undefined; any other failure throws with git's reason. */
function gitForTrees(args: string[]): string | undefined {
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    env: { ...process.env, LC_ALL: 'C' },
    windowsHide: true,
  });
  if (result.status === 0) return result.stdout;
  if (result.error === undefined && NOT_A_REPOSITORY.test(result.stderr)) return undefined;
  const reason = result.error?.message ?? (result.stderr.trim() || `exit status ${result.status}`);
  throw new Error(`git ${args.join(' ')} failed, so the working trees of this repository cannot be checked: ${reason}`);
}

/**
 * The real trees the PR code can write to: the rounds directory (each round and its clone sit there, so another round's
 * clone is covered too), and every working tree of the repository this process runs in, including the top level, which
 * a repository with a separate git directory keeps apart from its listed worktrees. A listed tree that no longer exists
 * cannot be written, so it is skipped.
 */
function writableTrees(roundDir: string): string[] {
  const trees = [dirname(realpathSync(roundDir))];
  const listing = gitForTrees(['worktree', 'list', '--porcelain']);
  if (listing === undefined) return trees;
  const toplevel = gitForTrees(['rev-parse', '--show-toplevel'])?.trim();
  const listed = listing.split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
  for (const tree of toplevel ? [toplevel, ...listed] : listed) {
    if (existsSync(tree)) trees.push(realpathSync(tree));
  }
  return trees;
}

/** Refuses a file the host reads when its real path lies in a tree the PR code can write; a symlink or a /proc alias names its target. */
export function assertOutsideWritableTrees(label: string, path: string, roundDir: string): void {
  const real = realpathSync(path);
  for (const tree of writableTrees(roundDir)) {
    if (real === tree || real.startsWith(tree + sep)) {
      throw new Error(`VM ${label} lies in ${tree}, which the PR code can write; put it outside the rounds directory and every working tree`);
    }
  }
}

/** Starts the VMM with PATH as its only environment variable. Its console output is discarded; stderr is kept for diagnostics. */
function launchVmm(binary: string, args: string[]): RunningVmm {
  const child: ChildProcess = spawn(binary, args, {
    env: { PATH: process.env.PATH ?? '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
  });
  child.on('error', (error) => {
    stderr += error.message;
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once('close', (code) => resolve(code));
    child.once('error', () => resolve(null));
  });
  return {
    exited,
    diagnostics: () => (stderr.trim() ? `: ${stderr.trim()}` : ''),
    stop: () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    },
  };
}

/** Waits for the guest's output frame, a deadline, or a VMM that exits without sending one. */
async function awaitOutput(result: Promise<GuestOutput>, vmm: RunningVmm, timeoutMs: number): Promise<GuestOutput> {
  let settled = false;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(() => reject(new Error(`VM round timed out after ${timeoutMs / 1000}s`)), timeoutMs);
  });
  const gone = vmm.exited.then(() => new Promise<never>((_, reject) => {
    if (settled) return; // nobody waits on this any more
    graceTimer = setTimeout(() => reject(new Error(`the VMM exited before the guest returned its logs${vmm.diagnostics()}`)), EXIT_GRACE_MS);
  }));
  try {
    return await Promise.race([result, deadline, gone]);
  } finally {
    settled = true;
    clearTimeout(deadlineTimer);
    clearTimeout(graceTimer);
  }
}

/** Writes one exec's pair of logs. The number follows the pairs already in the round, and an existing log is never overwritten. */
function writeLogs(roundDir: string, scriptName: string, output: GuestOutput, digest: string): VmRunResult {
  const dir = join(roundDir, 'logs');
  mkdirSync(dir, { recursive: true });
  const exec = readdirSync(dir).filter((file) => /^exec-\d+-head\.log$/.test(file)).length + 1;
  const head = `exec-${exec}-head.log`;
  const base = `exec-${exec}-base.log`;
  writeLog(join(dir, head), scriptName, 'head', output.head, digest);
  writeLog(join(dir, base), scriptName, 'base', output.base, digest);
  return {
    manifestSha256: digest,
    headExit: output.head.exitCode,
    baseExit: output.base.exitCode,
    logs: { head: `logs/${head}`, base: `logs/${base}` },
  };
}

function writeLog(path: string, scriptName: string, side: string, entry: GuestLog, digest: string): void {
  writeFileSync(path, [`$ sh ${scriptName} in ${side}`, `manifest-sha256: ${digest}`, entry.log, `exit ${entry.exitCode}`, ''].join('\n'), { flag: 'wx' });
}

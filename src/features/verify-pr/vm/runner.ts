/**
 * One VM round. The host stages the round bundle, fixes the manifest (and checks an optional digest pin before
 * anything starts), serves the inputs and collects the output over the host channels, and launches the VMM with an
 * environment that holds PATH only. The guest's logs are written into the round as logs/head.log and logs/base.log.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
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
  type VmConfig,
} from './plan.js';

/** After the VMM exits, the guest still gets this long to return its logs. */
const EXIT_GRACE_MS = 2000;

export interface VmRunResult {
  manifestSha256: string;
  headExit: number;
  baseExit: number;
  /** Round-relative names of the log files. */
  logs: { head: string; base: string };
}

export interface VmRunOptions {
  roundDir: string;
  context: PrepareContext;
  config: VmConfig;
  /** Scenario script: run with sh in the head checkout and again in the base checkout. */
  scriptPath: string;
}

/** Runs the scenario in both checkouts of one prepared round. Protocol and VMM failures throw; the scenario's own exit codes are returned. */
export async function runVmRound(options: VmRunOptions): Promise<VmRunResult> {
  const { roundDir, context, config } = options;
  if (context.executionApproval.mode !== 'vm') {
    throw new Error(`not a vm round: the approval mode is ${context.executionApproval.mode}`);
  }
  const scenario = readFileSync(options.scriptPath);
  if (scenario.length === 0 || scenario.length > MAX_SCENARIO_BYTES) {
    throw new Error(`scenario script must be 1 to ${MAX_SCENARIO_BYTES} bytes`);
  }
  for (const asset of [config.kernel, config.rootfs]) {
    if (!existsSync(asset)) throw new Error(`VM asset is missing: ${asset}`);
  }
  // Short directory under /tmp: UDS paths are length-limited, and the directory is removed in every case.
  const work = mkdtempSync('/tmp/omc-vm-');
  const socketBase = join(work, 'vsock');
  const configPath = join(work, 'vmm.json');
  let inputs: ChannelServer | undefined;
  let outputs: OutputChannel | undefined;
  let vmm: RunningVmm | undefined;
  try {
    const bundle = await stageBundle({
      clone: join(roundDir, 'clone'),
      baseOid: context.baseSha,
      headOid: context.headSha,
      dest: join(work, 'round.bundle'),
      budgetBytes: config.maxBundleBytes,
    });
    const manifest = parseManifest({
      schemaVersion: INPUT_SCHEMA,
      runId: basename(roundDir),
      repository: context.repo,
      pr: context.pr,
      baseOid: context.baseSha,
      headOid: context.headSha,
      bundleSha256: bundle.sha256,
      bundleBytes: bundle.bytes,
      entropyHex: config.entropyHex ?? newEntropyHex(),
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
    if (invocation.configText !== undefined) writeFileSync(configPath, invocation.configText, { mode: 0o600 });
    vmm = launchVmm(config, invocation.args);
    const output = await awaitOutput(outputs.result, vmm, config.timeoutSec * 1000);
    return writeLogs(roundDir, basename(options.scriptPath), output, digest);
  } finally {
    vmm?.stop();
    await inputs?.close();
    await outputs?.close();
    rmSync(work, { recursive: true, force: true });
  }
}

interface RunningVmm {
  exited: Promise<number | null>;
  diagnostics(): string;
  stop(): void;
}

/** The VMM binary: the configured absolute path, or the first executable of that name on the host PATH. */
function resolveBinary(config: VmConfig): string {
  if (config.binary !== undefined) return config.binary;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, config.vmm);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not here; keep looking
    }
  }
  throw new Error(`${config.vmm} is not an executable on PATH`);
}

/** Starts the VMM with PATH as its only environment variable. Its console output is discarded; stderr is kept for diagnostics. */
function launchVmm(config: VmConfig, args: string[]): RunningVmm {
  const child: ChildProcess = spawn(resolveBinary(config), args, {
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

function writeLogs(roundDir: string, scriptName: string, output: GuestOutput, digest: string): VmRunResult {
  const dir = join(roundDir, 'logs');
  mkdirSync(dir, { recursive: true });
  writeLog(join(dir, 'head.log'), scriptName, 'head', output.head);
  writeLog(join(dir, 'base.log'), scriptName, 'base', output.base);
  return {
    manifestSha256: digest,
    headExit: output.head.exitCode,
    baseExit: output.base.exitCode,
    logs: { head: 'logs/head.log', base: 'logs/base.log' },
  };
}

function writeLog(path: string, scriptName: string, side: string, entry: GuestLog): void {
  writeFileSync(path, [`$ sh ${scriptName} in ${side}`, entry.log, `exit ${entry.exitCode}`, ''].join('\n'));
}

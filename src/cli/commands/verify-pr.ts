/**
 * `omc verify-pr <op>`: deep verification of a PR in a container, the host side of the verify-pr skill.
 * Every subcommand refuses unless OMC_ENABLE_VERIFY_PR=1 is set. Exit codes follow the operation; the checker
 * returns 1 for a refused round, the gate returns 3 when another process owns it.
 */
import type { Command } from 'commander';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { getBuiltinSkill } from '../../features/builtin-skills/skills.js';
import { canonical, checkRound, sha256Hex } from '../../features/verify-pr/check.js';
import { prepareRound, watchStateDir, type ExecutionMode, EXECUTION_MODES, type PrepareContext } from '../../features/verify-pr/prepare.js';
import { consentOf, startContainer, execInRound, scanArtifacts, stopRound } from '../../features/verify-pr/container.js';
import { DEFAULT_MIRROR, JAVA_IMAGE, JavaRefusal, parseArm, runBattery, seedArm } from '../../features/verify-pr/java.js';
import { publishRound, secretFindings } from '../../features/verify-pr/publish.js';
import { MAX_TIMEOUT_SEC, parseVmConfig } from '../../features/verify-pr/vm/plan.js';
import { assertOutsideWritableTrees, runVmRound } from '../../features/verify-pr/vm/runner.js';
import { completeHead, releaseWatch, restartWatch, registerRound, runWatchGate } from '../../features/verify-pr/watch.js';
import { defaultLedgerPath } from '../../features/verification-ledger/ledger.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

export const VERIFY_PR_ENABLE_VARIABLE = 'OMC_ENABLE_VERIFY_PR';

function enabled(): boolean {
  if (process.env[VERIFY_PR_ENABLE_VARIABLE] === '1') return true;
  console.error(`verify-pr is off: set ${VERIFY_PR_ENABLE_VARIABLE}=1 to run it`);
  return false;
}

/** Wraps an action: refuses without the switch, then exits with the action's code. */
function guarded<T extends unknown[]>(action: (...args: T) => number | Promise<number>): (...args: T) => Promise<void> {
  return async (...args: T) => {
    if (!enabled()) process.exit(1);
    process.exit(await action(...args));
  };
}

function parseMode(value: string): ExecutionMode {
  if ((EXECUTION_MODES as readonly string[]).includes(value)) return value as ExecutionMode;
  throw new Error(`--execution must be one of ${EXECUTION_MODES.join(', ')}`);
}

function readContext(path: string): PrepareContext {
  return JSON.parse(readFileSync(path, 'utf8')) as PrepareContext;
}

function parseRuntime(value: string): 'docker' | 'podman' {
  if (value !== 'docker' && value !== 'podman') throw new Error('--runtime must be docker or podman');
  return value;
}

/** Runs a Java action: a refusal prints its message and returns its exit code; any other error returns 1. */
async function javaAction(run: () => number | Promise<number>): Promise<number> {
  try {
    return await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return error instanceof JavaRefusal ? error.exitCode : 1;
  }
}

function skillDigest(): string {
  return sha256Hex(getBuiltinSkill('verify-pr')?.template ?? '');
}

interface ExecOptions {
  timeout?: string;
  execution?: string;
  context?: string;
  script?: string;
  config?: string;
}

/** One scenario round in a VM. The boundary written by prepare must equal the host-held approval. */
async function execVmRound(dir: string, command: string[], options: ExecOptions): Promise<number> {
  if (command.length > 0) {
    throw new Error('--execution microvm takes no command: the --script file is run in head and in base');
  }
  if (!options.context || !options.script || !options.config) {
    throw new Error('--execution microvm needs --context, --script and --config');
  }
  const timeoutSec = options.timeout === undefined ? undefined : Number(options.timeout);
  if (timeoutSec !== undefined && (!Number.isSafeInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_TIMEOUT_SEC)) {
    throw new Error(`--timeout must be an integer from 1 to ${MAX_TIMEOUT_SEC} seconds`);
  }
  // Only the consent prepare wrote is an approval: a boundary.json or context.json that a PR wrote grants none.
  const consent = consentOf(dir);
  if (consent?.mode !== 'microvm') throw new Error('--execution microvm needs a round prepared with --execution microvm');
  const context = readContext(options.context);
  if (realpathSync(context.roundDir) !== consent.roundDir || context.pr !== consent.pr || context.round !== consent.round
    || context.headSha !== consent.headSha || canonical(context.executionApproval) !== canonical(consent.approval)) {
    throw new Error('context.json does not match the consent prepare recorded for this round');
  }
  const configPath = realpathSync(options.config);
  assertOutsideWritableTrees('config', configPath, dir);
  const config = parseVmConfig(readFileSync(configPath, 'utf8'));
  const result = await runVmRound({
    roundDir: dir,
    context,
    config: timeoutSec === undefined ? config : { ...config, timeoutSec },
    scriptPath: options.script,
  });
  console.log(`manifest sha256: ${result.manifestSha256}`);
  console.log(`log: ${result.logs.head} exit ${result.headExit}`);
  console.log(`log: ${result.logs.base} exit ${result.baseExit}`);
  return 0;
}

export function verifyPrCommand(program: Command): Command {
  const group = program
    .command('verify-pr')
    .description('Verify a pull request in a container and publish the checked verdict (requires OMC_ENABLE_VERIFY_PR=1)');

  group
    .command('check <dir>')
    .description('Check a round directory against its host-held context')
    .requiredOption('--context <file>', 'context.json written by prepare')
    .requiredOption('--context-sha256 <hash>', 'SHA-256 of the context file as prepare reported it')
    .action(guarded((dir: string, options: { context: string; contextSha256: string }) => {
      const result = checkRound(dir, { contextPath: options.context, contextSha256: options.contextSha256 });
      console.log(result.lines.join('\n'));
      return result.code;
    }));

  group
    .command('prepare <pr>')
    .description('Pin a PR head into a round and write context.json')
    .requiredOption('--repo <owner/repo>', 'repository of the PR (always explicit)')
    .requiredOption('--execution <mode>', 'container, vm, microvm, host or waived')
    .option('--trust-pr-head', 'accept the PR head as trusted on this host (host, vm and microvm only)')
    .option('--approval <permalink>', 'approval comment permalink (host, vm and microvm only)')
    .option('--reason <text>', 'where the PR code runs instead of the host (waived only)')
    .requiredOption('--context-out <file>', 'where to write context.json')
    .option('--watch', 'register the round with the watch gate first')
    .action(guarded(async (pr: string, options: { repo: string; execution: string; trustPrHead?: boolean; approval?: string; reason?: string; contextOut: string; watch?: boolean }) => {
      const omcRoot = getOmcRoot();
      const result = prepareRound({
        pr: Number(pr),
        repo: options.repo,
        execution: parseMode(options.execution),
        trustPrHead: options.trustPrHead,
        approval: options.approval,
        reason: options.reason,
        contextOut: options.contextOut,
        omcRoot,
        cacheRoot: join(homedir(), '.cache', 'omc-verify', 'repo-cache'),
        watch: options.watch,
      });
      console.log(`round: ${result.roundDir}`);
      console.log(`digest: ${result.digest}`);
      if (result.context.executionApproval.mode === 'vm') {
        console.log('vm: the operator declares that this machine is a disposable virtual machine; OMC does not create or check it');
      }
      return 0;
    }));

  group
    .command('start')
    .description('Start the isolated container for a prepared container round')
    .requiredOption('--context <file>', 'context.json of a container round')
    .option('--runtime <runtime>', 'docker or podman', 'docker')
    .action(guarded((options: { context: string; runtime: string }) => {
      if (options.runtime !== 'docker' && options.runtime !== 'podman') throw new Error('--runtime must be docker or podman');
      startContainer({
        context: readContext(options.context),
        runtime: options.runtime,
        uid: process.getuid?.() ?? 1000,
        gid: process.getgid?.() ?? 1000,
      });
      return 0;
    }));

  group
    .command('exec <dir> [command...]')
    .description('Run one command of the PR in the round: in its container, or on this machine for a vm or host round; its output goes to a log in the round. With --execution microvm, run the --script scenario in a microVM instead (exits 0 once both logs are written)')
    .option('--timeout <seconds>', 'time limit: per command (default 600), per scenario run in a VM (default from vm.json)')
    .option('--execution <mode>', 'microvm to run the scenario in a microVM; without it the command runs in the round')
    .option('--context <file>', 'context.json of the microvm round (microvm only)')
    .option('--script <file>', 'scenario script run in head and base (microvm only)')
    .option('--config <file>', 'VM run config JSON (microvm only)')
    .action(guarded(async (dir: string, command: string[] = [], options: ExecOptions) => {
      if (options.execution === 'microvm') return execVmRound(dir, command, options);
      if (options.execution !== undefined) throw new Error('--execution must be microvm; without it exec runs the command in the round');
      if (options.context !== undefined || options.script !== undefined || options.config !== undefined) {
        throw new Error('--context, --script and --config are for --execution microvm');
      }
      if (command.length === 0) throw new Error('exec needs a command to run in the round');
      const result = await execInRound({ roundDir: dir, timeoutSec: Number(options.timeout ?? 600), argv: command });
      console.log(`log: logs/${result.logFile} exit ${result.exitCode}`);
      return result.exitCode;
    }));

  group
    .command('stop <dir>')
    .description('Remove the round container; a vm, microvm or host round has none')
    .action(guarded((dir: string) => {
      stopRound(dir);
      return 0;
    }));

  group
    .command('scan <dir>')
    .description('Report artifacts that contain secret-shaped text; git ids named by the context are not secrets')
    .requiredOption('--context <file>', 'context.json written by prepare')
    .action(guarded((dir: string, options: { context: string }) => {
      const findings = secretFindings(scanArtifacts(dir, readContext(options.context)));
      for (const name of findings.refusing) console.log(`secret-like text in ${name}`);
      for (const name of findings.warnings) console.log(`warning: secret-like text in ${name}; logs are not posted`);
      return findings.refusing.length === 0 ? 0 : 1;
    }));

  group
    .command('publish <dir>')
    .description('Post the checked round as a PR comment and record it in the verification ledger')
    .requiredOption('--context <file>', 'context.json written by prepare')
    .requiredOption('--digest <hash>', 'SHA-256 of the context file')
    .option('--ledger <file>', 'ledger path (default: the OMC state ledger)')
    .action(guarded(async (dir: string, options: { context: string; digest: string; ledger?: string }) => {
      const context = readContext(options.context);
      const result = await publishRound({
        roundDir: dir,
        pr: context.pr,
        repo: context.repo,
        contextPath: options.context,
        digest: options.digest,
        ledgerPath: options.ledger ?? defaultLedgerPath(),
        omcVersion: getRuntimePackageVersion(),
        skillDigest: skillDigest(),
      });
      console.log(result.lines.join('\n'));
      return result.code;
    }));

  group
    .command('watch-gate <pr>')
    .description('Watch a PR head: prints resync <sha> or stop <merged|closed>; silence starts no turn')
    .requiredOption('--repo <owner/repo>', 'repository of the PR')
    .option('--once', 'poll one time and exit')
    .option('--start', 'register a new round and print its sequence number')
    .option('--complete <sha>', 'mark an in-flight head verified')
    .option('--release', 'give the in-flight heads back so the next poll resyncs them')
    .option('--reset-cursor', 'with --release: forget the verified heads too')
    .option('--restart', 'clear the in-flight and deferred heads')
    .action(guarded(async (pr: string, options: { repo: string; once?: boolean; start?: boolean; complete?: string; release?: boolean; resetCursor?: boolean; restart?: boolean }) => {
      const number = Number(pr);
      const stateDir = watchStateDir(getOmcRoot());
      if (options.start) {
        console.log(`round ${registerRound(stateDir, number).seq}`);
        return 0;
      }
      if (options.complete) {
        completeHead(stateDir, number, options.complete);
        return 0;
      }
      if (options.release) {
        releaseWatch(stateDir, number, { resetCursor: options.resetCursor === true });
        return 0;
      }
      if (options.restart) {
        restartWatch(stateDir, number);
        return 0;
      }
      return runWatchGate({ stateDir, pr: number, repo: options.repo, once: options.once, print: (line) => console.log(line) });
    }));

  const java = group
    .command('java')
    .description('Java profile: a Maven repository seeded per arm in a container, and the offline battery (waived rounds only)');

  java
    .command('seed <dir>')
    .description('Seed the Maven repository of one arm from its sanitized copy in a container')
    .requiredOption('--context <file>', 'context.json of a waived round')
    .requiredOption('--arm <arm>', 'head or base')
    .option('--image <ref>', 'container image, pinned by digest', JAVA_IMAGE)
    .option('--mirror <url>', 'https Maven mirror the seed settings name', DEFAULT_MIRROR)
    .option('--runtime <runtime>', 'docker or podman', 'docker')
    .action(guarded((dir: string, options: { context: string; arm: string; image: string; mirror: string; runtime: string }) => javaAction(() => {
      const marker = seedArm({
        roundDir: resolve(dir),
        context: readContext(options.context),
        arm: parseArm(options.arm),
        runtime: parseRuntime(options.runtime),
        image: options.image,
        mirror: options.mirror,
      });
      console.log(`seeded ${marker.arm} at ${marker.sha}`);
      return 0;
    })));

  java
    .command('battery <dir> [mavenArgs...]')
    .description('Run Maven offline with --network none against the seeded repository of one arm (read-only unless --row)')
    .requiredOption('--context <file>', 'context.json of a waived round')
    .requiredOption('--arm <arm>', 'head or base')
    .option('--row <name>', 'a writing row: runs on its own read-write copy of the repository')
    .option('--image <ref>', 'container image, pinned by digest', JAVA_IMAGE)
    .option('--runtime <runtime>', 'docker or podman', 'docker')
    .option('--timeout <seconds>', 'time limit for the command', '600')
    .action(guarded((dir: string, mavenArgs: string[], options: { context: string; arm: string; row?: string; image: string; runtime: string; timeout: string }) => javaAction(() => {
      const result = runBattery({
        roundDir: resolve(dir),
        context: readContext(options.context),
        arm: parseArm(options.arm),
        runtime: parseRuntime(options.runtime),
        image: options.image,
        timeoutSec: Number(options.timeout),
        mavenArgs,
        writableRow: options.row,
      });
      console.log(`log: logs/${result.logFile} exit ${result.exitCode}`);
      return result.exitCode;
    })));

  return group;
}

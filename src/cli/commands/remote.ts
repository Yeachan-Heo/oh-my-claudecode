/**
 * `omc remote`: the grants and the live runs of the remote task runner on this host (scripts/remote-serve.mjs). A grant
 * is an authorized ssh key whose forced command runs the runner under the grant name. `grant` prints that line, `allow` and
 * `deny` set the operations a grant may run, `list` shows the live runs, and `revoke` stops the runs of one grant and takes
 * away its operations beyond task. Removing the line from authorized_keys stops new runs.
 */

import { Command } from 'commander';
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import {
  GRANT_OPS,
  GRANT_PATTERN,
  dropGrantOps,
  explicitGrantOps,
  listLiveRuns,
  revokeGrant,
  setGrantOp,
} from '../../../scripts/lib/remote-runs.mjs';

const PUBLIC_KEY_PATTERN = /^(ssh|ecdsa|sk)-\S+ [A-Za-z0-9+/=]+( \S.*)?$/;

/** The runner script of this install. The bundled CLI runs from bridge/, the source and dist from their own folders. */
function runnerScript(): string {
  const start = typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
  for (const dir of [start, join(start, '..'), join(start, '..', '..'), join(start, '..', '..', '..')]) {
    const candidate = join(dir, 'scripts', 'remote-serve.mjs');
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('scripts/remote-serve.mjs was not found next to this OMC install');
}

function invalidGrantName(name: string): boolean {
  if (GRANT_PATTERN.test(name)) return false;
  console.error('the grant name must be 1 to 64 letters, digits, "_" or "-"');
  return true;
}

function formatOps(ops: string[]): string {
  return ops.length === 0 ? 'none' : ops.join(', ');
}

function grantLine(name: string, options: { pubkey?: string; worker?: boolean }): number {
  if (invalidGrantName(name)) return 1;
  const script = runnerScript();
  if (/['"]/.test(script)) {
    console.error('the install path has a quote character, which the forced command cannot hold');
    return 1;
  }
  const ops = explicitGrantOps(name);
  if (ops !== undefined) console.error(`grant ${name} allows: ${formatOps(ops)}`);
  const flags = options.worker ? 'restrict,pty' : 'restrict';
  const prefix = `command="node '${script}' --grant ${name}",${flags}`;
  if (options.pubkey === undefined) {
    console.log(`${prefix} <public key>`);
    return 0;
  }
  const key = readFileSync(options.pubkey, 'utf8').trim();
  if (!PUBLIC_KEY_PATTERN.test(key)) {
    console.error('the file must hold one public key line');
    return 1;
  }
  console.log(`${prefix} ${key}`);
  return 0;
}

function listRuns(): number {
  const runs = listLiveRuns();
  if (runs.length === 0) console.log('no live runs');
  for (const run of runs) {
    console.log(`${run.grant}  ${run.id}  pid ${run.pid}  since ${run.started}  ${run.workspace}`);
  }
  return 0;
}

function setOpCommand(name: string, op: string, allowed: boolean): number {
  if (invalidGrantName(name)) return 1;
  if (!GRANT_OPS.includes(op)) {
    console.error(`unknown operation ${op}; known: ${GRANT_OPS.join(', ')}`);
    return 1;
  }
  const ops = setGrantOp(name, op, allowed);
  console.log(`grant ${name} now allows: ${formatOps(ops)}`);
  if (allowed && op === 'overview') {
    console.log(
      'This key can now read, on this computer: the session names and directories, what each agent waits on, the questions of queue items, the last answers, ultragoal goal titles and failure reasons, the names of blocked missions and of teams, and the last three terminal lines of a team worker with no transcript answer, unless it is a Claude worker with no recorded conversation.',
    );
    console.log(
      'Off-record sessions are left out, with their workers and mission items. Goal titles, goal failure reasons and team names are not filtered by off-record. A forced ssh command does not see CLAUDE_CONFIG_DIR, so the overview reads ~/.claude/settings.json; a custom OMC_JEV_LOG_DIR must be in the env block of that file, or the overview does not see the off-record markers.',
    );
  }
  if (allowed && op === 'worker') {
    console.log(
      `Worker operations also need the key line from omc remote grant ${name} --worker (restrict,pty) and a remote-ceiling.json of bypassPermissions.`,
    );
  }
  return 0;
}

function revokeRuns(name: string): number {
  if (invalidGrantName(name)) return 1;
  // The permissions go first, so a start cannot slip in between the stop and the removal. A failure to drop them still stops the runs,
  // and is raised after the runs have been reported.
  let dropped = false;
  let dropFailed: { error: unknown } | undefined;
  try {
    dropped = dropGrantOps(name);
  } catch (error) {
    dropFailed = { error };
  }
  const { stopped, unstopped } = revokeGrant(name);
  console.log(
    `stopped ${stopped} run${stopped === 1 ? '' : 's'} of grant ${name}; remove its line from authorized_keys to stop new runs`,
  );
  for (const run of unstopped) {
    console.log(`not stopped: pid ${run.pid} (run ${run.id}): ${run.reason}`);
  }
  if (dropFailed !== undefined) throw dropFailed.error;
  if (dropped) console.log(`removed the extra permissions of grant ${name}`);
  // A run that is still alive after revoke is not a success.
  return unstopped.length > 0 ? 1 : 0;
}

/** Runs a command and maps a thrown error to a message and exit code 1. Sets the exit code only when it is not 0. */
function guard(task: () => number): void {
  let code: number;
  try {
    code = task();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    code = 1;
  }
  if (code !== 0) process.exitCode = code;
}

export function remoteCommand(): Command {
  const cmd = new Command('remote');
  cmd.description('Manage the grants and live runs of the remote task runner on this host');

  cmd
    .command('grant <name>')
    .description('Print the authorized_keys line that gives an ssh key the runner under this grant name')
    .option('--pubkey <file>', 'public key file to put on the line')
    .option('--worker', 'print the line with restrict,pty, so the key may attach to a worker terminal')
    .action((name: string, options: { pubkey?: string; worker?: boolean }) => {
      guard(() => grantLine(name, options));
    });

  cmd
    .command('allow <name> <op>')
    .description('Let a grant run one more operation: task, overview or worker')
    .action((name: string, op: string) => {
      guard(() => setOpCommand(name, op, true));
    });

  cmd
    .command('deny <name> <op>')
    .description('Stop a grant from running an operation: task, overview or worker')
    .action((name: string, op: string) => {
      guard(() => setOpCommand(name, op, false));
    });

  cmd
    .command('list')
    .description('List the live remote runs')
    .action(() => {
      guard(() => listRuns());
    });

  cmd
    .command('revoke <name>')
    .description('Stop the live runs of a grant and take away its operations beyond task')
    .action((name: string) => {
      guard(() => revokeRuns(name));
    });

  return cmd;
}

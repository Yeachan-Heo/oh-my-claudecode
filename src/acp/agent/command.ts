/**
 * `omc acp agent` behind the CLI: --status and --check print and exit, otherwise the agent serves
 * the editor on stdio.
 */
import type { Readable, Writable } from 'node:stream';
import { assertAcpAgentEnabled } from './config.js';
import { runAcpAgent } from './protocol.js';
import { acpAgentChecks, acpAgentStatus } from './status.js';

export interface AcpAgentCommandOptions {
  status?: boolean;
  check?: boolean;
  json?: boolean;
}

export interface AcpAgentCommandIo {
  input?: Readable;
  output?: Writable;
  env?: NodeJS.ProcessEnv;
}

export async function runAcpAgentCommand(options: AcpAgentCommandOptions, io: AcpAgentCommandIo = {}): Promise<void> {
  const env = io.env ?? process.env;

  if (options.status) {
    const status = acpAgentStatus(env);
    console.log(options.json ? JSON.stringify(status, null, 2) : `ACP agent: ${status.status}`);
    return;
  }

  if (options.check) {
    const checks = await acpAgentChecks(env);
    if (options.json) {
      console.log(JSON.stringify(checks, null, 2));
    } else {
      for (const check of checks) console.log(`${check.ok ? 'ok' : 'FAIL'} ${check.name}: ${check.detail}`);
    }
    if (checks.some((check) => !check.ok)) process.exitCode = 1;
    return;
  }

  assertAcpAgentEnabled(env);
  await runAcpAgent({ input: io.input ?? process.stdin, output: io.output ?? process.stdout, env });
}

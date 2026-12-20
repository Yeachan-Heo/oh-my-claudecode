/**
 * `omc acp agent` behind the CLI: --status and --check print and exit, otherwise the agent serves
 * the editor on stdio.
 */
import { readFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { resolve } from 'node:path';
import { parseGraphDescriptor } from '../../graph/descriptor.js';
import type { GraphDescriptor } from '../../graph/types.js';
import { loadConfig } from '../../config/loader.js';
import { AcpError } from '../jsonrpc.js';
import { assertAcpAgentEnabled } from './config.js';
import { resolveSessionProfile } from './profile.js';
import { runAcpAgent } from './protocol.js';
import { acpAgentChecks, acpAgentStatus } from './status.js';

export interface AcpAgentCommandOptions {
  status?: boolean;
  check?: boolean;
  json?: boolean;
  /** Name of a model profile whose model, permission mode and role apply to the sessions. */
  profile?: string;
  /** Path of a graph descriptor (JSON): each prompt runs it once. */
  graph?: string;
}

export interface AcpAgentCommandIo {
  input?: Readable;
  output?: Writable;
  env?: NodeJS.ProcessEnv;
  /** Working directory for the profile lookup and the graph path. Default: the process directory. */
  cwd?: string;
}

/** Reads and validates the graph descriptor of --graph. */
function readGraphDescriptor(file: string): GraphDescriptor {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new AcpError('ACP_CONFIG_INVALID', `cannot read the graph descriptor ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return parseGraphDescriptor(raw);
  } catch (error) {
    throw new AcpError('ACP_CONFIG_INVALID', `invalid graph descriptor ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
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
  const cwd = io.cwd ?? process.cwd();
  const profile = options.profile === undefined ? undefined : resolveSessionProfile(loadConfig(cwd), options.profile);
  const graph = options.graph === undefined ? undefined : readGraphDescriptor(resolve(cwd, options.graph));
  await runAcpAgent({
    input: io.input ?? process.stdin,
    output: io.output ?? process.stdout,
    env,
    ...(profile === undefined ? {} : { profile }),
    ...(graph === undefined ? {} : { graph }),
  });
}

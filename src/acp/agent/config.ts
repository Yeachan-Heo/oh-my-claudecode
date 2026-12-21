/**
 * The ACP agent (OMC as a server for an editor) and the omc serve HTTP server. Both are off unless
 * OMC_ACP_AGENT is exactly "1". The status envelope follows the claw-code g011 contract (MIT).
 */
import { AcpError } from '../jsonrpc.js';

/** The ACP protocol version this agent speaks. */
export const ACP_PROTOCOL_VERSION = 1;

export function isAcpAgentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_ACP_AGENT === '1';
}

export function assertAcpAgentEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (!isAcpAgentEnabled(env)) {
    throw new AcpError('ACP_AGENT_DISABLED', 'The ACP agent is off. Set OMC_ACP_AGENT=1 to use omc acp agent or omc serve.');
  }
}

/** The bearer token omc serve requires on every /v1 request. */
export function serveToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OMC_SERVE_TOKEN;
}

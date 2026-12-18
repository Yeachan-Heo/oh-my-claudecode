import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { commandExists } from '../../tools/lsp/servers.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { ACP_PROTOCOL_VERSION, isAcpAgentEnabled } from './config.js';

export interface AcpAgentStatus {
  schema_version: '1.0';
  kind: 'acp';
  status: 'enabled' | 'disabled';
  supported: true;
  enabled: boolean;
  protocol: {
    name: 'ACP';
    version: number;
    json_rpc: true;
    serve_starts_daemon: false;
  };
}

export interface AcpAgentCheck {
  name: string;
  ok: boolean;
  detail: string;
}

/** The envelope editor probes and CI read. supported and json_rpc are true: the agent does serve JSON-RPC. */
export function acpAgentStatus(env: NodeJS.ProcessEnv = process.env): AcpAgentStatus {
  const enabled = isAcpAgentEnabled(env);
  return {
    schema_version: '1.0',
    kind: 'acp',
    status: enabled ? 'enabled' : 'disabled',
    supported: true,
    enabled,
    protocol: { name: 'ACP', version: ACP_PROTOCOL_VERSION, json_rpc: true, serve_starts_daemon: false },
  };
}

/**
 * What the agent needs before a session can run: the SDK loads, the claude binary is on PATH, and
 * a login exists. The login check looks for an API key or the credentials file; it does not read them.
 */
export async function acpAgentChecks(env: NodeJS.ProcessEnv = process.env): Promise<AcpAgentCheck[]> {
  const checks: AcpAgentCheck[] = [];
  try {
    await import('@anthropic-ai/claude-agent-sdk');
    checks.push({ name: 'sdk', ok: true, detail: '@anthropic-ai/claude-agent-sdk loads' });
  } catch (error) {
    checks.push({ name: 'sdk', ok: false, detail: error instanceof Error ? error.message : String(error) });
  }

  const onPath = commandExists('claude');
  checks.push({ name: 'claude', ok: onPath, detail: onPath ? 'claude is on PATH' : 'claude is not on PATH' });

  const hasKey = typeof env.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY !== '';
  const hasCredentials = existsSync(join(getClaudeConfigDir(), '.credentials.json'));
  const loggedIn = hasKey || hasCredentials;
  checks.push({
    name: 'login',
    ok: loggedIn,
    detail: loggedIn ? 'an API key or Claude Code credentials are present' : 'no API key and no Claude Code credentials file found',
  });
  return checks;
}

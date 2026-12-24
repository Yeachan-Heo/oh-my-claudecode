/**
 * One `claude -p` run of the A2A channel, shared by the guard and the core. The run gets no MCP servers, no user or project
 * settings and no slash commands (ISOLATED_ARGS, as in safeCallArgs of scripts/provider/lib/claude-child.cjs). Its environment
 * is childEnv of the same file: no OMC hooks, no provider or ANTHROPIC_* variables, no team identity and no provider shim on
 * PATH. The message goes on stdin.
 */

import { spawn } from 'node:child_process';
import { providerLib } from '../../scripts/lib/provider-lib.mjs';

const { childEnv } = providerLib('claude-child.cjs') as { childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv };

/** Arguments every A2A run shares; the caller adds its tools, permission mode and session flags. */
export const ISOLATED_ARGS = [
  '--strict-mcp-config',
  '--mcp-config',
  '{"mcpServers":{}}',
  '--setting-sources',
  '',
  '--disable-slash-commands',
];

export interface ClaudeRun {
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  input: string;
  timeoutMs: number;
}

/**
 * Runs `claude` once and resolves with its exit code, stdout and stderr. It rejects on a start error, and after the time limit when the
 * child has been killed with SIGKILL. A child that exits before it reads its stdin is not an error here: the exit code decides.
 */
export function runClaude(run: ClaudeRun): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      action();
    };
    const child = spawn('claude', run.args, { env: childEnv(run.env), cwd: run.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      settle(() => reject(new Error('the claude run timed out')));
    }, run.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.stdin.on('error', () => {
      // EPIPE when the child exits before it reads the input: the exit code decides the outcome.
    });
    child.on('error', (error) => settle(() => reject(error)));
    child.on('close', (code) => settle(() => resolve({ code, stdout, stderr })));
    child.stdin.end(run.input);
  });
}

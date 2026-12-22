/**
 * One `claude -p` run of the A2A channel, shared by the guard and the core. The run gets no MCP servers, no user or project
 * settings, no slash commands and no OMC hooks (DISABLE_OMC=1), and no ANTHROPIC_* variables from the environment. This is the
 * same isolation as safeCallArgs and childEnv in scripts/provider/lib/claude-child.cjs. The message goes on stdin.
 */

import { spawn } from 'node:child_process';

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

/** The environment of a run: the caller's without ANTHROPIC_* variables, with the advisor tool and OMC hooks off. */
export function isolatedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(clean)) if (/^ANTHROPIC_/.test(key)) delete clean[key];
  clean.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = '1';
  clean.DISABLE_OMC = '1';
  return clean;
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
    const child = spawn('claude', run.args, { env: isolatedEnv(run.env), cwd: run.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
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

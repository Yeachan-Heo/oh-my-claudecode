/**
 * One `claude -p` run of the A2A channel, shared by the guard and the core. The run gets no MCP servers, no user or project
 * settings and no slash commands (ISOLATED_ARGS, as in safeCallArgs of scripts/provider/lib/claude-child.cjs). Its environment
 * is childEnv of the same file: no OMC hooks, no provider or ANTHROPIC_* variables, no team identity and no provider shim on
 * PATH. CLAUDE_CODE_OAUTH_TOKEN is kept: the run uses the login of `claude`, and this token may be the only one a server has.
 * The message goes on stdin.
 */

import { spawn } from 'node:child_process';
import { providerLib } from '../../scripts/lib/provider-lib.mjs';

interface ClaudeChild {
  childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  childBinary(env: NodeJS.ProcessEnv): string;
}

interface Settings {
  starterCommand(program: string, args: string[], options: { env: NodeJS.ProcessEnv }): { file: string; args: string[] };
}

let claudeChild: ClaudeChild | null = null;
let settings: Settings | null = null;

// Loaded on first use: a bundle running alone has no scripts/provider/lib beside it.
function claudeChildLib(): ClaudeChild {
  claudeChild ??= providerLib('claude-child.cjs') as ClaudeChild;
  return claudeChild;
}

function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return claudeChildLib().childEnv(env);
}

function starterCommand(program: string, args: string[], env: NodeJS.ProcessEnv): { file: string; args: string[] } {
  settings ??= providerLib('settings.cjs') as Settings;
  return settings.starterCommand(program, args, { env });
}

/** Arguments every A2A run shares; the caller adds its tools, permission mode and session flags. */
export const ISOLATED_ARGS = [
  '--strict-mcp-config',
  '--mcp-config',
  '{"mcpServers":{}}',
  '--setting-sources',
  '',
  '--disable-slash-commands',
];

/** childEnv removes every credential variable; the login token of `claude` (`claude setup-token`) goes back in. */
function runEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const token = env.CLAUDE_CODE_OAUTH_TOKEN;
  return token ? { ...childEnv(env), CLAUDE_CODE_OAUTH_TOKEN: token } : childEnv(env);
}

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
    const env = runEnv(run.env);
    // Windows: claude installed by npm is only claude.cmd, which spawn cannot start; starterCommand runs its script with node.
    const invocation = starterCommand(claudeChildLib().childBinary(run.env), run.args, env);
    const child = spawn(invocation.file, invocation.args, { env, cwd: run.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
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

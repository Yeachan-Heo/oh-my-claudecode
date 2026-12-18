/**
 * One isolated `claude -p` run: a single prompt on stdin, the answer on stdout, no tools, no MCP servers, no saved
 * session. Used where a background step turns outside text into a document (meeting notes), so the model that reads
 * that text cannot act on the machine. The text it reads goes in the untrusted-content envelope (frameUntrusted).
 */

import { spawn } from 'child_process';

const OUTPUT_MAX_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

export interface IsolatedClaudeOptions {
  systemPrompt: string;
  model: string;
  /** Written to stdin. */
  input: string;
  timeoutMs?: number;
  maxTurns?: number;
  env?: NodeJS.ProcessEnv;
}

/** The argv of an isolated run. `--tools ""` alone leaves MCP tools in place, so MCP is disabled as well. */
export function isolatedClaudeArgs(systemPrompt: string, model: string, maxTurns = 3): string[] {
  return [
    '-p',
    '--model',
    model,
    '--tools',
    '',
    '--disallowedTools',
    'mcp__*',
    '--strict-mcp-config',
    '--max-turns',
    String(maxTurns),
    '--permission-prompts',
    'none',
    '--no-session-persistence',
    '--system-prompt',
    systemPrompt,
  ];
}

/** Resolves with the model's answer. Rejects on a non-zero exit, a timeout, or an answer over the size cap. */
export function runIsolatedClaude(options: IsolatedClaudeOptions): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const args = isolatedClaudeArgs(options.systemPrompt, options.model, options.maxTurns);
  return new Promise<string>((resolve, reject) => {
    const child = spawn('claude', args, {
      env: { ...(options.env ?? process.env), DISABLE_OMC: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    const finish = (error: Error | null, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value ?? '');
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error(`claude run timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > OUTPUT_MAX_BYTES) {
        child.kill('SIGTERM');
        finish(new Error('claude output is over the size limit'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => finish(error));
    child.on('close', (code) => {
      if (code === 0) finish(null, Buffer.concat(chunks).toString('utf8'));
      else finish(new Error(`claude exited with code ${code}: ${stderr.trim()}`));
    });
    child.stdin.on('error', () => {
      // A run that exits before reading stdin reports through its exit code.
    });
    child.stdin.end(options.input);
  });
}

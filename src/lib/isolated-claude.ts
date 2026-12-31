/**
 * One isolated `claude -p` run: a single prompt on stdin, the answer on stdout, no tools, no MCP servers, no saved
 * session. Used where a background step turns outside text into a document (meeting notes), so the model that reads
 * that text cannot call tools or MCP servers. Each run starts in a directory made for that run (mode 0700, removed
 * when the process exits) and loads only user settings: no project or local settings, so no hooks from a directory
 * the caller does not own. This is not a sandbox: user settings still load, but no CLAUDE.md files do
 * (CLAUDE_CODE_DISABLE_CLAUDE_MDS=1).
 * The text it reads goes in the untrusted-content envelope (frameUntrusted).
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { claudeInvocation } from '../platform/claude-invocation.js';

const OUTPUT_MAX_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
/** After SIGTERM, a run that is still alive is killed with SIGKILL this long later. */
const KILL_GRACE_MS = 5_000;
const MAX_TURNS = 3;

export interface IsolatedClaudeOptions {
  systemPrompt: string;
  model: string;
  /** Written to stdin. */
  input: string;
  timeoutMs?: number;
}

/** A system prompt as claude takes it: the text in argv, or the file that holds it (`--system-prompt-file`). */
export type SystemPrompt = string | { file: string };

/**
 * The system prompt of a run. On Windows it is written to a file in the run directory, because cmd.exe cannot carry the line
 * breaks of an argument; the file is removed with that directory. Elsewhere the text stays in argv.
 */
export function systemPromptArg(dir: string, systemPrompt: string): SystemPrompt {
  if (process.platform !== 'win32') return systemPrompt;
  const file = join(dir, 'system-prompt.txt');
  writeFileSync(file, systemPrompt, { mode: 0o600 });
  return { file };
}

/**
 * The argv of an isolated run. `--tools ""` alone leaves MCP tools in place, so MCP is disabled as well. `maxTurns` null
 * leaves out `--max-turns`, for a process that serves many turns in one session.
 */
export function isolatedClaudeArgs(systemPrompt: SystemPrompt, model: string, maxTurns: number | null = MAX_TURNS): string[] {
  return [
    '-p',
    '--model',
    model,
    '--tools',
    '',
    '--disallowedTools',
    'mcp__*',
    '--strict-mcp-config',
    '--setting-sources',
    'user',
    ...(maxTurns === null ? [] : ['--max-turns', String(maxTurns)]),
    '--permission-prompts',
    'none',
    '--no-session-persistence',
    ...(typeof systemPrompt === 'string' ? ['--system-prompt', systemPrompt] : ['--system-prompt-file', systemPrompt.file]),
  ];
}

/**
 * Resolves with the model's answer. Rejects on a non-zero exit, a timeout, or an answer over the size cap. The run
 * directory is removed after the process exits, on every outcome.
 */
export function runIsolatedClaude(options: IsolatedClaudeOptions): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise<string>((resolve, reject) => {
    // mkdtemp picks a fresh random name and creates it with mode 0700, so no other user can pre-create or write into it.
    const dir = mkdtempSync(join(tmpdir(), 'omc-isolated-claude-'));
    const removeDir = (): void => rmSync(dir, { recursive: true, force: true });
    let child: ChildProcessWithoutNullStreams;
    try {
      const args = isolatedClaudeArgs(systemPromptArg(dir, options.systemPrompt), options.model);
      // On Windows claude is an npm .cmd shim, which only cmd.exe starts.
      const launch = claudeInvocation(args);
      // The text comes from outside, so the owner's CLAUDE.md files stay out: the answer must not repeat them.
      child = spawn(launch.command, launch.args, {
        cwd: dir,
        env: { ...process.env, DISABLE_OMC: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
      });
    } catch (error) {
      removeDir();
      throw error;
    }
    const stop = (): void => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
    };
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
      stop();
      finish(new Error(`claude run timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > OUTPUT_MAX_BYTES) {
        stop();
        finish(new Error('claude output is over the size limit'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      // Without a pid no process started, so nothing can write into the directory any more.
      if (child.pid === undefined) removeDir();
      finish(error);
    });
    child.on('close', (code) => {
      // The directory goes only after the process has exited: a run still alive after a timeout may still use it.
      removeDir();
      if (code === 0) finish(null, Buffer.concat(chunks).toString('utf8'));
      else finish(new Error(`claude exited with code ${code}: ${stderr.trim()}`));
    });
    child.stdin.on('error', () => {
      // A run that exits before reading stdin reports through its exit code.
    });
    child.stdin.end(options.input);
  });
}

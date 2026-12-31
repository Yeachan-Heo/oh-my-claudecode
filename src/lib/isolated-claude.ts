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
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { commandInvocation, findWindowsCommand } from '../../scripts/lib/windows-shim.mjs';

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

/** The program and arguments that spawn takes to start claude, with the flag its arguments need. */
export interface ClaudeLaunch {
  file: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

/**
 * How to start claude with `args`. Off Windows that is `claude` on PATH. On Windows the program is looked up first, so a missing
 * claude fails before anything starts, with ENOENT. An npm install (claude.cmd) starts through node and the script it names, so
 * the process that runs is claude itself and a kill reaches it; cmd.exe is used only for a command file that names no script.
 */
export function claudeLaunch(args: string[]): ClaudeLaunch {
  if (process.platform !== 'win32') return { file: 'claude', args, windowsVerbatimArguments: false };
  const program = findWindowsCommand('claude');
  if (program === null) {
    throw Object.assign(new Error('spawn claude ENOENT: claude is not on the PATH'), {
      code: 'ENOENT',
      syscall: 'spawn claude',
      path: 'claude',
    });
  }
  return commandInvocation(program, args);
}

/**
 * The argv of an isolated run. `--tools ""` alone leaves MCP tools in place, so MCP is disabled as well. `maxTurns` null
 * leaves out `--max-turns`, for a process that serves many turns in one session.
 */
export function isolatedClaudeArgs(systemPrompt: string, model: string, maxTurns: number | null = MAX_TURNS): string[] {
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
    '--system-prompt',
    systemPrompt,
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
      const launch = claudeLaunch(isolatedClaudeArgs(options.systemPrompt, options.model));
      // The text comes from outside, so the owner's CLAUDE.md files stay out: the answer must not repeat them.
      child = spawn(launch.file, launch.args, {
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

/**
 * One isolated `claude -p` run: a single prompt on stdin, the answer on stdout, no tools, no MCP servers, no saved
 * session. Used where a background step turns outside text into a document (meeting notes), so the model that reads
 * that text cannot call tools or MCP servers. Each run starts in a directory made for that run (mode 0700, removed
 * when the process exits) and loads only user settings: no project or local settings, so no hooks from a directory
 * the caller does not own. This is not a sandbox: user settings still load, but no CLAUDE.md files do
 * (CLAUDE_CODE_DISABLE_CLAUDE_MDS=1).
 * The text it reads goes in the untrusted-content envelope (frameUntrusted).
 */

import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { killProcessTreeSync } from '../platform/process-utils.js';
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

/** A system prompt as claude takes it: the text in argv, or the file that holds it (`--system-prompt-file`). */
export type SystemPrompt = string | { file: string };

/** The program and arguments that spawn takes to start claude, with the flag its arguments need. */
export interface ClaudeLaunch {
  file: string;
  args: string[];
  windowsVerbatimArguments: boolean;
  /** True when cmd.exe starts claude: the process that was started is then cmd.exe, and claude is its child. */
  viaCmd: boolean;
}

/**
 * How to start claude for a run in `dir`, with the arguments `argsFor` builds for the system prompt. Off Windows that is `claude` on
 * PATH. On Windows the program is looked up first, so a missing claude fails before anything starts, with ENOENT. An npm install
 * (claude.cmd) starts through node or through the native program it names, with the prompt in argv. Only a command file that names
 * neither (cmd.exe starts it) gets the prompt in a file of `dir`: cmd.exe cannot carry the line breaks of the prompt.
 */
export function claudeLaunch(dir: string, systemPrompt: string, argsFor: (prompt: SystemPrompt) => string[]): ClaudeLaunch {
  const program = process.platform === 'win32' ? findWindowsCommand('claude') : 'claude';
  if (program === null) {
    throw Object.assign(new Error('spawn claude ENOENT: claude is not on the PATH'), {
      code: 'ENOENT',
      syscall: 'spawn claude',
      path: 'claude',
    });
  }
  const viaCmd = startsThroughCmd(program);
  const prompt: SystemPrompt = viaCmd ? systemPromptFile(dir, systemPrompt) : systemPrompt;
  return { ...commandInvocation(program, argsFor(prompt)), viaCmd };
}

// commandInvocation starts a program through cmd.exe only with the arguments verbatim; with no arguments there is nothing to refuse.
function startsThroughCmd(program: string): boolean {
  return commandInvocation(program, []).windowsVerbatimArguments;
}

/** Writes the system prompt to a file of the run directory, readable by its owner only. */
function systemPromptFile(dir: string, systemPrompt: string): { file: string } {
  const file = join(dir, 'system-prompt.txt');
  writeFileSync(file, systemPrompt, { mode: 0o600 });
  return { file };
}

/** Kills the process of a run now. Through cmd.exe the process that was started is cmd.exe, which leaves claude running: its tree is killed. */
export function killClaude(child: ChildProcess, viaCmd: boolean): void {
  if (viaCmd && child.pid !== undefined) killProcessTreeSync(child.pid, 'SIGKILL');
  else child.kill('SIGKILL');
}

/**
 * Asks the process of a run to end: SIGTERM now, then SIGKILL after KILL_GRACE_MS, through the returned timer. Through cmd.exe there is
 * no grace: the tree is killed at once, and no timer is returned.
 */
export function stopClaude(child: ChildProcess, viaCmd: boolean): NodeJS.Timeout | undefined {
  if (viaCmd && child.pid !== undefined) {
    killClaude(child, viaCmd);
    return undefined;
  }
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
  timer.unref();
  return timer;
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
    let viaCmd = false;
    try {
      const launch = claudeLaunch(dir, options.systemPrompt, (prompt) => isolatedClaudeArgs(prompt, options.model));
      viaCmd = launch.viaCmd;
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
      stopClaude(child, viaCmd);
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

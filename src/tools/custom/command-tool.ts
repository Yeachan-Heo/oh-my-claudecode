/**
 * Custom tools that run a shell command from a JSON file: { name, description, command, params, timeoutMs }.
 *
 * Each parameter reaches the command only as an environment variable, and the JSON input as stdin. The command text
 * is checked once, when the file loads, with the Bash rules: the role guard's verify profile, and the intercept rules
 * in force (OMC_BASH_INTERCEPT). A refused command is not registered.
 */

import { spawn } from 'child_process';
import { z } from 'zod';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { bashInterceptRules, denyBashCommand } from '../../../scripts/lib/bash-intercept.mjs';
import { evaluateRoleBash } from '../../../scripts/lib/role-bash-guard.mjs';
import { killProcessTree, killProcessTreeSync } from '../../platform/process-utils.js';
import {
  CUSTOM_CALL_LIMIT_MS,
  CUSTOM_RESULT_LIMIT_BYTES,
  DESCRIPTION_LIMIT,
  NAME_PATTERN,
  errorResult,
  frameCustomResult,
  framedErrorResult,
} from './shared.js';

const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const PARAM_TYPES = ['string', 'number', 'boolean'] as const;

/**
 * Variables that the shell or a program reads to change how it runs. A parameter is set as a variable of the command, so
 * it may not take one of these names: PATH picks the programs, IFS splits the words, LD_* and NODE_OPTIONS load code.
 */
const RESERVED_VARIABLES = new Set([
  'PATH', 'HOME', 'SHELL', 'IFS', 'BASH_ENV', 'SHELLOPTS', 'BASHOPTS', 'CDPATH', 'GLOBIGNORE', 'TMPDIR', 'NODE_OPTIONS',
  'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP', 'PERL5OPT', 'RUBYOPT',
]);
const RESERVED_VARIABLE_PREFIXES = ['LD_', 'DYLD_', 'BASH_FUNC_'];

/** Whether a parameter may not take this name, because the shell or a program reads the variable. */
function isReservedVariable(name: string): boolean {
  return RESERVED_VARIABLES.has(name) || RESERVED_VARIABLE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

type ParamSpec = { type: (typeof PARAM_TYPES)[number]; description?: string; optional?: boolean };

/** The reason the Bash rules refuse a command text, or null when they accept it. */
export function commandRefusal(command: string, env: Record<string, string | undefined>): string | null {
  const verdict = evaluateRoleBash(command, 'verify');
  if (!verdict.ok) return verdict.reason;
  const denial = denyBashCommand(command, bashInterceptRules(env).rules);
  return denial ? denial.reason : null;
}

function paramField(name: string, spec: ParamSpec): z.ZodTypeAny {
  let field: z.ZodTypeAny =
    spec.type === 'string' ? z.string() : spec.type === 'number' ? z.number() : z.boolean();
  if (spec.optional) field = field.optional();
  if (spec.description) field = field.describe(spec.description);
  return field;
}

/**
 * The tool a command file describes, or the reason it is refused. Throws only for a value of the wrong JSON shape
 * that cannot be read at all.
 */
export function commandTool(
  raw: unknown,
  env: Record<string, string | undefined>,
): { ok: true; tool: ToolDef } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'the file holds no tool object' };
  const file = raw as Record<string, unknown>;
  if (typeof file.name !== 'string' || !NAME_PATTERN.test(file.name)) {
    return { ok: false, reason: 'name must match ^[a-z][a-z0-9_]{2,40}$' };
  }
  const name = file.name;
  if (typeof file.description !== 'string' || file.description.length > DESCRIPTION_LIMIT) {
    return { ok: false, reason: `description must be a string of at most ${DESCRIPTION_LIMIT} characters` };
  }
  if (typeof file.command !== 'string' || file.command.trim() === '') {
    return { ok: false, reason: 'command must be a non-empty string' };
  }
  const command = file.command;
  const refusal = commandRefusal(command, env);
  if (refusal !== null) return { ok: false, reason: refusal };

  const params = (file.params ?? {}) as Record<string, ParamSpec>;
  if (typeof params !== 'object' || Array.isArray(params)) return { ok: false, reason: 'params must be an object' };
  const shape: z.ZodRawShape = {};
  for (const [param, spec] of Object.entries(params)) {
    if (!ENV_NAME_PATTERN.test(param)) return { ok: false, reason: `param ${param} must be an uppercase variable name` };
    if (isReservedVariable(param)) return { ok: false, reason: `param ${param} is a reserved variable name` };
    if (!spec || !(PARAM_TYPES as readonly string[]).includes(spec.type)) {
      return { ok: false, reason: `param ${param} must have a type of string, number or boolean` };
    }
    shape[param] = paramField(param, spec);
  }

  const timeoutMs = file.timeoutMs ?? CUSTOM_CALL_LIMIT_MS;
  if (!Number.isInteger(timeoutMs) || (timeoutMs as number) < 1 || (timeoutMs as number) > CUSTOM_CALL_LIMIT_MS) {
    return { ok: false, reason: `timeoutMs must be an integer from 1 to ${CUSTOM_CALL_LIMIT_MS}` };
  }

  const object = z.object(shape);
  const declared = Object.keys(shape);
  return {
    ok: true,
    tool: {
      name,
      description: file.description,
      schema: shape,
      annotations: { destructiveHint: true },
      handler: async (args) => {
        const parsed = object.safeParse(args);
        if (!parsed.success) {
          return framedErrorResult(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '), name);
        }
        if (process.platform === 'win32') {
          return errorResult('Error: command tools need a POSIX shell and are not available on Windows');
        }
        const result = await runCommand(command, declared, parsed.data, timeoutMs as number);
        if (result.timedOut) return errorResult(`Error: timeout after ${timeoutMs} ms`);
        if (result.code !== 0) {
          return framedErrorResult(failureText(result), name, result.dropped.stdout + result.dropped.stderr);
        }
        return { content: [{ type: 'text', text: frameCustomResult(result.stdout.trim(), name, result.dropped.stdout) }] };
      },
    },
  };
}

/** The PIDs of the shells of the commands that run now; each one leads its own process group. */
const activeCommands = new Set<number>();

/** Kills the process group of every running command. The server calls it at shutdown, before it exits. */
export function killActiveCustomCommands(): void {
  for (const pid of activeCommands) killProcessTreeSync(pid, 'SIGKILL');
  activeCommands.clear();
}

type RunResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Bytes read past the limit and not kept, per stream. */
  dropped: { stdout: number; stderr: number };
  timedOut: boolean;
};

/**
 * The text of a command that exits non-zero: the exit code, then stderr, then stdout, all in one frame. stderr comes first
 * because it usually holds the reason; when the frame is full, the cut falls on the end of stdout.
 */
function failureText(result: RunResult): string {
  const sections = [`exit code ${result.code}`];
  const stderr = result.stderr.trim();
  const stdout = result.stdout.trim();
  if (stderr) sections.push(`stderr:\n${stderr}`);
  if (stdout) sections.push(`stdout:\n${stdout}`);
  return sections.join('\n');
}

/**
 * Runs the command with a POSIX shell in its own process group. The parameters are environment variables, the input
 * is written to stdin. At the limit the group is killed and the run ends as timed out, without waiting for the pipes.
 */
function runCommand(
  command: string,
  declared: readonly string[],
  input: Record<string, unknown>,
  timeoutMs: number,
): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Every declared parameter starts unset: an omitted one must not inherit the server's variable of the same name.
  for (const param of declared) delete env[param];
  for (const [param, value] of Object.entries(input)) {
    if (value !== undefined) env[param] = String(value);
  }
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: process.cwd(),
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const pid = child.pid;
    if (pid !== undefined) activeCommands.add(pid);
    const chunks: { stdout: Buffer[]; stderr: Buffer[] } = { stdout: [], stderr: [] };
    const kept = { stdout: 0, stderr: 0 };
    const dropped = { stdout: 0, stderr: 0 };
    let settled = false;
    const finish = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      if (pid !== undefined) activeCommands.delete(pid);
      clearTimeout(timer);
      resolve(result);
    };
    const collect = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      const part = chunk.subarray(0, Math.max(0, CUSTOM_RESULT_LIMIT_BYTES - kept[stream]));
      chunks[stream].push(part);
      kept[stream] += part.length;
      dropped[stream] += chunk.length - part.length;
    };
    const timer = setTimeout(() => {
      void killProcessTree(child.pid ?? 0, 'SIGKILL');
      finish({ code: null, stdout: '', stderr: '', dropped: { stdout: 0, stderr: 0 }, timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => collect('stdout', chunk));
    child.stderr.on('data', (chunk: Buffer) => collect('stderr', chunk));
    child.stdin.on('error', () => undefined); // the command may exit before it reads its input
    child.stdin.end(JSON.stringify(input));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      if (pid !== undefined) activeCommands.delete(pid);
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      finish({
        code,
        stdout: Buffer.concat(chunks.stdout).toString('utf8'),
        stderr: Buffer.concat(chunks.stderr).toString('utf8'),
        dropped,
        timedOut: false,
      });
    });
  });
}

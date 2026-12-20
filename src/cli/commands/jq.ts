/**
 * `omc jq`: jq with the program built in, for pipelines in Bash. The filter runs in the tool worker (the same run as the
 * jq_query tool, see src/tools/jq-tools.ts). Exit codes are jq's: 0 on success, 2 for a usage or input error, 3 for a
 * filter that does not compile, 5 for an error while it runs; 124 when the time limit is reached.
 */

import { resolve } from 'path';
import { JQ_DEFAULT_TIMEOUT_MS, readJqFile, runJq } from '../../tools/jq-tools.js';
import { ToolTaskTimeoutError } from '../../tools/run-in-worker.js';

export const JQ_USAGE =
  'Usage: omc jq [-r] [-c] [-s] [-n] [--arg name value] [--argjson name json] [--timeout ms] <filter> [file]';

const JQ_TIMEOUT_MAX_MS = 60000;

export interface JqCommandOptions {
  /** Directory the file argument is relative to. Default: the current directory. */
  cwd?: string;
  /** Reads the input when there is no file argument. Default: reads process.stdin. */
  readStdin?: () => Promise<string>;
}

export interface JqCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface ParsedJqArgs {
  filter: string;
  file?: string;
  raw: boolean;
  compact: boolean;
  slurp: boolean;
  nullInput: boolean;
  args: Record<string, string>;
  argjson: Record<string, string>;
  timeoutMs: number;
}

const FLAG_BY_SHORT: Record<string, 'raw' | 'compact' | 'slurp' | 'nullInput'> = {
  r: 'raw',
  c: 'compact',
  s: 'slurp',
  n: 'nullInput',
};
const FLAG_BY_LONG: Record<string, 'raw' | 'compact' | 'slurp' | 'nullInput'> = {
  '--raw-output': 'raw',
  '--compact-output': 'compact',
  '--slurp': 'slurp',
  '--null-input': 'nullInput',
};

/** The options of the command, or the message of the first problem. */
function parseJqArgs(argv: string[]): ParsedJqArgs | string {
  const parsed: ParsedJqArgs = {
    filter: '',
    raw: false,
    compact: false,
    slurp: false,
    nullInput: false,
    args: {},
    argjson: {},
    timeoutMs: JQ_DEFAULT_TIMEOUT_MS,
  };
  const positional: string[] = [];
  let endOfOptions = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (endOfOptions || !arg.startsWith('-')) {
      positional.push(arg);
    } else if (arg === '--') {
      endOfOptions = true;
    } else if (arg === '--arg' || arg === '--argjson') {
      const name = argv[i + 1];
      const value = argv[i + 2];
      if (name === undefined || value === undefined) return `${arg} needs a name and a value`;
      if (arg === '--arg') parsed.args[name] = value;
      else parsed.argjson[name] = value;
      i += 2;
    } else if (arg === '--timeout') {
      const value = argv[i + 1];
      const ms = value === undefined ? NaN : Number(value);
      if (!/^\d+$/.test(value ?? '') || !(ms >= 1 && ms <= JQ_TIMEOUT_MAX_MS)) {
        return `--timeout needs a number of ms from 1 to ${JQ_TIMEOUT_MAX_MS}`;
      }
      parsed.timeoutMs = ms;
      i += 1;
    } else if (arg in FLAG_BY_LONG) {
      parsed[FLAG_BY_LONG[arg]] = true;
    } else if (/^-[rcsn]+$/.test(arg)) {
      for (const letter of arg.slice(1)) parsed[FLAG_BY_SHORT[letter]] = true;
    } else {
      return `Unknown option: ${arg}`;
    }
  }

  if (positional.length === 0) return 'missing filter';
  if (positional.length > 2) return `too many arguments: ${positional.slice(2).join(' ')}`;
  parsed.filter = positional[0];
  parsed.file = positional[1];
  return parsed;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const usageError = (message: string): JqCommandResult => ({
  code: 2,
  stdout: '',
  stderr: `jq: ${message}\n${JQ_USAGE}\n`,
});

/** Runs `omc jq` with the arguments after the command name. stdout and stderr are returned, not written. */
export async function jqCommand(argv: string[], options: JqCommandOptions = {}): Promise<JqCommandResult> {
  const parsed = parseJqArgs(argv);
  if (typeof parsed === 'string') return usageError(parsed);

  // With -n jq does not read its input, so none is read here either.
  let input = 'null';
  if (!parsed.nullInput) {
    try {
      input =
        parsed.file === undefined
          ? await (options.readStdin ?? readAllStdin)()
          : readJqFile(resolve(options.cwd ?? process.cwd(), parsed.file));
    } catch (error) {
      return { code: 2, stdout: '', stderr: `jq: ${errorMessage(error)}\n` };
    }
  }

  try {
    const result = await runJq(
      {
        filter: parsed.filter,
        input,
        raw: parsed.raw,
        compact: parsed.compact,
        slurp: parsed.slurp,
        nullInput: parsed.nullInput,
        args: parsed.args,
        argjson: parsed.argjson,
      },
      parsed.timeoutMs,
    );
    return {
      code: result.exitCode,
      stdout: result.stdout === '' ? '' : `${result.stdout}\n`,
      stderr: result.stderr === '' ? '' : `${result.stderr}\n`,
    };
  } catch (error) {
    if (error instanceof ToolTaskTimeoutError) {
      return { code: 124, stdout: '', stderr: `jq: the time limit of ${parsed.timeoutMs} ms was reached\n` };
    }
    return { code: 2, stdout: '', stderr: `jq: ${errorMessage(error)}\n` };
  }
}

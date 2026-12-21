/**
 * `omc sparkshell`: runs one command without a shell and prints a short summary of its output, made by a model.
 *
 * The idea and the instructions are ported from oh-my-codex (templates/model-instructions/sparkshell-lightweight-AGENTS.md,
 * MIT); the instructions file is templates/sparkshell-instructions.md. The command is started with spawn and no shell,
 * its output is limited (the middle is cut with a marker) and masked before anything leaves the process, and the model is
 * called the way the provider advisor calls it (scripts/provider/lib/claude-child.cjs: no tools, no settings, no session).
 * The command is off unless OMC_SPARKSHELL=1 is set.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { runClaudeChild } from '../../../scripts/provider/lib/claude-child.cjs';

const INSTRUCTIONS_FILE = 'sparkshell-instructions.md';
const DEFAULT_MODEL = 'haiku';
const DEFAULT_MAX_BYTES = 262144;
const MODEL_TIMEOUT_MS = 20000;
const SUMMARY_MAX_BYTES = 1500;
const MATCH_LINES = 40;
const TAIL_LINES = 30;
const MATCH_PATTERN = /error|warn|fail|panic|Traceback/i;
const LINE_MAX_BYTES = 200;
const CUT_MARK = ' [...]';
// After the command exits, its output is read for this long: a background process that inherited the pipes keeps them open.
const EXIT_GRACE_MS = 500;

export const SPARKSHELL_USAGE = `Usage: omc sparkshell [--model <name>] [--max-bytes <n>] -- <command> [args...]
  Runs the command without a shell and prints its exit code and a short model summary of its output.
  Needs OMC_SPARKSHELL=1 (without it the exit code is 2). Default model: ${DEFAULT_MODEL}; default output limit: ${DEFAULT_MAX_BYTES} bytes.
  The exit code of omc sparkshell is 0 when the summary is printed; the command's own exit code is on the first line.`;

export interface SparkshellResult {
  code: number;
  stdout: string;
  stderr: string;
}

type Parsed = { command: string[]; model: string; maxBytes: number } | { usage: string } | { help: true };

/**
 * Options come before the command; `--` before the command is optional. `--help` or `-h` before the command asks for the usage;
 * after the command they belong to the command.
 */
function parseArgs(args: readonly string[]): Parsed {
  let model = DEFAULT_MODEL;
  let maxBytes = DEFAULT_MAX_BYTES;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      i++;
      break;
    }
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg !== '--model' && arg !== '--max-bytes') {
      if (arg.startsWith('-')) return { usage: `omc sparkshell: unknown option ${arg}` };
      break;
    }
    const value = args[++i];
    if (value === undefined) return { usage: `omc sparkshell: ${arg} needs a value` };
    if (arg === '--model') {
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(value)) return { usage: 'omc sparkshell: invalid model name' };
      model = value;
    } else {
      if (!/^[1-9]\d{0,8}$/.test(value)) return { usage: `omc sparkshell: --max-bytes needs a positive whole number` };
      maxBytes = Number(value);
    }
  }
  const command = args.slice(i);
  if (command.length === 0) return { usage: 'omc sparkshell: no command given' };
  return { command, model, maxBytes };
}

/**
 * Keeps the first half of the limit and the newest rest of it, so the start and the end of a long output stay
 * and the middle is cut with a marker. The output is never held above the limit.
 */
class OutputCollector {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private readonly head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  private dropped = 0;

  constructor(maxBytes: number) {
    this.headLimit = Math.floor(maxBytes / 2);
    this.tailLimit = maxBytes - this.headLimit;
  }

  push(chunk: Buffer): void {
    let rest = chunk;
    if (this.headBytes < this.headLimit) {
      const take = Math.min(rest.length, this.headLimit - this.headBytes);
      this.head.push(rest.subarray(0, take));
      this.headBytes += take;
      rest = rest.subarray(take);
    }
    if (rest.length === 0) return;
    this.tail.push(rest);
    this.tailBytes += rest.length;
    while (this.tail.length > 0 && this.tailBytes - this.tail[0].length >= this.tailLimit) {
      const first = this.tail.shift()!;
      this.tailBytes -= first.length;
      this.dropped += first.length;
    }
    if (this.tailBytes > this.tailLimit) {
      const excess = this.tailBytes - this.tailLimit;
      this.tail[0] = this.tail[0].subarray(excess);
      this.tailBytes -= excess;
      this.dropped += excess;
    }
  }

  text(): string {
    const head = Buffer.concat(this.head).toString('utf8');
    const tail = Buffer.concat(this.tail).toString('utf8');
    return this.dropped === 0 ? head + tail : `${head}\n[... ${this.dropped} bytes omitted ...]\n${tail}`;
  }
}

type RunOutcome = { code: number | null; signal: NodeJS.Signals | null; output: string } | { error: string };

/** Runs the command with no shell and its output collected up to maxBytes. A start error is returned, never thrown. */
function runCommand(command: string[], maxBytes: number, env: NodeJS.ProcessEnv): Promise<RunOutcome> {
  return new Promise((resolve) => {
    const [file, ...argv] = command;
    const collector = new OutputCollector(maxBytes);
    const child = spawn(file, argv, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const settle = (outcome: RunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(grace);
      resolve(outcome);
    };
    child.stdout.on('data', (chunk: Buffer) => collector.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => collector.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) => settle({ error: error.code ?? error.message }));
    child.on('close', (code, signal) => settle({ code, signal, output: collector.text() }));
    // `close` waits for every holder of the pipes. A background process that inherited them keeps them open after the command
    // has exited, so the output is taken after a short grace period for the data still in the pipes, and the pipes are closed.
    child.on('exit', (code, signal) => {
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        settle({ code, signal, output: collector.text() });
      }, EXIT_GRACE_MS);
    });
  });
}

function instructionsText(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // src/cli/commands, dist/cli/commands and bridge/ (the CLI bundle) reach the package root in 3, 3 and 1 steps up.
  for (let up = 1; up <= 3; up++) {
    const file = join(here, ...Array.from({ length: up }, () => '..'), 'templates', INSTRUCTIONS_FILE);
    if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  }
  throw new Error(`omc sparkshell: templates/${INSTRUCTIONS_FILE} not found`);
}

/** The model's summary of the masked output, or null when the call fails, times out or answers without a result. */
async function summarize(prompt: string, model: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const child = await runClaudeChild({ env, role: instructionsText(), model, prompt, timeoutMs: MODEL_TIMEOUT_MS });
  if (child.error !== null || child.timedOut || child.code !== 0) return null;
  let answer: unknown;
  try {
    answer = JSON.parse(child.stdout);
  } catch {
    return null;
  }
  if (!answer || typeof answer !== 'object') return null;
  const { is_error: isError, result } = answer as { is_error?: unknown; result?: unknown };
  if (isError === true || typeof result !== 'string') return null;
  const summary = maskSecrets(result.trim());
  return summary === '' ? null : summary;
}

/** The text cut to at most maxBytes of UTF-8, never inside a character. */
function capBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // A continuation byte (10xxxxxx) at the cut means the cut is inside a character: move back to its first byte.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** A line cut to LINE_MAX_BYTES, marked as cut. */
function cutLine(line: string): string {
  if (byteLength(line) <= LINE_MAX_BYTES) return line;
  return `${capBytes(line, LINE_MAX_BYTES - CUT_MARK.length)}${CUT_MARK}`;
}

/** The lines that fit in maxBytes with their newlines: from the front, or from the end (the newest lines) when fromEnd is set. */
function fitLines(lines: readonly string[], maxBytes: number, fromEnd: boolean): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const raw of fromEnd ? [...lines].reverse() : lines) {
    const line = cutLine(raw);
    const size = byteLength(line) + 1;
    if (used + size > maxBytes) break;
    kept.push(line);
    used += size;
  }
  return fromEnd ? kept.reverse() : kept;
}

/**
 * The printed summary, at most SUMMARY_MAX_BYTES: the exit line, then the model summary, then the matching lines. Without a
 * summary and without a matching line, the newest lines of the output stand in for it. Each part gets what the earlier parts
 * leave, so the summary is never cut by the matching lines.
 */
function composeSummary(header: string, summary: string | null, matches: readonly string[], lines: readonly string[]): string {
  const sections = [header];
  let used = byteLength(header) + 1;
  if (summary !== null) {
    const text = capBytes(summary, SUMMARY_MAX_BYTES - used - 1);
    sections.push(text);
    used += byteLength(text) + 1;
  }
  const fallbackTail = summary === null && matches.length === 0;
  const detail = fallbackTail ? lines.slice(-TAIL_LINES) : matches;
  sections.push(...fitLines(detail, SUMMARY_MAX_BYTES - used, fallbackTail));
  return `${sections.join('\n')}\n`;
}

function failure(code: number, message: string): SparkshellResult {
  return { code, stdout: '', stderr: `${message}\n` };
}

export async function runSparkshell(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<SparkshellResult> {
  const parsed = parseArgs(args);
  if ('help' in parsed) return { code: 0, stdout: `${SPARKSHELL_USAGE}\n`, stderr: '' };
  if (env.OMC_SPARKSHELL !== '1') return failure(2, 'omc sparkshell is off: set OMC_SPARKSHELL=1 to run it');
  if ('usage' in parsed) return failure(2, `${parsed.usage}\n${SPARKSHELL_USAGE}`);

  const outcome = await runCommand(parsed.command, parsed.maxBytes, env);
  if ('error' in outcome) return failure(1, `omc sparkshell: could not start ${parsed.command[0]}: ${outcome.error}`);

  const exitLabel = outcome.code === null ? `signal ${outcome.signal}` : String(outcome.code);
  const masked = maskSecrets(outcome.output);
  const lines = masked.trim() === '' ? [] : masked.replace(/\n$/, '').split('\n');
  // The part that does not depend on the model: the first failing or warning lines, verbatim.
  const matches = lines.filter((line) => MATCH_PATTERN.test(line)).slice(0, MATCH_LINES);
  const summary = lines.length === 0 ? null : await summarize(`exit ${exitLabel}\n${masked}`, parsed.model, env);
  return { code: 0, stdout: composeSummary(`exit ${exitLabel}`, summary, matches, lines), stderr: '' };
}

/** `omc sparkshell` entry point: prints the result and returns the process exit code. */
export async function sparkshellCommand(args: readonly string[]): Promise<number> {
  const result = await runSparkshell(args);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return result.code;
}

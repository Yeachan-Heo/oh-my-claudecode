/**
 * `omc sparkshell`: runs one command without a shell and prints a short summary of its output, made by a model.
 *
 * The idea and the instructions are ported from oh-my-codex (templates/model-instructions/sparkshell-lightweight-AGENTS.md,
 * MIT); the instructions file is templates/sparkshell-instructions.md. The command is started with spawn and no shell,
 * its output is limited (the middle is cut with a marker, at whole lines), stripped of terminal control sequences and masked
 * before anything leaves the process, and the model is called the way the provider advisor calls it
 * (scripts/provider/lib/claude-child.cjs: no tools, no settings, no session).
 * The command is off unless OMC_SPARKSHELL=1 is set.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { runClaudeChild } from '../../../scripts/provider/lib/claude-child.cjs';
import { quoteForCmd } from '../tmux-utils.js';

const INSTRUCTIONS_FILE = 'sparkshell-instructions.md';
const DEFAULT_MODEL = 'haiku';
const DEFAULT_MAX_BYTES = 262144;
const MAX_BYTES_LIMIT = 4194304;
const MODEL_TIMEOUT_MS = 20000;
const SUMMARY_MAX_BYTES = 1500;
// Part of the summary limit kept for the matching lines when there are any; the model summary gets the rest.
const MATCH_RESERVE_BYTES = 700;
const MATCH_LINES = 40;
const TAIL_LINES = 30;
const MATCH_PATTERN = /error|warn|fail|panic|Traceback/i;
const LINE_MAX_BYTES = 200;
const CUT_MARK = ' [...]';
// The BEGIN and END lines of a private key block, read as maskPrivateKeys reads them (PEM, PGP and SSH2).
const PEM_BEGIN_LINE = /-{4,5} ?BEGIN [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5}/;
const PEM_END_LINE = /-{4,5} ?END [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5}/;
// A base64 line of a key body, with an optional CR before the line break.
const KEY_BODY_LINE = /^[A-Za-z0-9+\/]{16,}=*\r?$/;
// Where a cut of a line-less output may end: a space, a tab, a newline or a comma.
const CUT_BOUNDARY = /[\s,]/;
// A word that can stand between a cut name and its value: the empty one between two spaces or tabs, a lone `=` or `:`, or the
// scheme of an Authorization header.
const CUT_SKIPPED_WORD = /^(?:|[=:]|Bearer|Basic|Bot)$/i;
// After the command exits, its output is read for this long: a background process that inherited the pipes keeps them open.
const EXIT_GRACE_MS = 500;

export const SPARKSHELL_USAGE = `Usage: omc sparkshell [--model <name>] [--max-bytes <n>] -- <command> [args...]
  Runs the command without a shell and prints its exit code and a short model summary of its output.
  Needs OMC_SPARKSHELL=1 (without it the exit code is 2). Default model: ${DEFAULT_MODEL}; default output limit: ${DEFAULT_MAX_BYTES} bytes, at most ${MAX_BYTES_LIMIT}.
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
      if (!/^[1-9]\d{0,8}$/.test(value) || Number(value) > MAX_BYTES_LIMIT) {
        return { usage: `omc sparkshell: --max-bytes needs a whole number from 1 to ${MAX_BYTES_LIMIT}` };
      }
      maxBytes = Number(value);
    }
  }
  const command = args.slice(i);
  if (command.length === 0) return { usage: 'omc sparkshell: no command given' };
  return { command, model, maxBytes };
}

/**
 * The head and the tail of a cut output, reduced to whole lines. A part with no line break is cut at its last (head) or first (tail)
 * boundary, so no word the cut split is kept. A tail that starts inside a private key block drops its lines up to the END line when
 * no BEGIN line comes before it; when it holds neither BEGIN nor END, its leading base64 lines go. The mask reads a key block only from its BEGIN line. An open block in the head needs no edit:
 * the mask reads it to the end of the text.
 */
function wholeLines(head: string, tail: string): { head: string; tail: string } {
  const headEnd = head.lastIndexOf('\n');
  const keptHead = headEnd === -1 ? head.slice(0, lastBoundary(head) + 1) : head.slice(0, headEnd + 1);
  const first = tail.indexOf('\n');
  if (first === -1) {
    // A cut inside `--password` leaves its value as the first whole word after the first boundary, so that word goes too. The words
    // between the name and the value (`= `, `: `, `Bearer `) are skipped before the value is dropped.
    const boundary = tail.search(CUT_BOUNDARY);
    if (boundary === -1) return { head: keptHead, tail: '' };
    let rest = tail.slice(boundary + 1);
    let next = rest.search(CUT_BOUNDARY);
    while (next !== -1 && CUT_SKIPPED_WORD.test(rest.slice(0, next))) {
      rest = rest.slice(next + 1);
      next = rest.search(CUT_BOUNDARY);
    }
    return { head: keptHead, tail: next === -1 ? '' : rest.slice(next + 1) };
  }
  const lines = tail.slice(first + 1).split('\n');
  const end = lines.findIndex((line) => PEM_END_LINE.test(line));
  const begin = lines.findIndex((line) => PEM_BEGIN_LINE.test(line));
  let start = 0;
  if (end !== -1 && (begin === -1 || end < begin)) {
    start = end + 1;
  } else if (begin === -1) {
    while (start < lines.length && KEY_BODY_LINE.test(lines[start])) start++;
  }
  return { head: keptHead, tail: lines.slice(start).join('\n') };
}

/** The index of the last CUT_BOUNDARY character of text, or -1. */
function lastBoundary(text: string): number {
  for (let i = text.length - 1; i >= 0; i--) if (CUT_BOUNDARY.test(text[i])) return i;
  return -1;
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
  private total = 0;
  private dropped = 0;

  constructor(maxBytes: number) {
    this.headLimit = Math.floor(maxBytes / 2);
    this.tailLimit = maxBytes - this.headLimit;
  }

  push(chunk: Buffer): void {
    this.total += chunk.length;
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
    if (this.dropped === 0) return Buffer.concat([...this.head, ...this.tail]).toString('utf8');
    const edges = wholeLines(Buffer.concat(this.head).toString('utf8'), Buffer.concat(this.tail).toString('utf8'));
    const omitted = this.total - Buffer.byteLength(edges.head + edges.tail, 'utf8');
    return `${edges.head}[... ${omitted} bytes omitted ...]\n${edges.tail}`;
  }
}

/**
 * Removes the terminal control sequences (CSI, OSC, DCS and the other ESC sequences) and the C0 and C1 control characters, except
 * the newline and the tab. A carriage return ends a line as a newline does, so the text on either side of it is not joined. The text
 * is then safe to print, and a secret that an escape split is one run for maskSecrets.
 */
function stripControlSequences(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\x1b\](?:(?!\x1b\\)[^\x07\n])*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b[PX^_](?:(?!\x1b\\)[^\n])*(?:\x1b\\)?/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[ -/]*[0-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}

export interface CommandLaunch {
  file: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

const WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const BATCH_FILE = /\.(cmd|bat)$/i;

/**
 * The file cmd.exe would run for name: the PATH directories in order, each tried with the PATHEXT extensions in order. The current
 * directory is not searched. A name that already ends in a PATHEXT extension is tried as it is.
 */
function windowsCommandFile(name: string, env: NodeJS.ProcessEnv, exists: (file: string) => boolean): string | undefined {
  const extensions = (env.PATHEXT ?? WINDOWS_PATHEXT).split(';').map((ext) => ext.trim()).filter(Boolean);
  // The comparison ignores case; each suffix is added as PATHEXT writes it.
  const suffixes = extensions.some((ext) => ext.toUpperCase() === win32.extname(name).toUpperCase()) ? [''] : extensions;
  const dirs = /[\\/:]/.test(name) ? [''] : (env.PATH ?? env.Path ?? '').split(';').map((dir) => dir.replace(/"/g, '').trim()).filter(Boolean);
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const file = dir === '' ? `${name}${suffix}` : win32.join(dir, `${name}${suffix}`);
      if (exists(file)) return file;
    }
  }
  return undefined;
}

/**
 * The program and its arguments for spawn. On Windows a .cmd or .bat file runs through cmd.exe, since spawn without a shell does not
 * start the batch shims that npm, npx and pnpm are; any other file is spawned directly, with no shell. The file is found as
 * windowsCommandFile finds it. Throws when a cmd.exe argument holds a line break or a NUL character, which cmd.exe cannot pass.
 */
export function commandLaunch(
  command: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = existsSync,
): CommandLaunch {
  const [name, ...argv] = command;
  if (platform !== 'win32') return { file: name, args: argv };
  const file = windowsCommandFile(name, env, exists) ?? name;
  if (!BATCH_FILE.test(file)) return { file, args: argv };
  // cmd.exe /s strips the first and the last quote of the line, so the line gets one more pair. quoteForCmd doubles each %, which
  // cmd.exe does not collapse outside a batch file, so the doubling is undone.
  const line = [file, ...argv].map((arg) => quoteForCmd(arg).replace(/%%/g, '%')).join(' ');
  return { file: 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}

type RunOutcome = { code: number | null; signal: NodeJS.Signals | null; output: string } | { error: string };

/** Runs the command with no shell and its output collected up to maxBytes. A start error is returned, never thrown. */
function runCommand(command: string[], maxBytes: number, env: NodeJS.ProcessEnv): Promise<RunOutcome> {
  return new Promise((resolve) => {
    let launch: CommandLaunch;
    try {
      launch = commandLaunch(command, process.platform, env);
    } catch {
      resolve({ error: 'an argument holds a line break or a NUL character, which cmd.exe cannot pass' });
      return;
    }
    const collector = new OutputCollector(maxBytes);
    const child = spawn(launch.file, launch.args, {
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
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

/** The model's summary: its text, or the reason it has none (a failed call, a timeout, an answer with no text). */
type ModelSummary = { text: string } | { reason: string };

/** The model's summary of the masked output, with the reason when there is none. */
async function summarize(prompt: string, model: string, env: NodeJS.ProcessEnv): Promise<ModelSummary> {
  const child = await runClaudeChild({ env, role: instructionsText(), model, prompt, timeoutMs: MODEL_TIMEOUT_MS });
  if (child.error !== null) return { reason: `the model could not start (${child.error})` };
  if (child.timedOut) return { reason: `the model did not answer within ${MODEL_TIMEOUT_MS / 1000} s` };
  if (child.code !== 0) {
    return { reason: child.code === null ? `the model was stopped by signal ${child.signal}` : `the model exited with code ${child.code}` };
  }
  let answer: unknown;
  try {
    answer = JSON.parse(child.stdout);
  } catch {
    return { reason: 'the model answer is not JSON' };
  }
  if (!answer || typeof answer !== 'object') return { reason: 'the model answer is not an object' };
  const { is_error: isError, result } = answer as { is_error?: unknown; result?: unknown };
  if (isError === true) return { reason: 'the model reported an error' };
  if (typeof result !== 'string') return { reason: 'the model answer has no text' };
  const text = maskSecrets(stripControlSequences(result.trim()));
  return text === '' ? { reason: 'the model answer is empty' } : { text };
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
 * The printed summary, at most SUMMARY_MAX_BYTES: the exit line, then the model summary (or the line that says why there is none),
 * then the matching lines. The matching lines keep up to MATCH_RESERVE_BYTES of the limit, or their whole size when that is less, so a long summary cannot
 * remove them. Without a summary and without a matching line, the newest lines of the output stand in for it.
 */
function composeSummary(header: string, summary: ModelSummary, matches: readonly string[], lines: readonly string[]): string {
  const sections = [header];
  let used = byteLength(header) + 1;
  const hasSummary = 'text' in summary;
  const text = hasSummary ? summary.text : `[no model summary: ${summary.reason}]`;
  const matchBytes = matches.reduce((sum, line) => sum + byteLength(cutLine(line)) + 1, 0);
  const reserve = Math.min(MATCH_RESERVE_BYTES, matchBytes);
  const shown = capBytes(text, SUMMARY_MAX_BYTES - reserve - used - 1);
  sections.push(shown);
  used += byteLength(shown) + 1;
  const fallbackTail = !hasSummary && matches.length === 0;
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
  const masked = maskSecrets(stripControlSequences(outcome.output));
  const lines = masked.trim() === '' ? [] : masked.replace(/\n$/, '').split('\n');
  // The part that does not depend on the model: the first failing or warning lines, verbatim.
  const matches = lines.filter((line) => MATCH_PATTERN.test(line)).slice(0, MATCH_LINES);
  const summary: ModelSummary =
    lines.length === 0 ? { reason: 'the command printed no output' } : await summarize(`exit ${exitLabel}\n${masked}`, parsed.model, env);
  return { code: 0, stdout: composeSummary(`exit ${exitLabel}`, summary, matches, lines), stderr: '' };
}

/** `omc sparkshell` entry point: prints the result and returns the process exit code. */
export async function sparkshellCommand(args: readonly string[]): Promise<number> {
  const result = await runSparkshell(args);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return result.code;
}

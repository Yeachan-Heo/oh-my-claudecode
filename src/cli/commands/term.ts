/**
 * `omc term`: named Claude Code sessions driven from the shell.
 *
 * The shell handlers follow the shape of goose's terminal integration
 * (crates/goose-cli/src/commands/term.rs, Apache-2.0): `@omc` and `@o` send text, `--default` answers
 * commands the shell cannot resolve, and the prompt shows a segment written by the last run.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';
import type { Command } from 'commander';
import { z } from 'zod';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { withStateFileMutationLock } from '../../lib/mode-state-io.js';
import { getGlobalOmcStateRoot } from '../../utils/paths.js';
import { quoteForCmd } from '../tmux-utils.js';

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HISTORY_LINES = 20;
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DOTS = 5;

/** A bad argument: exit 2. Any other failure exits 1. */
class TermUsageError extends Error {}

/** The fields of `claude -p --output-format json` that omc term reads. */
export interface TermAnswer {
  result: string;
  is_error?: boolean;
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
  total_cost_usd?: number;
}

const termAnswerSchema = z.object({
  result: z.string(),
  is_error: z.boolean().optional(),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
    })
    .optional(),
  modelUsage: z.record(z.string(), z.unknown()).optional(),
  total_cost_usd: z.number().optional(),
});

/** A named session: the conversation's UUID and the directory it was started in (claude keeps conversations per directory). */
interface SessionEntry {
  id: string;
  cwd: string;
}

function isValidEntry(value: unknown): value is SessionEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Partial<SessionEntry>;
  return typeof entry.id === 'string' && UUID_PATTERN.test(entry.id) && typeof entry.cwd === 'string';
}

function termDir(): string {
  return join(getGlobalOmcStateRoot(), 'term');
}

export function resolveSessionName(given: string | undefined): string {
  const name = given ?? process.env.OMC_TERM_SESSION ?? '';
  if (!NAME_PATTERN.test(name)) {
    throw new TermUsageError(
      `session name "${name}" must start with a letter or digit and use only letters, digits, ".", "_" or "-" (at most 64 characters); pass --name or run "omc term init"`,
    );
  }
  return name;
}

function readSessions(file: string): Record<string, SessionEntry> {
  if (!existsSync(file)) return {};
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} does not hold a JSON object`);
  }
  return parsed as Record<string, SessionEntry>;
}

/** The last lines of the shell history, without the zsh extended-history prefix. */
function shellHistory(): string {
  const home = homedir();
  const shell = basename(process.env.SHELL ?? '');
  const fishHistory = join(
    process.env.XDG_DATA_HOME || join(home, '.local', 'share'),
    'fish',
    'fish_history',
  );
  const candidates: string[] = [];
  if (process.env.HISTFILE !== undefined) {
    if (process.env.HISTFILE) candidates.push(process.env.HISTFILE);
  } else if (shell === 'zsh') candidates.push(join(home, '.zsh_history'));
  else if (shell === 'bash') candidates.push(join(home, '.bash_history'));
  else if (shell === 'fish') candidates.push(fishHistory);
  else candidates.push(join(home, '.bash_history'), join(home, '.zsh_history'), fishHistory);
  const file = candidates.find((candidate) => existsSync(candidate));
  if (!file) return '';
  const raw = readFileSync(file, 'utf8');
  const isFish = basename(file) === 'fish_history';
  const lines = isFish
    ? raw
        .split('\n')
        .filter((line) => line.startsWith('- cmd: '))
        .map((line) => line.slice('- cmd: '.length).replace(/\\n/g, '\n'))
    : raw.split('\n').map((line) => line.replace(/^: \d+:\d+;/, ''));
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-HISTORY_LINES)
    .join('\n');
}

function promptText(text: string, includeHistory: boolean): string {
  if (!includeHistory) return text;
  const history = shellHistory();
  return history ? `${text}\n\nRecent shell commands:\n${history}` : text;
}

export interface ClaudeInvocation {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

/** Resolve how to launch claude: directly on POSIX, or through cmd.exe so a .cmd shim works on Windows. */
export function claudeInvocation(
  args: string[],
  platform: NodeJS.Platform = process.platform,
  comspec: string | undefined = process.env.COMSPEC,
): ClaudeInvocation {
  if (platform !== 'win32') {
    return { command: 'claude', args, windowsVerbatimArguments: false };
  }
  return {
    command: comspec || 'cmd.exe',
    args: ['/d', '/s', '/c', ['claude', ...args].map(quoteForCmd).join(' ')],
    windowsVerbatimArguments: true,
  };
}

/** Build the claude arguments; on Windows the prompt goes through stdin so newlines never enter the cmd.exe line. */
export function claudeSessionArgs(
  session: { known: boolean; uuid: string; name: string; prompt: string },
  platform: NodeJS.Platform = process.platform,
): { args: string[]; stdin?: string } {
  const args = session.known
    ? ['-p', '--resume', session.uuid, '--output-format', 'json']
    : ['-p', '--session-id', session.uuid, '--name', session.name, '--output-format', 'json'];
  if (platform === 'win32') return { args, stdin: session.prompt };
  return { args: [...args, '--', session.prompt] };
}

export function askClaude(args: string[], cwd: string, stdinText?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const invocation = claudeInvocation(args);
    const child = spawn(invocation.command, invocation.args, {
      cwd,
      stdio: [stdinText === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    if (stdinText !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(stdinText);
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout);
        return;
      }
      const lastLine = stderr.trim().split('\n').pop() ?? '';
      reject(new Error(`claude exited with code ${code}${lastLine ? `: ${lastLine}` : ''}`));
    });
  });
}

function parseAnswer(stdout: string): TermAnswer {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('claude did not answer with a JSON object that has a result');
  }
  const validated = termAnswerSchema.safeParse(parsed);
  if (!validated.success) {
    throw new Error('claude did not answer with a JSON object that has a result');
  }
  if (validated.data.is_error) {
    throw new Error(`claude returned an error: ${validated.data.result}`);
  }
  return validated.data;
}

/**
 * Sends the text to the named session: the first run for a name starts a session with a new UUID in the current
 * directory, later runs resume that UUID in that directory. The name is recorded only after a successful answer.
 */
export async function termRun(options: { name?: string; includeHistory?: boolean }, text: string): Promise<void> {
  const name = resolveSessionName(options.name);
  if (text.trim().length === 0) {
    throw new TermUsageError('give the text to send, for example: omc term run -- "why?"');
  }
  if (options.includeHistory) {
    process.stderr.write('omc term: shell history is sent to the model provider\n');
  }
  const file = join(termDir(), 'sessions.json');
  const sessions = readSessions(file);
  const hasEntry = Object.prototype.hasOwnProperty.call(sessions, name);
  const known: SessionEntry | undefined = hasEntry ? sessions[name] : undefined;
  if (hasEntry && !isValidEntry(known)) {
    throw new Error(`${file} has an invalid entry for "${name}"; remove that entry to start a new conversation`);
  }
  if (known && !existsSync(known.cwd)) {
    throw new Error(
      `session "${name}" was started in ${known.cwd}, which no longer exists; remove its entry from ${file} to start a new conversation`,
    );
  }
  const prompt = promptText(text, options.includeHistory === true);
  const uuid = known?.id ?? randomUUID();
  const cwd = known?.cwd ?? process.cwd();
  // The prompt follows `--` on POSIX so text that starts with `-` is never read as an option; on Windows it is
  // sent through stdin so newlines do not have to pass through cmd.exe.
  const request = claudeSessionArgs({ known: Boolean(known), uuid, name, prompt });
  const answer = parseAnswer(await askClaude(request.args, cwd, request.stdin));
  process.stdout.write(`${answer.result}\n`);
  try {
    mkdirSync(termDir(), { recursive: true });
    atomicWriteFileSync(join(termDir(), `${name}.seg`), renderTermSegment(name, answer));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`omc term: could not write the prompt segment for "${name}" (${message})\n`);
  }
  if (!known) recordSession(file, name, { id: uuid, cwd });
}

/**
 * Adds the name's entry to sessions.json. The file is read again under its lock: other shells may have added entries
 * while claude ran, and writing back the copy read before the run would drop them. An entry that another run added
 * for the same name is kept, so the next run resumes that conversation. The answer has already been printed when this
 * runs, so a failure here is a warning, not an exit 1: the user keeps the answer and learns which conversation is
 * recorded.
 */
function recordSession(file: string, name: string, entry: SessionEntry): void {
  try {
    const locked = withStateFileMutationLock(
      file,
      () => {
        const current = readSessions(file);
        if (Object.prototype.hasOwnProperty.call(current, name)) {
          if (current[name].id !== entry.id) {
            process.stderr.write(
              `omc term: "${name}" was also started by another run; later runs use ${current[name].id}, this answer belongs to ${entry.id}\n`,
            );
          }
          return;
        }
        current[name] = entry;
        atomicWriteJsonSync(file, current);
      },
      true,
    );
    if (!locked.acquired) {
      process.stderr.write(`omc term: could not lock ${file}; "${name}" is not recorded and the next run starts a new conversation\n`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`omc term: could not record "${name}" in ${file} (${message}); the next run starts a new conversation\n`);
  }
}

function contextWindow(): number {
  const parsed = Number.parseInt(process.env.OMC_TERM_CONTEXT_WINDOW ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CONTEXT_WINDOW;
}

/**
 * The prompt segment of a run: one dot per 20 percent of OMC_TERM_CONTEXT_WINDOW used and the model name, when the
 * answer carries usage. Without usage it is the session name and the cost. The usage of `claude -p` covers the run.
 */
export function renderTermSegment(name: string, answer: Partial<TermAnswer>): string {
  const usage = answer.usage;
  if (usage && typeof usage.input_tokens === 'number') {
    const used = usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
    const filled = Math.min(DOTS, Math.floor((used / contextWindow()) * DOTS));
    const dots = '●'.repeat(filled) + '○'.repeat(DOTS - filled);
    const model = answer.modelUsage ? Object.keys(answer.modelUsage)[0] : undefined;
    return model ? `${dots} ${model}` : dots;
  }
  const cost = typeof answer.total_cost_usd === 'number' ? ` $${answer.total_cost_usd.toFixed(2)}` : '';
  return `${name}${cost}`;
}

// PowerShell and nu are not offered: their @omc and @o names do not parse there (PowerShell rejects `function @omc`),
// and no test runs their init code yet.
export type TermShell = 'bash' | 'zsh' | 'fish';

const TERM_SHELLS: readonly TermShell[] = ['bash', 'zsh', 'fish'];

const NOTICE = 'omc: sending to model (Ctrl-C cancels)';

const posixQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
const fishQuote = (value: string): string => `'${value.replace(/[\\']/g, '\\$&')}'`;

// The unknown-command handlers return 127 when omc itself is not on PATH (for example after a directory change that
// removes it). Without that guard, running `omc` would fall back into the same handler and recurse.
function posixInit(shell: 'bash' | 'zsh', name: string, seg: string, handler: string | null): string {
  const historyFile = shell === 'bash' ? '$HOME/.bash_history' : '$HOME/.zsh_history';
  const flushHistory = shell === 'bash'
    ? '[ -n "$HISTFILE" ] && history -a 2>/dev/null || true'
    : '[ -n "$HISTFILE" ] && fc -W 2>/dev/null || true';
  const lines = [
    `export OMC_TERM_SESSION=${posixQuote(name)}`,
    `export HISTFILE="\${HISTFILE-${historyFile}}"`,
    `omc_term_seg() { cat ${posixQuote(seg)} 2>/dev/null; }`,
    `omc_term_flush_history() { ${flushHistory}; }`,
    '@omc() { omc_term_flush_history; omc term run -- "$*"; }',
    '@o() { @omc "$@"; }',
  ];
  if (handler) {
    lines.push(
      `${handler}() {`,
      '  command -v omc >/dev/null 2>&1 || { echo "$1: command not found" >&2; return 127; }',
      `  echo ${posixQuote(NOTICE)} >&2`,
      '  omc term run -- "$*"',
      '}',
    );
  }
  return `${lines.join('\n')}\n`;
}

function fishInit(name: string, seg: string, withDefault: boolean): string {
  const lines = [
    `set -gx OMC_TERM_SESSION ${fishQuote(name)}`,
    `function omc_term_seg; cat ${fishQuote(seg)} 2>/dev/null; end`,
    'function @omc; omc term run -- "$argv"; end',
    'function @o; @omc $argv; end',
  ];
  if (withDefault) {
    lines.push(
      'function fish_command_not_found',
      '  if not type -q omc',
      '    echo "$argv[1]: command not found" >&2',
      '    return 127',
      '  end',
      `  echo ${fishQuote(NOTICE)} >&2`,
      '  omc term run -- "$argv"',
      'end',
    );
  }
  return `${lines.join('\n')}\n`;
}

/** The code a shell evaluates to get @omc, @o and the prompt segment; with --default, the unknown-command handler. */
export function termInitScript(shell: TermShell, options: { name: string; default: boolean }): string {
  const seg = join(termDir(), `${options.name}.seg`);
  switch (shell) {
    case 'bash':
      return posixInit('bash', options.name, seg, options.default ? 'command_not_found_handle' : null);
    case 'zsh':
      return posixInit('zsh', options.name, seg, options.default ? 'command_not_found_handler' : null);
    case 'fish':
      return fishInit(options.name, seg, options.default);
  }
}

async function runAction(task: () => Promise<void>): Promise<void> {
  try {
    await task();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`omc term: ${message}\n`);
    process.exitCode = error instanceof TermUsageError ? 2 : 1;
  }
}

export function registerTermCommand(program: Command): void {
  const term = program.command('term').description('Named Claude Code sessions driven from the shell');
  term
    .command('run')
    .description('Send text to a named Claude Code session and print the answer')
    .option('--name <name>', 'session name (default: OMC_TERM_SESSION)')
    .option('--include-history', 'also send the recent shell commands (they go to the model provider)')
    .argument('[text...]', 'text to send')
    .action(async (words: string[], options: { name?: string; includeHistory?: boolean }) => {
      await runAction(() => termRun(options, words.join(' ')));
    });
  term
    .command('info')
    .description('Print the prompt segment of a session (nothing before its first run)')
    .option('--name <name>', 'session name (default: OMC_TERM_SESSION)')
    .action(async (options: { name?: string }) => {
      await runAction(async () => {
        const file = join(termDir(), `${resolveSessionName(options.name)}.seg`);
        if (existsSync(file)) process.stdout.write(`${readFileSync(file, 'utf8')}\n`);
      });
    });
  term
    .command('init <shell>')
    .description('Print the shell code (bash, zsh or fish) that defines @omc and @o; eval it from your shell config')
    .option('--name <name>', 'session name for this shell (default: a new name per init)')
    .option('--default', 'answer commands the shell cannot resolve')
    .action(async (shell: string, options: { name?: string; default?: boolean }) => {
      await runAction(async () => {
        if (!TERM_SHELLS.includes(shell as TermShell)) {
          throw new TermUsageError(`unknown shell "${shell}": use ${TERM_SHELLS.join(', ')}`);
        }
        const name = options.name === undefined ? `term-${randomUUID().slice(0, 8)}` : resolveSessionName(options.name);
        process.stdout.write(termInitScript(shell as TermShell, { name, default: options.default === true }));
      });
    });
}

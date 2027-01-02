/**
 * Scripted cron jobs (`omc cron`).
 *
 *   omc cron add --name <name> --cron <expr> --script .omc/cron-scripts/<file>
 *       [--prompt-file .omc/cron-scripts/<file.md> --until <iso> --max-usd <n> --max-total-usd <n>
 *        [--tools Read,Grep,Glob] [--max-turns 5] [--allow-silence] [--model <name>]]
 *   omc cron list [--json]
 *   omc cron remove <name>
 *   omc cron run <name>          (what the crontab entry calls)
 *
 * A job runs a bash or python script from .omc/cron-scripts on a host schedule.
 * The script's stdout goes to the notification channel. Silencing rules are ported from hermes-agent (MIT), file
 * apps/docs/content/en/guides/cron-script-only.md: an empty output is quiet,
 * and a final {"wakeAgent": false} line is quiet.
 *
 * A job with --prompt-file also wakes a read-only model with that prompt and the script's output (cron-wake.ts). No model
 * takes part in a job without it.
 *
 * Every run is recorded in .omc/cron/<name>.history.jsonl (cron-history.ts), where `list` finds the last run and the missed runs.
 */

import { Command } from 'commander';
import { spawnSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { extname, join, relative, resolve, sep } from 'path';
import { getProjectOmcDir } from '../../lib/worktree-paths.js';
import {
  appendWakeRow,
  callWake,
  checkWake,
  isQuietReply,
  overBudget,
  resolveWakeClaude,
  takeWakeLock,
  WAKE_DEFAULT_MAX_TURNS,
  WAKE_QUIET_REPLY,
  WAKE_TOOLS,
  wakeInput,
  wakeSpentUsd,
  type CronWake,
  type WakeLedgerRow,
} from './cron-wake.js';
import {
  appendHistoryRow,
  appendMissedRow,
  DETAIL_MAX_CHARS,
  type CronRunStatus,
  type JobTiming,
  type LastRun,
  lastRunOf,
  MISSED_WINDOW_DAYS,
  type MissedRuns,
  missedRuns,
  readHistoryRows,
  unrecordedRuns,
} from './cron-history.js';
import {
  buildSchedulePlan,
  defaultIntakeRunner,
  type IntakeRunner,
} from './intake.js';

export const CRON_PLATFORMS = ['telegram', 'discord', 'slack', 'webhook'] as const;
export type CronPlatform = (typeof CRON_PLATFORMS)[number];
export type CronDelivery = 'notify' | 'local';

export interface CronJob {
  name: string;
  cron: string;
  /** Script path relative to the project directory, inside .omc/cron-scripts */
  script: string;
  deliver: CronDelivery;
  platforms: CronPlatform[];
  timeoutSec: number;
  /** Present when the job wakes a model (see cron-wake.ts). */
  wake?: CronWake;
  /** When the job was registered. Runs and missed runs are counted from here; absent on jobs registered before run history. */
  addedAt?: string;
}

export interface CronResult {
  exitCode: number;
  message: string;
}

/** Host facts and the scheduler runner. Tests inject a fake runner and paths. */
export interface CronEnv {
  runner: IntakeRunner;
  platform: NodeJS.Platform;
  execPath: string;
  cliPath: string;
}

export interface AddCronOptions {
  cwd: string;
  name: string;
  cron: string;
  script: string;
  deliver?: CronDelivery;
  platforms?: string[];
  timeoutSec?: number;
  /** With promptFile the job wakes a model; the other wake fields are then required (until, maxUsd, maxTotalUsd) or defaulted. */
  promptFile?: string;
  until?: string;
  maxUsd?: number;
  maxTotalUsd?: number;
  tools?: string[];
  maxTurns?: number;
  /** With promptFile: a model answer of exactly the quiet marker is not sent. Absent means every answer is sent. */
  allowSilence?: boolean;
  /** With promptFile: the model of each call (claude --model). Absent means the default model of claude. */
  model?: string;
}

const JOB_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const CRON_FIELD = /^[0-9*/,-]+$/;
const DEFAULT_TIMEOUT_SEC = 120;
const MAX_TIMEOUT_SEC = 3600;
const MAX_OUTPUT_BYTES = 3500;
/** Largest stdout or stderr a job may print before it is stopped: spawnSync's default 1 MiB is far below a log dump. */
const MAX_CHILD_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 400;
const INTERPRETERS: Record<string, string> = { '.sh': 'bash', '.py': 'python3' };
/** Characters that cannot be written into a crontab or schtasks line safely. */
const UNSAFE_CHARS = /[\r\n"`$%]/;
/** Platform -> the env switch that notification config requires to be set. */
const PLATFORM_SWITCHES: Record<CronPlatform, string> = {
  telegram: 'OMC_TELEGRAM',
  discord: 'OMC_DISCORD',
  slack: 'OMC_SLACK',
  webhook: 'OMC_WEBHOOK',
};
/** Job platform -> the notification platform ids it covers. A bot is the same chat as its webhook and shares its OMC_<ID> switch (escalation.ts:205-206). */
const PLATFORM_TARGETS: Record<CronPlatform, readonly string[]> = {
  telegram: ['telegram'],
  discord: ['discord', 'discord-bot'],
  slack: ['slack', 'slack-bot'],
  webhook: ['webhook'],
};

/** Wake flag -> the option that carries it, for the messages. */
const WAKE_FLAGS = {
  until: '--until',
  maxUsd: '--max-usd',
  maxTotalUsd: '--max-total-usd',
  tools: '--tools',
  maxTurns: '--max-turns',
  allowSilence: '--allow-silence',
  model: '--model',
} as const;
const PROMPT_EXTENSIONS = ['.md', '.txt'];

type ScriptCheck = { ok: true; relPath: string; interpreter: string } | { ok: false; reason: string };
type FileCheck = { ok: true; relPath: string } | { ok: false; reason: string };
/** silent: nothing to send. output: text the job sends (or wakes the model with). alert: a failure, sent as it is and never wakes the model. */
type ScriptOutcome = { kind: 'silent' } | { kind: 'output'; text: string; truncated: boolean } | { kind: 'alert'; text: string };

const refuse = (message: string): CronResult => ({ exitCode: 1, message });

/** What one run did: the result `runCronJob` returns, and the status and detail its history row records. */
type RunOutcome = CronResult & { status: CronRunStatus; detail?: string };

/** A refusal that stops a run: the run is recorded as failed with the same text. */
const refusedRun = (message: string): RunOutcome => ({ ...refuse(message), status: 'failed', detail: message });

export function defaultCronEnv(): CronEnv {
  return {
    runner: defaultIntakeRunner,
    platform: process.platform,
    execPath: process.execPath,
    cliPath: process.argv[1] ? resolve(process.argv[1]) : '',
  };
}

function cronDir(cwd: string): string {
  return join(getProjectOmcDir(cwd), 'cron');
}

/** The run history of a job: its runs and the scheduled runs that did not happen. */
function historyFile(cwd: string, name: string): string {
  return join(cronDir(cwd), `${name}.history.jsonl`);
}

/** The cost ledger of a job with a model: its calls, counted against --max-total-usd. */
function ledgerFile(cwd: string, name: string): string {
  return join(cronDir(cwd), `${name}.runs.jsonl`);
}

function jobTiming(job: CronJob, platform: NodeJS.Platform): JobTiming {
  return { cron: job.cron, addedAt: job.addedAt, wakeUntil: job.wake?.until, platform };
}

function scriptsDir(cwd: string): string {
  return join(getProjectOmcDir(cwd), 'cron-scripts');
}

/** Stable id of a project: the crontab marker and the task name carry it, so one job name can exist in many projects. */
function projectId(cwd: string): string {
  return createHash('sha256').update(cwd).digest('hex').slice(0, 12);
}

function jobMarker(name: string, cwd: string): string {
  return `# omc-cron:${name}:${projectId(cwd)}`;
}

function taskName(name: string, cwd: string): string {
  return `OMC Cron ${name} ${projectId(cwd)}`;
}

/**
 * The crontab lines that belong to job `name` of project `cwd`, kept apart from
 * the same job name in another project. A line written before the marker had a
 * project id ends with `# omc-cron:<name>` and is matched only through its own
 * `--cwd`. Returns the other lines.
 */
function keepOtherJobLines(existing: string, name: string, cwd: string): string[] {
  const marker = jobMarker(name, cwd);
  const legacyEnd = `# omc-cron:${name}`;
  const legacyCommand = `cron run ${name} --cwd "${cwd}"`;
  return existing
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .filter((line) => {
      const trimmed = line.trimEnd();
      if (trimmed.endsWith(marker)) return false;
      return !(trimmed.endsWith(legacyEnd) && trimmed.includes(legacyCommand));
    });
}

function readJobs(cwd: string): CronJob[] {
  const file = join(cronDir(cwd), 'jobs.json');
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { jobs?: unknown };
  if (!Array.isArray(parsed.jobs)) throw new Error('cron registry .omc/cron/jobs.json has no jobs array');
  return parsed.jobs as CronJob[];
}

function writeJobs(cwd: string, jobs: CronJob[]): void {
  mkdirSync(cronDir(cwd), { recursive: true });
  writeFileSync(join(cronDir(cwd), 'jobs.json'), `${JSON.stringify({ jobs }, null, 2)}\n`);
}

function validateCronExpr(expr: string): string | undefined {
  const fields = expr.split(/\s+/);
  if (fields.length !== 5 || !fields.every((field) => CRON_FIELD.test(field))) {
    return `invalid cron expression "${expr}": expected five fields made of digits, *, /, comma or dash`;
  }
  return undefined;
}

function unsafeValue(label: string, value: string, platform: NodeJS.Platform): string | undefined {
  const backslashUnsafe = platform !== 'win32' && value.includes('\\');
  if (UNSAFE_CHARS.test(value) || backslashUnsafe) {
    return `${label} contains characters that cannot be written into a scheduler entry: ${value}`;
  }
  return undefined;
}

/** Plain word when it needs no quoting, otherwise double quotes (Windows always). */
function quoteArg(value: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32' && /^[A-Za-z0-9_/.:@+,=-]+$/.test(value)) return value;
  return `"${value}"`;
}

/**
 * A file of .omc/cron-scripts (`label` names it in the messages): a regular file, not a link, and its real path must be
 * inside the real .omc/cron-scripts directory.
 */
function checkInScripts(cwd: string, file: string, label: string): FileCheck {
  if (!existsSync(scriptsDir(cwd))) return { ok: false, reason: 'missing .omc/cron-scripts directory' };

  const abs = resolve(cwd, file);
  let entry;
  try {
    entry = lstatSync(abs);
  } catch {
    return { ok: false, reason: `${label} not found: ${file}` };
  }
  if (entry.isSymbolicLink()) return { ok: false, reason: `${label} is a symbolic link: ${file}` };
  if (!entry.isFile()) return { ok: false, reason: `${label} is not a regular file: ${file}` };

  const realDir = realpathSync(scriptsDir(cwd));
  if (!realpathSync(abs).startsWith(realDir + sep)) {
    return { ok: false, reason: `${label} must live in .omc/cron-scripts: ${file}` };
  }
  return { ok: true, relPath: relative(cwd, abs).split(sep).join('/') };
}

/** The script must have a supported extension and pass checkInScripts. */
function checkScript(cwd: string, script: string): ScriptCheck {
  const interpreter = INTERPRETERS[extname(script)];
  if (!interpreter) return { ok: false, reason: `unsupported script extension "${extname(script)}": use .sh or .py` };
  const file = checkInScripts(cwd, script, 'script');
  return file.ok ? { ok: true, relPath: file.relPath, interpreter } : file;
}

/** The prompt of a wake job: a .md or .txt file that passes checkInScripts. */
function checkPromptFile(cwd: string, promptFile: string): FileCheck {
  if (!PROMPT_EXTENSIONS.includes(extname(promptFile))) {
    return { ok: false, reason: `unsupported prompt file extension "${extname(promptFile)}": use .md or .txt` };
  }
  return checkInScripts(cwd, promptFile, 'prompt file');
}

/** Rewrite the user's crontab through the runner. Refuses when the table cannot be read. */
function rewriteCrontab(env: CronEnv, cwd: string, transform: (existing: string) => string): string | undefined {
  const current = env.runner('crontab', ['-l'], { cwd });
  if (current.status !== 0 && !/no crontab/i.test(current.stderr)) {
    return `cannot read the crontab; nothing changed:\n${current.stderr.trim().slice(0, 400)}`;
  }
  const existing = current.status === 0 ? current.stdout : '';
  const write = env.runner('crontab', ['-'], { cwd, input: `${transform(existing)}\n` });
  return write.status !== 0 ? `crontab update did not take:\n${write.stderr.trim().slice(0, 400)}` : undefined;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let out = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return out;
}

function isWakeAgentOff(line: string | undefined): boolean {
  if (!line) return false;
  try {
    const parsed = JSON.parse(line) as unknown;
    return typeof parsed === 'object' && parsed !== null && (parsed as { wakeAgent?: unknown }).wakeAgent === false;
  } catch {
    return false;
  }
}

function executeScript(cwd: string, job: CronJob, script: { relPath: string; interpreter: string }): ScriptOutcome {
  const child = spawnSync(script.interpreter, [join(cwd, script.relPath)], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: job.timeoutSec * 1000,
    maxBuffer: MAX_CHILD_OUTPUT_BYTES,
  });
  const stderrTail = (child.stderr ?? '').trim().slice(-MAX_STDERR_CHARS);
  const alert = (headline: string): ScriptOutcome => ({
    kind: 'alert',
    text: stderrTail ? `${headline}\n${stderrTail}` : headline,
  });

  if (child.error && (child.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
    return alert(`cron ${job.name} failed (timed out after ${job.timeoutSec} s)`);
  }
  // The script did start: only its output exceeded the buffer.
  if (child.error && (child.error as NodeJS.ErrnoException).code === 'ENOBUFS') {
    return alert(`cron ${job.name} failed (output larger than ${MAX_CHILD_OUTPUT_BYTES / (1024 * 1024)} MiB)`);
  }
  if (child.error) {
    return alert(`cron ${job.name} failed (cannot start ${script.interpreter}: ${(child.error as NodeJS.ErrnoException).code ?? child.error.message})`);
  }
  if (child.status !== 0) {
    const status = child.status !== null ? `exit ${child.status}` : `signal ${child.signal}`;
    return alert(`cron ${job.name} failed (${status})`);
  }

  const stdout = (child.stdout ?? '').trim();
  // The marker is read from the whole output, before the cut below.
  const lastLine = stdout.split('\n').pop()?.trim();
  if (isWakeAgentOff(lastLine)) return { kind: 'silent' };
  if (stdout === '') return { kind: 'silent' };
  const text = truncateUtf8(stdout, MAX_OUTPUT_BYTES);
  return { kind: 'output', text, truncated: text.length < stdout.length };
}

/**
 * Send through notify with exactly the job's platforms switched on; no other platform, adapter included, gets the output.
 * Returns the job's platforms that neither confirmed delivery nor left it to the chat queue to repeat; an empty list means every one of them did.
 */
async function deliverNotify(job: CronJob, cwd: string, text: string): Promise<CronPlatform[]> {
  const saved = new Map<string, string | undefined>();
  for (const [platform, switchName] of Object.entries(PLATFORM_SWITCHES)) {
    saved.set(switchName, process.env[switchName]);
    if (job.platforms.includes(platform as CronPlatform)) process.env[switchName] = '1';
    else delete process.env[switchName];
  }
  try {
    // Loaded here, not at import: `omc` starts without the notification stack unless cron is switched on.
    const { notify, willRetryByItself } = await import('../../notifications/index.js');
    // A cron output takes no reply, so it must not register the current tmux or Herdr pane for one.
    const result = await notify('cron-output', {
      sessionId: `cron:${job.name}`,
      projectPath: cwd,
      cronOutput: text,
      tmuxPaneId: '',
      tmuxSession: '',
      platforms: job.platforms.flatMap((platform) => PLATFORM_TARGETS[platform]),
    });
    // A platform is delivered when every variant it dispatched confirmed the message or the chat queue repeats it by itself; a variant that was not dispatched is not counted.
    return job.platforms.filter((platform) => {
      const sent = result?.results.filter((r) => PLATFORM_TARGETS[platform].includes(r.platform)) ?? [];
      return sent.length === 0 || sent.some((r) => !r.success && !willRetryByItself(r));
    });
  } finally {
    for (const [switchName, value] of saved) {
      if (value === undefined) delete process.env[switchName];
      else process.env[switchName] = value;
    }
  }
}

function saveLastOutput(cwd: string, name: string, text: string): string {
  mkdirSync(cronDir(cwd), { recursive: true });
  const file = join(cronDir(cwd), `${name}.last.txt`);
  writeFileSync(file, text.endsWith('\n') ? text : `${text}\n`);
  return file;
}

/** Register a job: validate, install the crontab entry or scheduled task, then record it. */
export function addCronJob(options: AddCronOptions, overrides: Partial<CronEnv> = {}): CronResult {
  const env = { ...defaultCronEnv(), ...overrides };
  const cwd = resolve(options.cwd);
  const { name } = options;
  if (!JOB_NAME.test(name)) {
    return refuse(`invalid job name "${name}": use lowercase letters, digits and dashes, starting with a letter, at most 40 characters`);
  }
  const expr = options.cron.trim();
  const exprError = validateCronExpr(expr);
  if (exprError) return refuse(exprError);

  const deliver = options.deliver ?? 'notify';
  if (deliver !== 'notify' && deliver !== 'local') return refuse(`unknown deliver mode "${deliver}": use notify or local`);
  const platforms = options.platforms ?? [];
  const unknownPlatform = platforms.find((platform) => !(CRON_PLATFORMS as readonly string[]).includes(platform));
  if (unknownPlatform) return refuse(`unknown platform "${unknownPlatform}": use ${CRON_PLATFORMS.join(', ')}`);
  if (deliver === 'local' && platforms.length > 0) return refuse('platforms apply only to deliver notify');
  if (deliver === 'notify' && platforms.length === 0) {
    return refuse('no notification platform given: pass --platform (telegram, discord, slack, webhook) or use --deliver local');
  }

  const timeoutSec = options.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_TIMEOUT_SEC) {
    return refuse(`timeout must be a whole number of seconds from 1 to ${MAX_TIMEOUT_SEC}`);
  }

  const script = checkScript(cwd, options.script);
  if (!script.ok) return refuse(`job ${name} not registered: ${script.reason}`);
  const wake = planWake(cwd, options);
  if (!wake.ok) return refuse(`job ${name} not registered: ${wake.reason}`);
  if (!env.cliPath) return refuse('cannot determine the omc CLI path for the scheduler entry');

  for (const [label, value] of [
    ['project directory', cwd],
    ['node path', env.execPath],
    ['omc CLI path', env.cliPath],
  ] as const) {
    const problem = unsafeValue(label, value, env.platform);
    if (problem) return refuse(problem);
  }

  const jobs = readJobs(cwd);
  if (jobs.some((job) => job.name === name)) return refuse(`job "${name}" already exists; remove it first`);

  const command = `${quoteArg(env.execPath, env.platform)} ${quoteArg(env.cliPath, env.platform)} cron run ${name} --cwd "${cwd}"`;
  // The scheduler starts the job with a bare environment, so the switch that
  // registers `cron` is set on the scheduled command itself.
  const runCommand = env.platform === 'win32' ? `cmd /c "set OMC_CRON=1&& ${command}"` : `OMC_CRON=1 ${command}`;
  const plan = buildSchedulePlan(
    env.platform as 'linux' | 'darwin' | 'win32',
    expr,
    runCommand,
    { taskName: taskName(name, cwd), marker: jobMarker(name, cwd) },
  );
  if ('refused' in plan) return refuse(plan.refused);

  const error = plan.platform === 'cron'
    ? rewriteCrontab(env, cwd, (existing) => [...keepOtherJobLines(existing, name, cwd), plan.crontabLine].join('\n'))
    : createScheduledTask(env, cwd, plan.schtaskArgs ?? []);
  if (error) return refuse(`job ${name} not registered: ${error}`);

  const job: CronJob = {
    name,
    cron: expr,
    script: script.relPath,
    deliver,
    platforms: platforms as CronPlatform[],
    timeoutSec,
    addedAt: new Date().toISOString(),
  };
  if (wake.wake) job.wake = wake.wake;
  // The ledger counts calls by the wake id, which is new with every registration: calls of an earlier job with this name are not counted.
  const earlierLedger = wake.wake !== undefined && existsSync(ledgerFile(cwd, name));
  writeJobs(cwd, [...jobs, job]);
  const registered = `job ${name} registered (${plan.platform === 'cron' ? plan.crontabLine : `scheduled task ${taskName(name, cwd)}`})`;
  if (!earlierLedger) return { exitCode: 0, message: registered };
  return {
    exitCode: 0,
    message: `${registered}\n${name}: --max-total-usd counts from this registration; model calls of an earlier job with this name are not counted`,
  };
}

/**
 * The wake object of a job added with --prompt-file. Without --prompt-file no wake flag may be given, so a job without a model
 * is written exactly as before.
 */
function planWake(cwd: string, options: AddCronOptions): { ok: true; wake?: CronWake } | { ok: false; reason: string } {
  const given = (Object.keys(WAKE_FLAGS) as Array<keyof typeof WAKE_FLAGS>).filter((key) => options[key] !== undefined);
  if (options.promptFile === undefined) {
    return given.length === 0
      ? { ok: true }
      : { ok: false, reason: `${given.map((key) => WAKE_FLAGS[key]).join(', ')} need --prompt-file` };
  }
  for (const key of ['until', 'maxUsd', 'maxTotalUsd'] as const) {
    if (options[key] === undefined) return { ok: false, reason: `${WAKE_FLAGS[key]} is required with --prompt-file` };
  }
  const promptFile = checkPromptFile(cwd, options.promptFile);
  if (!promptFile.ok) return promptFile;
  const claude = resolveWakeClaude();
  if (!claude) return { ok: false, reason: 'no usable claude binary (set OMC_PROVIDER_CLAUDE_BIN or profile.claudeBinary)' };
  const until = Date.parse(options.until ?? '');
  if (!Number.isFinite(until)) return { ok: false, reason: `--until is not a date: ${options.until}` };
  if (until <= Date.now()) return { ok: false, reason: `--until is already past: ${options.until}; the job would run nothing` };
  const checked = checkWake({
    id: randomBytes(8).toString('hex'),
    promptFile: promptFile.relPath,
    until: new Date(until).toISOString(),
    maxUsd: options.maxUsd,
    maxTotalUsd: options.maxTotalUsd,
    tools: options.tools ?? [...WAKE_TOOLS],
    maxTurns: options.maxTurns ?? WAKE_DEFAULT_MAX_TURNS,
    claude,
    model: options.model,
    ...(options.allowSilence === true ? { quiet: true } : {}),
  });
  return checked.ok ? { ok: true, wake: checked.wake } : { ok: false, reason: checked.reason };
}

function createScheduledTask(env: CronEnv, cwd: string, args: string[]): string | undefined {
  const create = env.runner('schtasks', args, { cwd });
  return create.status !== 0 ? `schtasks could not create the task:\n${create.stderr.trim().slice(0, 400)}` : undefined;
}

export function listCronJobs(cwd: string): CronJob[] {
  return readJobs(resolve(cwd));
}

export interface CronJobReport extends CronJob {
  lastRun: LastRun | null;
  missed: MissedRuns | null;
  /** Set when the run history cannot be read: the job is still listed, without its history. */
  historyError?: string;
}

/** Every registered job with the state of its run history, as `list` prints it. `now` is the clock the report reads; `platform` is the host the jobs are registered on. */
export function cronJobReports(cwd: string, now: Date = new Date(), platform: NodeJS.Platform = process.platform): CronJobReport[] {
  const root = resolve(cwd);
  return readJobs(root).map((job) => {
    try {
      // Rows before addedAt belong to an earlier job of the same name, removed and added again: they stay in the file, not in the report.
      const addedMs = job.addedAt === undefined ? Number.NEGATIVE_INFINITY : Date.parse(job.addedAt);
      const rows = readHistoryRows(historyFile(root, job.name)).filter((row) => Date.parse(row.at) >= addedMs);
      return { ...job, lastRun: lastRunOf(rows, job.timeoutSec, now), missed: missedRuns(rows, jobTiming(job, platform), now) };
    } catch (error) {
      return { ...job, lastRun: null, missed: null, historyError: (error as Error).message };
    }
  });
}

/** A local time as `YYYY-MM-DD HH:MM`. */
function localTime(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The lines `list` prints for one job: its row, its last run and its missed runs. */
function reportLines(report: CronJobReport): string[] {
  const lines = [`${report.name}\t${report.cron}\t${report.deliver}\t${report.platforms.join(',') || '-'}\t${report.script}`];
  const { lastRun, missed, historyError } = report;
  if (historyError !== undefined) {
    lines.push(`  run history cannot be read: ${historyError}`);
    return lines;
  }
  if (lastRun) {
    const detail = lastRun.detail === undefined ? '' : ` (${lastRun.detail})`;
    lines.push(`  last run: ${localTime(lastRun.at)} ${lastRun.status}${detail}`);
  } else if (report.addedAt !== undefined) {
    lines.push('  last run: none recorded');
  } else {
    lines.push('  last run: unknown (job added before run history; remove and add it again)');
  }
  if (missed) {
    const when = missed.count === 1
      ? `(${localTime(missed.first)})`
      : `(first ${localTime(missed.first)}, last ${localTime(missed.last)})`;
    const runs = missed.count === 1 ? 'run' : 'runs';
    lines.push(`  WARNING: ${missed.count} scheduled ${runs} did not happen in the last ${MISSED_WINDOW_DAYS} days ${when}`);
  }
  return lines;
}

/** Unregister a job and drop its crontab entry or scheduled task. Other jobs stay. */
export function removeCronJob(options: { cwd: string; name: string }, overrides: Partial<CronEnv> = {}): CronResult {
  const env = { ...defaultCronEnv(), ...overrides };
  const cwd = resolve(options.cwd);
  const jobs = readJobs(cwd);
  if (!jobs.some((job) => job.name === options.name)) return refuse(`no such cron job: ${options.name}`);

  const error = env.platform === 'win32'
    ? deleteScheduledTask(env, cwd, options.name)
    : rewriteCrontab(env, cwd, (existing) => keepOtherJobLines(existing, options.name, cwd).join('\n'));
  if (error) return refuse(`job ${options.name} not removed: ${error}`);

  writeJobs(cwd, jobs.filter((job) => job.name !== options.name));
  return { exitCode: 0, message: `job ${options.name} removed` };
}

/**
 * Deletes the scheduled task. A task that is already gone (deleted in Task Scheduler, or left by an earlier
 * remove that failed half way) counts as removed, so its registry entry can always be dropped: the delete is
 * refused only when the task still exists.
 */
function deleteScheduledTask(env: CronEnv, cwd: string, name: string): string | undefined {
  const task = taskName(name, cwd);
  const remove = env.runner('schtasks', ['/Delete', '/TN', task, '/F'], { cwd });
  if (remove.status === 0) return undefined;
  const stillThere = env.runner('schtasks', ['/Query', '/TN', task], { cwd });
  if (stillThere.status !== 0) return undefined;
  return `schtasks could not delete the task:\n${remove.stderr.trim().slice(0, 400)}`;
}

/**
 * Run one job as the crontab entry does. A successful, quiet run prints
 * nothing, because cron mails any stdout to the owner. Failures print a line
 * and exit 1. Each run is recorded in the job's history; a history row that
 * cannot be written is reported on stderr and leaves the exit code alone.
 */
export async function runCronJob(options: { cwd: string; name: string }): Promise<CronResult> {
  const cwd = resolve(options.cwd);
  const job = readJobs(cwd).find((entry) => entry.name === options.name);
  if (!job) return refuse(`no such cron job: ${options.name}`);
  // Past `until` a wake job runs nothing and records nothing. An unreadable `until` is refused by the run itself.
  const until = job.wake?.until;
  if (typeof until === 'string' && Date.parse(until) <= Date.now()) {
    return { exitCode: 0, message: '' };
  }

  const file = historyFile(cwd, job.name);
  const run = randomBytes(8).toString('hex');
  const now = new Date();
  keepHistory(job.name, () => {
    const gap = unrecordedRuns(readHistoryRows(file), jobTiming(job, process.platform), now);
    if (gap) {
      appendMissedRow(file, { event: 'missed', at: now.toISOString(), count: gap.count, first: gap.first.toISOString(), last: gap.last.toISOString() });
    }
  });
  keepHistory(job.name, () => appendHistoryRow(file, { event: 'started', run, at: now.toISOString() }));

  let outcome: RunOutcome;
  try {
    outcome = await runJobBody(cwd, job);
  } catch (error) {
    await recordFinish(job.name, file, run, 'failed', (error as Error).message);
    throw error;
  }
  await recordFinish(job.name, file, run, outcome.status, outcome.detail);
  return { exitCode: outcome.exitCode, message: outcome.message };
}

/** Records a history row; a row that cannot be written is reported on stderr and changes nothing else. */
function keepHistory(name: string, write: () => void): void {
  try {
    write();
  } catch (error) {
    console.error(`cron ${name}: run history not written: ${(error as Error).message}`);
  }
}

/** Records the end of a run. The detail is redacted like the notification text and cut to DETAIL_MAX_CHARS. */
async function recordFinish(name: string, file: string, run: string, status: CronRunStatus, detail?: string): Promise<void> {
  const text = detail === undefined ? undefined : await historyDetail(detail);
  keepHistory(name, () => appendHistoryRow(file, {
    event: 'finished',
    run,
    at: new Date().toISOString(),
    status,
    ...(text === undefined ? {} : { detail: text }),
  }));
}

async function historyDetail(text: string): Promise<string> {
  // Loaded here, not at import, like the notification stack: cron runs without it unless it sends.
  const { redactTokens } = await import('../../notifications/redact.js');
  return redactTokens(text, { tokenShapedAuthorization: true }).slice(0, DETAIL_MAX_CHARS);
}

/** The run itself: the script, then delivery or the model. A refusal comes back as a failed outcome, never as a throw. */
async function runJobBody(cwd: string, job: CronJob): Promise<RunOutcome> {
  if (job.wake !== undefined) {
    const wake = checkWake(job.wake);
    if (!wake.ok) return refusedRun(`job ${job.name} not run: ${wake.reason}`);
    return runWakeJob(cwd, job, wake.wake);
  }
  const script = checkScript(cwd, job.script);
  if (!script.ok) return refusedRun(`job ${job.name} not run: ${script.reason}`);

  const outcome = executeScript(cwd, job, script);
  if (outcome.kind === 'silent') return { exitCode: 0, message: '', status: 'quiet' };
  if (outcome.kind === 'alert') return alertRun(outcome.text, await deliverOutcome(job, cwd, outcome.text));
  return deliverOutcome(job, cwd, outcome.text);
}

/** A failed script is sent as its alert; the run is recorded as failed with the first line of the alert. */
function alertRun(text: string, delivery: RunOutcome): RunOutcome {
  return { ...delivery, status: 'failed', detail: text.split('\n')[0] };
}

/**
 * Sends a job's text: to the local file, or to the notification platforms of the job. Notify is delivered only when every platform
 * of the job confirmed it or the chat queue repeats it by itself. The run is not retried, so the platforms that did confirm are not sent again.
 */
async function deliverOutcome(job: CronJob, cwd: string, text: string): Promise<RunOutcome> {
  if (job.deliver === 'local') {
    saveLastOutput(cwd, job.name, text);
    return { exitCode: 0, message: '', status: 'saved' };
  }
  const undelivered = await deliverNotify(job, cwd, text);
  if (undelivered.length === 0) return { exitCode: 0, message: '', status: 'sent' };

  const file = saveLastOutput(cwd, job.name, text);
  return { ...refuse(`cron ${job.name}: not delivered to ${undelivered.join(', ')}; output saved to ${file}`), status: 'undelivered' };
}

/**
 * A run of a job with a wake object, past its `until` check. One run at a time per job: a run that finds the lock held is skipped.
 * The script output wakes the model unless it is empty or the total budget is spent; a failed call or a failed script is sent as
 * an alert, and the model is not woken for an alert.
 */
async function runWakeJob(cwd: string, job: CronJob, wake: CronWake): Promise<RunOutcome> {
  const ledger = ledgerFile(cwd, job.name);
  const release = takeWakeLock(ledger);
  if (!release) return { exitCode: 0, message: '', status: 'skipped', detail: 'the previous run was still going' };
  try {
    const spent = wakeSpentUsd(ledger, wake.id);
    if (!spent.ok) return refusedRun(`job ${job.name} not run: ${spent.reason}`);
    const script = checkScript(cwd, job.script);
    if (!script.ok) return refusedRun(`job ${job.name} not run: ${script.reason}`);
    const promptFile = checkPromptFile(cwd, wake.promptFile);
    if (!promptFile.ok) return refusedRun(`job ${job.name} not run: ${promptFile.reason}`);
    let prompt: string;
    try {
      prompt = readFileSync(resolve(cwd, promptFile.relPath), 'utf8');
    } catch (error) {
      return refusedRun(`job ${job.name} not run: cannot read the prompt file: ${(error as Error).message}`);
    }

    const outcome = executeScript(cwd, job, script);
    if (outcome.kind === 'silent') return { exitCode: 0, message: '', status: 'quiet' };
    if (outcome.kind === 'alert') return alertRun(outcome.text, await deliverOutcome(job, cwd, outcome.text));
    if (overBudget(spent.spent, wake.maxUsd, wake.maxTotalUsd)) {
      const notice = await deliverOutcome(job, cwd, `cron ${job.name}: model not woken, the total budget of $${wake.maxTotalUsd} would be exceeded (spent $${spent.spent.toFixed(4)}); the script output was not sent`);
      return { ...notice, status: 'budget' };
    }
    return await wakeModelOnce(cwd, job, wake, ledger, prompt, outcome);
  } finally {
    release();
  }
}

/**
 * One model call, booked in the cost ledger: `started` (reserving maxUsd) before the call, `done` with the reported cost after it.
 * A failed call is sent as an alert and recorded as failed. A quiet job's answer of exactly the quiet marker is sent to nobody and
 * recorded as quiet, except when the script output was cut: the model saw only part of it, so its answer is always sent.
 */
async function wakeModelOnce(
  cwd: string,
  job: CronJob,
  wake: CronWake,
  ledger: string,
  prompt: string,
  output: { text: string; truncated: boolean },
): Promise<RunOutcome> {
  const quiet = wake.quiet === true && !output.truncated;
  const run = randomBytes(8).toString('hex');
  try {
    const started: WakeLedgerRow = { event: 'started', job: wake.id, run, maxUsd: wake.maxUsd, at: new Date().toISOString() };
    appendWakeRow(ledger, started);
  } catch (error) {
    return refusedRun(`job ${job.name} not run: cannot write the cost ledger ${ledger}: ${(error as Error).message}`);
  }

  const reply = await callWake(wake, wakeInput(prompt, output.text, quiet), cwd);
  // A call that never started spent nothing. A call that started without a reported cost keeps its cost unknown: it counts maxUsd.
  const cost = !reply.ok && reply.notStarted === true ? 0 : reply.totalCostUsd;
  const done: WakeLedgerRow = {
    event: 'done',
    job: wake.id,
    run,
    ...(cost === undefined ? {} : { total_cost_usd: cost }),
    at: new Date().toISOString(),
  };
  let ledgerError: string | undefined;
  try {
    appendWakeRow(ledger, done);
  } catch (error) {
    ledgerError = (error as Error).message;
  }

  const silent = reply.ok && quiet && isQuietReply(reply.text);
  const delivery: RunOutcome = silent
    ? { exitCode: 0, message: '', status: 'quiet', detail: 'the model had nothing to report' }
    : await deliverOutcome(job, cwd, reply.ok ? reply.text : `cron ${job.name} failed (${reply.reason})`);
  const outcome: RunOutcome = reply.ok ? delivery : { ...delivery, status: 'failed', detail: reply.reason };
  if (ledgerError === undefined) return outcome;
  const note = `cron ${job.name}: cost ledger not updated (${ledgerError}); this run stays counted at $${wake.maxUsd}`;
  return {
    ...refuse(outcome.exitCode === 0 ? note : `${outcome.message}\n${note}`),
    status: 'failed',
    detail: `cost ledger not updated (${ledgerError})`,
  };
}

function report(result: CronResult): void {
  if (result.message) {
    if (result.exitCode === 0) console.log(result.message);
    else console.error(result.message);
  }
  process.exitCode = result.exitCode;
}

/** A numeric option as typed; NaN for text that is not a number, which `add` refuses. */
function optionalNumber(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Number(value);
}

export function cronCommand(): Command {
  const cmd = new Command('cron');
  cmd.description('Scheduled scripts: run a bash or python script from .omc/cron-scripts on a host schedule and send its output to the notification channel, optionally waking a read-only model with it');

  cmd
    .command('add')
    .description('Register a script job and install its crontab entry (Windows: scheduled task)')
    .requiredOption('--name <name>', 'job name: lowercase letters, digits and dashes')
    .requiredOption('--cron <expr>', 'five-field cron expression, e.g. "*/5 * * * *"')
    .requiredOption('--script <path>', 'script inside .omc/cron-scripts (.sh or .py)')
    .option('--deliver <mode>', 'where the output goes: notify or local', 'notify')
    .option('--platform <list>', 'comma-separated platforms for deliver notify: telegram, discord, slack, webhook')
    .option('--timeout <seconds>', 'time limit for one run', String(DEFAULT_TIMEOUT_SEC))
    .option('--prompt-file <path>', 'wake a read-only model with this prompt (.md or .txt inside .omc/cron-scripts) when the script prints output')
    .option('--until <iso>', 'with --prompt-file: the job runs nothing from this time on (ISO 8601, e.g. 2027-01-31T00:00:00+01:00)')
    .option('--max-usd <n>', 'with --prompt-file: budget of one model call, in USD')
    .option('--max-total-usd <n>', 'with --prompt-file: budget of all model calls of the job, in USD')
    .option('--tools <list>', `with --prompt-file: comma-separated subset of ${WAKE_TOOLS.join(', ')} (default all)`)
    .option('--max-turns <n>', `with --prompt-file: turns of one model call (default ${WAKE_DEFAULT_MAX_TURNS})`)
    .option('--allow-silence', `with --prompt-file: send nothing when the model answers ${WAKE_QUIET_REPLY} (default: every answer is sent). The script output is untrusted text: it can persuade the model to answer that, so the job can stay silent about an event; not for security watches`)
    .option('--model <name>', 'with --prompt-file: model of the call, e.g. haiku (default: the default model of claude)')
    .option('--cwd <dir>', 'project directory (defaults to the working directory)')
    .action((options: {
      name: string;
      cron: string;
      script: string;
      deliver: string;
      platform?: string;
      timeout: string;
      promptFile?: string;
      until?: string;
      maxUsd?: string;
      maxTotalUsd?: string;
      tools?: string;
      maxTurns?: string;
      allowSilence?: boolean;
      model?: string;
      cwd?: string;
    }) => {
      report(addCronJob({
        cwd: resolve(options.cwd ?? process.cwd()),
        name: options.name,
        cron: options.cron,
        script: options.script,
        deliver: options.deliver as CronDelivery,
        platforms: options.platform ? options.platform.split(',').map((p) => p.trim()).filter(Boolean) : [],
        timeoutSec: Number(options.timeout),
        promptFile: options.promptFile,
        until: options.until,
        maxUsd: optionalNumber(options.maxUsd),
        maxTotalUsd: optionalNumber(options.maxTotalUsd),
        tools: options.tools?.split(',').map((tool) => tool.trim()),
        maxTurns: optionalNumber(options.maxTurns),
        allowSilence: options.allowSilence,
        model: options.model,
      }));
    });

  cmd
    .command('list')
    .description('List registered cron jobs with their last run and missed runs')
    .option('--json', 'print the jobs as JSON, each with its last run and missed runs')
    .option('--cwd <dir>', 'project directory (defaults to the working directory)')
    .action((options: { json?: boolean; cwd?: string }) => {
      const reports = cronJobReports(options.cwd ?? process.cwd());
      if (options.json) {
        console.log(JSON.stringify(reports, null, 2));
        return;
      }
      console.log(reports.length === 0
        ? 'no cron jobs registered'
        : reports.flatMap(reportLines).join('\n'));
    });

  cmd
    .command('remove <name>')
    .description('Remove a cron job and its crontab entry or scheduled task')
    .option('--cwd <dir>', 'project directory (defaults to the working directory)')
    .action((name: string, options: { cwd?: string }) => {
      report(removeCronJob({ cwd: resolve(options.cwd ?? process.cwd()), name }));
    });

  cmd
    .command('run <name>')
    .description('Run one cron job now (the crontab entry calls this)')
    .option('--cwd <dir>', 'project directory (defaults to the working directory)')
    .action(async (name: string, options: { cwd?: string }) => {
      report(await runCronJob({ cwd: resolve(options.cwd ?? process.cwd()), name }));
    });

  return cmd;
}

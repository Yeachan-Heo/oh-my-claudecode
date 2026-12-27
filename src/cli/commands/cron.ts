/**
 * Scripted cron jobs without a model (`omc cron`).
 *
 *   omc cron add --name <name> --cron <expr> --script .omc/cron-scripts/<file>
 *   omc cron list [--json]
 *   omc cron remove <name>
 *   omc cron run <name>          (what the crontab entry calls)
 *
 * A job runs a bash or python script from .omc/cron-scripts on a host schedule.
 * No model takes part. The script's stdout goes to the notification channel.
 * Silencing rules are ported from hermes-agent (MIT), file
 * apps/docs/content/en/guides/cron-script-only.md: an empty output is quiet,
 * and a final {"wakeAgent": false} line is quiet.
 */

import { Command } from 'commander';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { extname, join, relative, resolve, sep } from 'path';
import { getProjectOmcDir } from '../../lib/worktree-paths.js';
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

type ScriptCheck = { ok: true; relPath: string; interpreter: string } | { ok: false; reason: string };
type ScriptOutcome = { kind: 'silent' } | { kind: 'output'; text: string };

const refuse = (message: string): CronResult => ({ exitCode: 1, message });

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
 * The script must be a regular file, not a link, with a supported extension,
 * and its real path must be inside the real .omc/cron-scripts directory.
 */
function checkScript(cwd: string, script: string): ScriptCheck {
  const interpreter = INTERPRETERS[extname(script)];
  if (!interpreter) return { ok: false, reason: `unsupported script extension "${extname(script)}": use .sh or .py` };
  if (!existsSync(scriptsDir(cwd))) return { ok: false, reason: 'missing .omc/cron-scripts directory' };

  const abs = resolve(cwd, script);
  let entry;
  try {
    entry = lstatSync(abs);
  } catch {
    return { ok: false, reason: `script not found: ${script}` };
  }
  if (entry.isSymbolicLink()) return { ok: false, reason: `script is a symbolic link: ${script}` };
  if (!entry.isFile()) return { ok: false, reason: `script is not a regular file: ${script}` };

  const realDir = realpathSync(scriptsDir(cwd));
  if (!realpathSync(abs).startsWith(realDir + sep)) {
    return { ok: false, reason: `script must live in .omc/cron-scripts: ${script}` };
  }
  return { ok: true, relPath: relative(cwd, abs).split(sep).join('/'), interpreter };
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
    kind: 'output',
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
  const lastLine = stdout.split('\n').pop()?.trim();
  if (isWakeAgentOff(lastLine)) return { kind: 'silent' };
  if (stdout === '') return { kind: 'silent' };
  return { kind: 'output', text: truncateUtf8(stdout, MAX_OUTPUT_BYTES) };
}

/**
 * Send through notify with exactly the job's platforms switched on; no other platform, adapter included, gets the output.
 * Returns the job's platforms that did not confirm delivery; an empty list means every one of them did.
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
    const { notify } = await import('../../notifications/index.js');
    // A cron output takes no reply, so it must not register the current tmux or Herdr pane for one.
    const result = await notify('cron-output', {
      sessionId: `cron:${job.name}`,
      projectPath: cwd,
      cronOutput: text,
      tmuxPaneId: '',
      tmuxSession: '',
      platforms: job.platforms.flatMap((platform) => PLATFORM_TARGETS[platform]),
    });
    // A platform is delivered when every variant it dispatched confirmed; a variant that was not dispatched is not counted.
    return job.platforms.filter((platform) => {
      const sent = result?.results.filter((r) => PLATFORM_TARGETS[platform].includes(r.platform)) ?? [];
      return sent.length === 0 || sent.some((r) => !r.success);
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

  const job: CronJob = { name, cron: expr, script: script.relPath, deliver, platforms: platforms as CronPlatform[], timeoutSec };
  writeJobs(cwd, [...jobs, job]);
  return { exitCode: 0, message: `job ${name} registered (${plan.platform === 'cron' ? plan.crontabLine : `scheduled task ${taskName(name, cwd)}`})` };
}

function createScheduledTask(env: CronEnv, cwd: string, args: string[]): string | undefined {
  const create = env.runner('schtasks', args, { cwd });
  return create.status !== 0 ? `schtasks could not create the task:\n${create.stderr.trim().slice(0, 400)}` : undefined;
}

export function listCronJobs(cwd: string): CronJob[] {
  return readJobs(resolve(cwd));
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
 * and exit 1.
 */
export async function runCronJob(options: { cwd: string; name: string }): Promise<CronResult> {
  const cwd = resolve(options.cwd);
  const job = readJobs(cwd).find((entry) => entry.name === options.name);
  if (!job) return refuse(`no such cron job: ${options.name}`);
  const script = checkScript(cwd, job.script);
  if (!script.ok) return refuse(`job ${job.name} not run: ${script.reason}`);

  const outcome = executeScript(cwd, job, script);
  if (outcome.kind === 'silent') return { exitCode: 0, message: '' };

  if (job.deliver === 'local') {
    saveLastOutput(cwd, job.name, outcome.text);
    return { exitCode: 0, message: '' };
  }
  // Delivered only when every platform of the job confirmed it. The run is not retried, so the platforms that did confirm are not sent again.
  const undelivered = await deliverNotify(job, cwd, outcome.text);
  if (undelivered.length === 0) return { exitCode: 0, message: '' };

  const file = saveLastOutput(cwd, job.name, outcome.text);
  return refuse(`cron ${job.name}: not delivered to ${undelivered.join(', ')}; output saved to ${file}`);
}

function report(result: CronResult): void {
  if (result.message) {
    if (result.exitCode === 0) console.log(result.message);
    else console.error(result.message);
  }
  process.exitCode = result.exitCode;
}

export function cronCommand(): Command {
  const cmd = new Command('cron');
  cmd.description('Scheduled scripts without a model: run a bash or python script from .omc/cron-scripts on a host schedule and send its output to the notification channel');

  cmd
    .command('add')
    .description('Register a script job and install its crontab entry (Windows: scheduled task)')
    .requiredOption('--name <name>', 'job name: lowercase letters, digits and dashes')
    .requiredOption('--cron <expr>', 'five-field cron expression, e.g. "*/5 * * * *"')
    .requiredOption('--script <path>', 'script inside .omc/cron-scripts (.sh or .py)')
    .option('--deliver <mode>', 'where the output goes: notify or local', 'notify')
    .option('--platform <list>', 'comma-separated platforms for deliver notify: telegram, discord, slack, webhook')
    .option('--timeout <seconds>', 'time limit for one run', String(DEFAULT_TIMEOUT_SEC))
    .option('--cwd <dir>', 'project directory (defaults to the working directory)')
    .action((options: { name: string; cron: string; script: string; deliver: string; platform?: string; timeout: string; cwd?: string }) => {
      report(addCronJob({
        cwd: resolve(options.cwd ?? process.cwd()),
        name: options.name,
        cron: options.cron,
        script: options.script,
        deliver: options.deliver as CronDelivery,
        platforms: options.platform ? options.platform.split(',').map((p) => p.trim()).filter(Boolean) : [],
        timeoutSec: Number(options.timeout),
      }));
    });

  cmd
    .command('list')
    .description('List registered cron jobs')
    .option('--json', 'print the registry as JSON')
    .option('--cwd <dir>', 'project directory (defaults to the working directory)')
    .action((options: { json?: boolean; cwd?: string }) => {
      const jobs = listCronJobs(options.cwd ?? process.cwd());
      if (options.json) {
        console.log(JSON.stringify(jobs, null, 2));
        return;
      }
      console.log(jobs.length === 0
        ? 'no cron jobs registered'
        : jobs.map((job) => `${job.name}\t${job.cron}\t${job.deliver}\t${job.platforms.join(',') || '-'}\t${job.script}`).join('\n'));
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

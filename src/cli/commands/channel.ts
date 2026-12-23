import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { getGitTopLevel, getOmcRoot } from '../../lib/worktree-paths.js';
import { CHANNEL_SERVER_NAME, type ChannelServerEntry, channelServerEntry } from '../../mcp/channel-config.js';
import { parseChannelSourceList } from '../../mcp/channel-sources.js';
import { channelOpsEnabled, ingressQueuePath } from '../../notifications/channel-state.js';
import { probePlatforms, probesFailed, type PlatformProbes } from '../../notifications/channel-probe.js';
import { openIngressQueue, type IngressState } from '../../notifications/ingress-queue.js';
import { buildDaemonConfig, configuredPlatforms, getReplyListenerStatus, logReplyListener } from '../../notifications/reply-listener.js';
import { startupVerdict, type StartupFailure, type StartupVerdict } from '../../notifications/startup-failures.js';
import { probeLiveness, type LivenessDeps, type LivenessResult } from '../../notifications/daemon-liveness.js';
import { sampleProcess } from '../../features/proc-sample.js';
import { directoryEntries, type ContactKind } from '../../notifications/observed-contacts.js';
import { quoteForCmd } from '../tmux-utils.js';

const DEFAULT_SOURCES = 'inbox';
const DEFAULT_FRESH_SECONDS = 7 * 24 * 60 * 60;

interface ChannelOptions {
  sources: string;
}

interface McpConfig {
  mcpServers: Record<string, ChannelServerEntry>;
}

/**
 * `omc channel` command group. `launch` starts Claude Code with the omc-channel server that carries the
 * sources named by --sources. Off unless OMC_CHANNEL=1. The server is not written to the shared MCP registry,
 * so ordinary sessions do not start its sources.
 */
export function channelCommand(): Command {
  const channel = new Command('channel');
  channel.description('Run Claude Code with the omc-channel server (requires OMC_CHANNEL=1)');

  channel
    .command('launch')
    .description('Start claude with the omc-channel server; arguments after -- go to claude')
    .option('--sources <list>', 'comma-separated channel sources', DEFAULT_SOURCES)
    .allowExcessArguments(true)
    .action((options: ChannelOptions, command: Command) => runLaunch(options, command.args));

  channel
    .command('print-config')
    .description('Print the MCP config for .mcp.json (without OMC_CHANNEL, which the shell that starts claude exports)')
    .option('--sources <list>', 'comma-separated channel sources', DEFAULT_SOURCES)
    .action((options: ChannelOptions) => runPrintConfig(options));

  channel
    .command('status')
    .description('Show the reply listener, its queue and the platforms (requires OMC_CHANNELS_OPS=1)')
    .option('--probe', 'check each configured platform token against its API; exit 1 when one is refused')
    .option('--json', 'print JSON')
    .action((options: StatusOptions) => runStatus(options));

  const deadLetters = channel
    .command('dead-letters')
    .description('Replies not injected: five failed attempts, or one that may have reached the pane (requires OMC_CHANNELS_OPS=1)');

  deadLetters
    .command('list')
    .description('List dead replies without their text')
    .option('--json', 'print JSON')
    .action((options: { json?: boolean }) => runDeadLetterList(options));

  deadLetters
    .command('resubmit <id>')
    .description('Put a dead reply back in the queue for one more injection; one that may have reached the pane can be typed twice')
    .action((id: string) => runDeadLetterResubmit(id));

  const directory = channel
    .command('directory')
    .description('Chats and people the reply listener has seen (requires OMC_CHANNELS_OPS=1)');

  for (const [name, kind] of [['peers', 'peer'], ['groups', 'group']] as const) {
    directory
      .command(name)
      .description(`List the ${name} seen within --fresh seconds, most recent first`)
      .option('--fresh <seconds>', 'only contacts seen within this many seconds', String(DEFAULT_FRESH_SECONDS))
      .option('--json', 'print JSON')
      .action((options: DirectoryOptions) => runDirectory(name, kind, options));
  }

  return channel;
}

function runLaunch(options: ChannelOptions, claudeArgs: string[]): void {
  if (!requireChannelSwitch('omc channel launch')) return;
  // Only the private launch config sets the switch: the entry that print-config prints leaves it to the shell that starts claude.
  const config = mcpConfig(options.sources, { OMC_CHANNEL: '1' });
  if (config === null) return;
  const configPath = writeMcpConfig(config);
  // The flag takes its value after '=': claude reads a space-separated value as a list of servers, which would take the arguments after it.
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnClaude([
      '--mcp-config',
      configPath,
      `--dangerously-load-development-channels=server:${CHANNEL_SERVER_NAME}`,
      ...claudeArgs,
    ]);
  } catch (error) {
    console.error(`Cannot start claude: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  if (result.error) {
    console.error(`Cannot start claude: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }
  if (process.platform === 'win32' && result.status === 9009) {
    console.error('Cannot start claude: claude is not in PATH.');
    process.exitCode = 1;
    return;
  }
  process.exitCode = result.status ?? 1;
}

/**
 * Starts claude. On Windows the command always goes through cmd.exe, as runClaudeDirect in launch.ts does: a direct
 * spawn of 'claude' searches the project directory before PATH on Node 20, so a claude.exe planted there would run.
 * cmd.exe honours NoDefaultCurrentDirectoryInExePath, which the CLI entry sets. Elsewhere claude is spawned directly.
 */
function spawnClaude(args: string[]): ReturnType<typeof spawnSync> {
  if (process.platform !== 'win32') return spawnSync('claude', args, { stdio: 'inherit' });
  const comspec = process.env.COMSPEC || 'cmd.exe';
  const commandLine = ['claude', ...args].map(cmdArgument).join(' ');
  return spawnSync(comspec, ['/d', '/s', '/c', commandLine], { stdio: 'inherit', windowsVerbatimArguments: true });
}

/**
 * One argument on the cmd.exe command line, quoted as quoteForCmd does. Four forms do not reach claude.cmd unchanged
 * and are refused with a message: a percent sign (cmd.exe expands %name%), a line break or NUL, a backslash before a
 * quote (the quote is read as literal, so the closing quote is lost), and a final backslash in a quoted argument (the
 * closing quote is read as literal, so the next argument joins this one).
 */
function cmdArgument(arg: string): string {
  if (/[\0\r\n%]/.test(arg)) {
    throw new Error(
      `an argument ${JSON.stringify(arg)} has a line break, a NUL or a % sign, which claude.cmd cannot receive through cmd.exe`,
    );
  }
  if (/\\"/.test(arg)) {
    throw new Error('an argument has a backslash before a quote, which claude.cmd cannot receive through cmd.exe');
  }
  const quoted = quoteForCmd(arg);
  if (quoted !== arg && arg.endsWith('\\')) {
    throw new Error(
      'an argument is quoted for cmd.exe and ends with a backslash, which cmd.exe would join to the next argument',
    );
  }
  return quoted;
}

function runPrintConfig(options: ChannelOptions): void {
  if (!requireChannelSwitch('omc channel print-config')) return;
  const config = mcpConfig(options.sources);
  if (config === null) return;
  console.log(JSON.stringify(config, null, 2));
}

interface StatusOptions {
  probe?: boolean;
  json?: boolean;
}

interface ChannelStatusReport {
  daemon: {
    running: boolean;
    pid: number | null;
    lastPollAt: string | null;
    messagesInjected: number;
    errors: number;
    lastError: string | null;
  };
  queue: Record<IngressState, number>;
  startupFailures: StartupFailure[];
  startupVerdict: StartupVerdict | 'unconfigured';
  partial: boolean;
  platforms: PlatformProbes;
  liveness: LivenessResult | null;
}

const DEFAULT_POLL_INTERVAL_MS = 3000;

function requireOpsSwitch(command: string): boolean {
  if (channelOpsEnabled()) return true;
  console.error(`${command} is off. Set OMC_CHANNELS_OPS=1 to enable it.`);
  process.exitCode = 1;
  return false;
}

function openQueue() {
  return openIngressQueue(ingressQueuePath());
}

async function runStatus(options: StatusOptions): Promise<void> {
  if (!requireOpsSwitch('omc channel status')) return;
  const daemon = getReplyListenerStatus().state;
  const queue = openQueue();
  const queueCounts = queue.countByState();
  queue.close();
  // Read without a probe too: only failures of configured platforms count toward the verdict. Nothing is sent here.
  const config = await buildDaemonConfig();
  const startupFailures = daemon?.startupFailures ?? [];
  // With no configured platform nothing was started, so the verdict is never ok.
  const configured = config ? configuredPlatforms(config) : [];
  const verdict = configured.length === 0 ? 'unconfigured' : startupVerdict(configured, startupFailures);
  const liveness =
    options.probe && daemon?.isRunning === true
      ? await probeLiveness(livenessDeps(), config?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
      : null;
  const report: ChannelStatusReport = {
    daemon: {
      running: daemon?.isRunning === true,
      pid: daemon?.pid ?? null,
      lastPollAt: daemon?.lastPollAt ?? null,
      messagesInjected: daemon?.messagesInjected ?? 0,
      errors: daemon?.errors ?? 0,
      lastError: daemon?.lastError ?? null,
    },
    queue: queueCounts,
    startupFailures,
    startupVerdict: verdict,
    partial: verdict === 'partial',
    platforms: options.probe && config ? await probePlatforms(config) : {},
    liveness,
  };
  if (probesFailed(report.platforms) || liveness?.verdict === 'stalled') process.exitCode = 1;

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`daemon: ${report.daemon.running ? 'running' : 'stopped'}, injected ${report.daemon.messagesInjected}, errors ${report.daemon.errors}`);
  console.log(`queue: pending ${report.queue.pending}, done ${report.queue.done}, dead ${report.queue.dead}`);
  if (report.startupFailures.length > 0) {
    console.log(`${report.startupVerdict}: ${report.startupFailures.map((failure) => failure.platform).join(', ')} refused at startup`);
  }
  for (const [name, probe] of Object.entries(report.platforms)) {
    console.log(`${name}: ${probe?.ok ? 'ok' : `failed (${probe?.ok === false ? probe.reason : 'unknown'})`}`);
  }
  if (report.liveness) console.log(`daemon liveness: ${describeLiveness(report.liveness)}`);
}

/** The daemon's process state as the probe saw it; `ps` on macOS, /proc elsewhere. */
function livenessDeps(): LivenessDeps {
  return {
    readDaemon: () => {
      const state = getReplyListenerStatus().state;
      return { pid: state?.isRunning === true ? state.pid : null, lastPollAt: state?.lastPollAt ?? null };
    },
    sample: (pid) => sampleProcess(pid, process.platform === 'linux' ? '/proc' : null),
    // Without ps (Windows) no sample is possible; the probe reports that rather than calling the daemon stopped
    available: () => process.platform === 'linux' || sampleProcess(process.pid, null) !== null,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    log: logReplyListener,
  };
}

function describeLiveness(liveness: LivenessResult): string {
  if (liveness.verdict === 'ok' || liveness.verdict === 'stopped') return liveness.verdict;
  if (liveness.verdict === 'unavailable') return 'not available on this platform';
  const { evidence } = liveness;
  return `${liveness.verdict} (pid ${evidence.pid}, state ${evidence.state ?? '?'}, wchan ${evidence.wchan ?? '-'}, CPU delta ${evidence.cpuDelta}, RSS ${evidence.rssKb ?? '?'} kB, last poll ${evidence.lastPollAgeMs} ms ago)`;
}

function runDeadLetterList(options: { json?: boolean }): void {
  if (!requireOpsSwitch('omc channel dead-letters list')) return;
  const queue = openQueue();
  try {
    const rows = queue.listDead().map(({ id, platform, ts, attempts, lastError }) => ({
      id,
      platform,
      ts,
      attempts,
      lastError,
    }));
    if (options.json) {
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    for (const row of rows) {
      console.log(`${row.id}\t${row.platform}\t${row.ts}\t${row.attempts}\t${row.lastError ?? ''}`);
    }
  } finally {
    queue.close();
  }
}

interface DirectoryOptions {
  fresh: string;
  json?: boolean;
}

function runDirectory(name: 'peers' | 'groups', kind: ContactKind, options: DirectoryOptions): void {
  if (!requireOpsSwitch(`omc channel directory ${name}`)) return;
  const freshSeconds = Number(options.fresh);
  if (!Number.isFinite(freshSeconds) || freshSeconds <= 0) {
    console.error('--fresh must be a positive number of seconds');
    process.exitCode = 1;
    return;
  }
  const entries = directoryEntries(kind, freshSeconds);
  if (options.json) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  for (const entry of entries) {
    console.log(`${entry.platform}\t${entry.chatId}\t${entry.userId ?? '-'}\t${entry.label}\t${entry.lastSeen}`);
  }
}

function runDeadLetterResubmit(id: string): void {
  if (!requireOpsSwitch('omc channel dead-letters resubmit')) return;
  const rowId = Number(id);
  const queue = openQueue();
  try {
    if (Number.isInteger(rowId) && queue.resubmit(rowId, Date.now())) {
      console.log(`Resubmitted ${rowId}`);
      return;
    }
    console.error(`No dead reply with id ${id}`);
    process.exitCode = 1;
  } finally {
    queue.close();
  }
}

function requireChannelSwitch(command: string): boolean {
  if (process.env.OMC_CHANNEL === '1') return true;
  console.error(`${command} is off. Set OMC_CHANNEL=1 to enable it.`);
  process.exitCode = 1;
  return false;
}

/** The MCP config for the sources, or null (with the error printed) when the omc-channel bundle is missing. */
function mcpConfig(sources: string, env: Record<string, string> = {}): McpConfig | null {
  const entry = channelServerEntry(parseChannelSourceList(sources));
  if (entry === null) {
    console.error('The omc-channel bundle (bridge/channel-mcp.cjs) is missing from this installation.');
    process.exitCode = 1;
    return null;
  }
  return { mcpServers: { [CHANNEL_SERVER_NAME]: { ...entry, env: { ...entry.env, ...env } } } };
}

/** Writes the config to the channel state directory, mode 0600, and returns its path. */
function writeMcpConfig(config: McpConfig): string {
  const dir = join(getOmcRoot(getGitTopLevel() ?? process.cwd()), 'state', 'channel');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'mcp-config.json');
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  // writeFileSync keeps the mode of an existing file, so set it explicitly.
  chmodSync(path, 0o600);
  return path;
}

/**
 * `omc session stuck [target]`: read-only diagnosis of Claude Code sessions that look stuck.
 *
 * - A target made only of digits is a PID and is diagnosed alone.
 * - Any other text is a description of the symptom. It is printed, never passed to a command.
 * - With no target every session that `claude agents --json` lists is diagnosed.
 *
 * The command never sends a signal. It reads /proc, so it runs on Linux only.
 */

import {
  collectProcessEvidence,
  defaultSessionRunner,
  listSessions,
  type ListedSession,
  type ProcessEvidence,
  type SessionRunner,
} from '../../features/session-diagnosis/collect.js';
import { classifyProcess, type Diagnosis } from '../../features/session-diagnosis/classify.js';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';

export interface SessionStuckDeps {
  procRoot?: string;
  platform?: NodeJS.Platform;
  runner?: SessionRunner;
  sleep?: (ms: number) => Promise<void>;
  /** Claude Code's configuration directory. Defaults to getClaudeConfigDir(). */
  configDir?: string;
  write?: (line: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// A space inside one argument is read as this mark in the joined text, so a value that holds spaces stays one value.
const ARG_SPACE = '\u2423';

/**
 * The argument list masked as text. Each argument is masked alone first, with its own spaces, so a rule that needs a space
 * before a flag still reads an argument such as `bash -c 'curl -u user:pass URL'`. The joined text is then masked with the
 * spaces inside each argument marked, so a value that is a separate argument and holds spaces stays one value.
 */
function maskArgv(argv: string[]): string {
  const alone = argv.map((arg) => maskSecrets(arg).split(' ').join(ARG_SPACE));
  return maskSecrets(alone.join(' ')).split(ARG_SPACE).join(' ');
}

/** Control characters other than tab become spaces: a terminal would act on an escape or a bell sequence. */
function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, (char) => (char === '\t' ? char : ' '));
}

/** Command lines and log text are printed only after masking, with control characters removed: a token never reaches output. */
function formatEvidence(evidence: ProcessEvidence): string[] {
  const [first, second] = evidence.samples;
  const diagnosis: Diagnosis = classifyProcess(evidence);
  const lines = [
    `pid ${evidence.pid} (parent ${evidence.ppid}): state ${first.state} then ${second.state}`,
    `  cpu: ${first.cpuPercent.toFixed(1)}% then ${second.cpuPercent.toFixed(1)}%; rss: ${second.rssKb} KB`,
    `  classes: ${diagnosis.classes.join(', ') || 'none'}`,
    ...diagnosis.proposals.map((proposal) => `  proposal: ${proposal}`),
  ];
  if (evidence.connections !== null) lines.push(`  connections: ${evidence.connections}`);
  lines.push(`  command: ${printable(maskArgv(evidence.argv))}`);
  lines.push(`  children: ${evidence.children.length}`);
  for (const child of evidence.children) {
    lines.push(`    pid ${child.pid}, age ${child.ageSeconds} s: ${printable(maskArgv(child.argv))}`);
  }
  if (evidence.logTail !== null) {
    lines.push(`  debug log, last ${evidence.logTail.length} lines:`);
    for (const line of evidence.logTail) lines.push(`    ${printable(line)}`);
  }
  return lines;
}

/** Resolves to the process exit code: 0 done, 1 the target is missing or unreadable, 2 unsupported platform. */
export async function sessionStuckCommand(target: string | undefined, deps: SessionStuckDeps = {}): Promise<number> {
  const write = deps.write ?? ((line: string) => console.log(line));
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') {
    write('omc session stuck: unsupported platform (needs Linux /proc)');
    return 2;
  }
  const procRoot = deps.procRoot ?? '/proc';
  const runner = deps.runner ?? defaultSessionRunner;
  const sleep = deps.sleep ?? defaultSleep;
  const configDir = deps.configDir;

  const listing = listSessions(runner);
  const listed: ListedSession[] = 'sessions' in listing ? listing.sessions : [];

  if (target !== undefined && /^\d+$/.test(target)) {
    const pid = Number(target);
    if (!Number.isSafeInteger(pid) || pid < 1) {
      write(`no process with pid ${target}`);
      return 1;
    }
    const sessionId = listed.find((session) => session.pid === pid)?.sessionId;
    const evidence = await collectProcessEvidence(pid, { procRoot, runner, sleep, configDir, sessionId });
    if (!evidence) {
      write(`no process with pid ${target}`);
      return 1;
    }
    for (const line of formatEvidence(evidence)) write(line);
    return 0;
  }

  if ('error' in listing) {
    write(`cannot list sessions: ${listing.error}`);
    return 1;
  }
  if (target !== undefined) write(`symptom: ${printable(maskSecrets(target))}`);
  if (listed.length === 0) {
    write('no sessions listed');
    return 0;
  }
  for (const session of listed) {
    const evidence = await collectProcessEvidence(session.pid, { procRoot, runner, sleep, configDir, sessionId: session.sessionId });
    if (!evidence) {
      write(`pid ${session.pid}: gone`);
      continue;
    }
    for (const line of formatEvidence(evidence)) write(line);
  }
  return 0;
}

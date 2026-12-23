/**
 * Classes of a session process, from its evidence. Pure: no I/O and no signals.
 * The proposals are text for the operator; nothing here acts on a process.
 */

import { IDLE_CPU_PERCENT, type ProcessEvidence, type ProcSample } from './collect.js';

export const CPU_LOOP_PERCENT = 90;
/** 4 GiB resident. */
export const HIGH_RSS_KB = 4_194_304;

export type StuckClass = 'uninterruptible' | 'stopped' | 'zombie' | 'cpu-loop' | 'network-wait-suspect' | 'high-rss';

const PROPOSALS: Record<StuckClass, string> = {
  uninterruptible:
    'In uninterruptible I/O wait in every sample. Check the disk, network mount or device it reads or writes; a signal cannot end this state until the I/O returns.',
  stopped: "Stopped in every sample (job control or a debugger). Resuming it is the operator's decision.",
  zombie: 'Exited but not reaped. Its parent process has to collect it, so look at the parent.',
  'cpu-loop': `Busy at ${CPU_LOOP_PERCENT}% CPU or more in every sample. Capture a profile or the last debug log lines before deciding to stop it.`,
  'network-wait-suspect':
    'Asleep with almost no CPU in every sample, and sockets open. It may be waiting for input or for a stalled peer; check the connections listed.',
  'high-rss': 'Resident memory is 4 GiB or more. Check for a leak; saving work and restarting the session is the usual fix.',
};

export interface Diagnosis {
  classes: StuckClass[];
  proposals: string[];
}

export function classifyProcess(evidence: Pick<ProcessEvidence, 'samples' | 'connections'>): Diagnosis {
  const everySample = (test: (sample: ProcSample) => boolean) => evidence.samples.every(test);
  const classes: StuckClass[] = [];
  if (everySample((sample) => sample.state === 'D' || sample.state === 'U')) classes.push('uninterruptible');
  // T: stopped by job control or a signal. t: stopped by a debugger (ptrace). Both are stopped.
  if (everySample((sample) => sample.state === 'T' || sample.state === 't')) classes.push('stopped');
  if (everySample((sample) => sample.state === 'Z')) classes.push('zombie');
  if (everySample((sample) => sample.cpuPercent >= CPU_LOOP_PERCENT)) classes.push('cpu-loop');
  // Without an open socket there is no network to be waiting on, so an idle session with none is not flagged.
  if (
    evidence.connections !== null &&
    evidence.connections > 0 &&
    everySample((sample) => sample.state === 'S' && sample.cpuPercent < IDLE_CPU_PERCENT)
  ) {
    classes.push('network-wait-suspect');
  }
  if (everySample((sample) => sample.rssKb >= HIGH_RSS_KB)) classes.push('high-rss');
  return { classes, proposals: classes.map((stuckClass) => PROPOSALS[stuckClass]) };
}

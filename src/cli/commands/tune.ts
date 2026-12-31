import { reviewCorrections, confirmCorrection, rejectCorrection } from '../../features/tuner/preferences.js';
import { runTuner, type RunTarget } from '../../features/tuner/run.js';
import { revertSkill } from '../../features/tuner/skills.js';
import { formatTunerStatus, setTunerMode } from '../../features/tuner/state.js';

// The offline tuners: `omc tune status|on|off|run|revert|review|confirm|reject`. The tuners are off by default.

export interface TuneCommandOptions {
  cwd?: string;
  now?: number;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

const USAGE = 'usage: omc tune status | on | off | run [all|skills|preferences] | revert <skill> | review [cursor] | confirm <id> | reject <id>';
const RUN_TARGETS: readonly RunTarget[] = ['all', 'skills', 'preferences'];

/**
 * Runs one `omc tune` command and returns its exit code.
 */
export async function runTuneCommand(words: string[], options: TuneCommandOptions = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? Date.now();
  const log = options.log ?? ((line: string) => console.log(line));
  const error = options.error ?? ((line: string) => console.error(line));
  const [action, argument] = words;

  if (action === 'status') {
    for (const line of formatTunerStatus(cwd, now)) log(line);
    return 0;
  }
  if (action === 'on' || action === 'off') {
    setTunerMode(cwd, action);
    for (const line of formatTunerStatus(cwd, now)) log(line);
    return 0;
  }
  if (action === 'run') {
    const target = (argument ?? 'all') as RunTarget;
    if (!RUN_TARGETS.includes(target)) {
      error(USAGE);
      return 2;
    }
    const result = await runTuner({ directory: cwd, target, now });
    if (result.status === 'off') {
      error('tuner is off: run `omc tune on` first');
      return 1;
    }
    for (const line of result.lines) log(line);
    log(`model calls: ${result.calls}`);
    return 0;
  }
  if (action === 'revert') {
    if (!argument) {
      error(USAGE);
      return 2;
    }
    try {
      log(`restored ${await revertSkill({ directory: cwd, name: argument })}`);
      return 0;
    } catch (caught) {
      error(caught instanceof Error ? caught.message : String(caught));
      return 1;
    }
  }
  if (action === 'review') {
    const cursor = argument === undefined ? 0 : Number(argument);
    if (!Number.isInteger(cursor) || cursor < 0) {
      error(USAGE);
      return 2;
    }
    try {
      const page = await reviewCorrections({ directory: cwd, cursor });
      for (const line of page.lines) log(line);
      return 0;
    } catch (caught) {
      error(caught instanceof Error ? caught.message : String(caught));
      return 1;
    }
  }
  if (action === 'confirm' || action === 'reject') {
    if (!argument) {
      error(USAGE);
      return 2;
    }
    try {
      const change = action === 'confirm' ? confirmCorrection : rejectCorrection;
      await change({ directory: cwd, id: argument });
      log(`${action === 'confirm' ? 'confirmed' : 'rejected'} ${argument}`);
      return 0;
    } catch (caught) {
      error(caught instanceof Error ? caught.message : String(caught));
      return 1;
    }
  }
  error(USAGE);
  return 2;
}

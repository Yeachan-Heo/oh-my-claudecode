import { runTuner, type RunTarget } from '../../features/tuner/run.js';
import { revertSkill } from '../../features/tuner/skills.js';
import { formatTunerStatus, setTunerMode } from '../../features/tuner/state.js';

// The offline tuners: `omc tune status|on|off`. The tuners are off by default.

export interface TuneCommandOptions {
  cwd?: string;
  now?: number;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

const USAGE = 'usage: omc tune status | on | off | run [all|skills] | revert <skill>';

/**
 * Runs one `omc tune` command and returns its exit code.
 */
export async function runTuneCommand(words: string[], options: TuneCommandOptions = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? Date.now();
  const log = options.log ?? ((line: string) => console.log(line));
  const error = options.error ?? ((line: string) => console.error(line));
  const [action] = words;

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
    const target = words[1] ?? 'all';
    if (target !== 'all' && target !== 'skills') {
      error(USAGE);
      return 2;
    }
    const result = await runTuner({ directory: cwd, target: target as RunTarget, now });
    if (result.status === 'off') {
      error('tuner is off: run `omc tune on` first');
      return 1;
    }
    for (const line of result.lines) log(line);
    log(`model calls: ${result.calls}`);
    return 0;
  }
  if (action === 'revert') {
    const name = words[1];
    if (!name) {
      error(USAGE);
      return 2;
    }
    try {
      log(`restored ${await revertSkill({ directory: cwd, name })}`);
      return 0;
    } catch (caught) {
      error(caught instanceof Error ? caught.message : String(caught));
      return 1;
    }
  }
  error(USAGE);
  return 2;
}

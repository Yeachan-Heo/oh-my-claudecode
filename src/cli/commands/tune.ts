import { formatTunerStatus, setTunerMode } from '../../features/tuner/state.js';

// The offline tuners: `omc tune status|on|off`. The tuners are off by default.

export interface TuneCommandOptions {
  cwd?: string;
  now?: number;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

const USAGE = 'usage: omc tune status | on | off';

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
  error(USAGE);
  return 2;
}

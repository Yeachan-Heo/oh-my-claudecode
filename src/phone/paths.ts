/**
 * Where the phone keeps its files. They sit under the global OMC state directory, except the bridge inbox, which moves
 * to the runtime directory when XDG_RUNTIME_DIR names an absolute path. Nothing here creates a directory; the writers do.
 */
import { isAbsolute, join } from 'node:path';
import { getGlobalOmcStatePath } from '../utils/paths.js';

export interface PhonePaths {
  /** Phone state directory, mode 0700. */
  root: string;
  /** One installed version: a copy of scripts/phone and its venv. Set only when a version is passed. */
  versionDir?: string;
  /** Stable executable that runs bridge.py of the installed version. */
  bridgeLauncher: string;
  /** Session directory with CLAUDE.md. No version in its name, so the trust Claude Code gave it survives an update. */
  sessionDir: string;
  /** Settings without secrets, mode 0600. */
  runtimeFile: string;
  /** Provider keys, mode 0600. */
  secretsFile: string;
  /** Measurements and text of turns, mode 0600. */
  turnsFile: string;
  /** Locks, pid and hourly counter live here. */
  runDir: string;
  /** Pid of the voice process. */
  pidFile: string;
  /** Lock held while a call is placed. */
  callLockFile: string;
  /** Calls placed by a session agent and accepted missed calls, counted per hour. Survives a restart. */
  hourlyCountFile: string;
  /** Bridge inbox, mode 0700: $XDG_RUNTIME_DIR/omc-phone/bridge, or run/bridge when that variable is unset or relative. */
  bridgeDir: string;
}

const VERSION_NAME = /^[A-Za-z0-9._-]+$/;

export function phonePaths(version?: string): PhonePaths {
  if (version !== undefined && !VERSION_NAME.test(version)) {
    throw new RangeError('phone version must be a plain name');
  }
  const root = getGlobalOmcStatePath('phone');
  const runDir = join(root, 'run');
  const runtime = process.env.XDG_RUNTIME_DIR?.trim();
  const paths: PhonePaths = {
    root,
    bridgeLauncher: join(root, 'bin', 'omc-phone-bridge'),
    sessionDir: join(root, 'session'),
    runtimeFile: join(root, 'runtime.json'),
    secretsFile: join(root, 'secrets.env'),
    turnsFile: join(root, 'calls', 'turns.jsonl'),
    runDir,
    pidFile: join(runDir, 'voice.pid'),
    callLockFile: join(runDir, 'call.lock'),
    hourlyCountFile: join(runDir, 'hourly-calls.json'),
    bridgeDir: runtime && isAbsolute(runtime) ? join(runtime, 'omc-phone', 'bridge') : join(runDir, 'bridge'),
  };
  if (version !== undefined) paths.versionDir = join(root, 'versions', version);
  return paths;
}

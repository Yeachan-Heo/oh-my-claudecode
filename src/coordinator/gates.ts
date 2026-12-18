import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Hooks written into the --settings file of a coordinated session. Each hook runs the node binary on
 * scripts/coordinator-gate.mjs with a mode argument. The file is found from this module's location, so it works from
 * src/, from dist/ and from the bundle in bridge/.
 */

export type GateMode = 'register' | 'stop-failure';

/** Absolute path of scripts/coordinator-gate.mjs in the package this module belongs to. */
export function resolveGateScript(fromDir: string = dirname(fileURLToPath(import.meta.url))): string {
  let dir = resolve(fromDir);
  for (let depth = 0; depth < 5; depth++) {
    const candidate = join(dir, 'scripts', 'coordinator-gate.mjs');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('scripts/coordinator-gate.mjs was not found next to the session coordinator');
}

export interface GateHook {
  type: 'command';
  command: string;
  args: string[];
  timeout: number;
}

/** The settings hook of one gate: the node binary, the gate script and the mode. */
export function gateHook(mode: GateMode, timeoutSeconds: number, gateScript: string = resolveGateScript()): GateHook {
  return { type: 'command', command: process.execPath, args: [gateScript, mode], timeout: timeoutSeconds };
}

/** The settings `hooks` block of a coordinated session: SessionStart registers it, StopFailure records a failed turn. */
export function coordinatedSessionHooks(gateScript: string = resolveGateScript()): Record<string, Array<{ hooks: GateHook[] }>> {
  return {
    SessionStart: [{ hooks: [gateHook('register', 30, gateScript)] }],
    StopFailure: [{ hooks: [gateHook('stop-failure', 30, gateScript)] }],
  };
}

/**
 * The `telemetry`, `hud` and `wait` adapters of the feature panel. They act on files and on the OMC state directory, not on
 * the session. `telemetry` writes its key through config-store. `hud` runs scripts/hud-setup.mjs to turn the HUD on, and turns
 * it off by removing only its own statusLine under the settings.json lock. `wait` runs `omc wait daemon` in a child process.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripLeadingUtf8Bom } from '../../../../scripts/lib/utf8-bom.mjs';
import { isOmcStatusLine } from '../../../../scripts/lib/hud-statusline.mjs';
import { getRuntimePackageRoot } from '../../../utils/package-dir.js';
import { withFileLockSync, lockPathFor } from '../../../lib/file-lock.js';
import { userFileWriteTarget } from '../../../lib/atomic-write.js';
import { getClaudeConfigDir } from '../../../utils/config-dir.js';
import { isDaemonRunning } from '../../rate-limit-wait/index.js';
import { readConfigKey, setConfigKey, type ConfigValue } from '../config-store.js';
import type { FeatureAdapter } from '../types.js';
import { defaultSite, failureText, runProgram, type SiteOf } from './command.js';

type Reading = ReturnType<FeatureAdapter['read']>;
type Result = { ok: boolean; message: string };

/** Resolved on use, because importing the installer module reads its package.json. */
export function hudSetupPath(): string {
  return join(getRuntimePackageRoot(), 'scripts', 'hud-setup.mjs');
}

export function settingsMergePath(): string {
  return join(getRuntimePackageRoot(), 'scripts', 'settings-merge.mjs');
}

const LOCK_TIMEOUT_MS = 5000;

// ---- telemetry: the key telemetry.enabled in the OMC config file of the Claude config directory (src/features/auto-update.ts).

const TELEMETRY_FILE = 'omc-config';
const TELEMETRY_KEY = 'telemetry.enabled';

function telemetryFileReading(): Reading {
  const current = readConfigKey(TELEMETRY_FILE, TELEMETRY_KEY);
  if (!current.ok) return { state: 'custom', note: 'The config file cannot be read.' };
  if (!current.present) return { state: 'off' };
  if (current.value === true) return { state: 'on' };
  if (current.value === false) return { state: 'off' };
  return { state: 'custom', note: 'telemetry.enabled holds a value other than true or false.' };
}

export const telemetryAdapter: FeatureAdapter = {
  read() {
    if (process.env.OMC_DISABLE_TELEMETRY === '1') {
      return { state: 'off', note: 'OMC_DISABLE_TELEMETRY=1 keeps it off in this environment.' };
    }
    return telemetryFileReading();
  },

  async apply(to, opts) {
    const current = readConfigKey(TELEMETRY_FILE, TELEMETRY_KEY);
    if (!current.ok) return { ok: false, message: 'The config file cannot be read; nothing was written.' };
    const expected: ConfigValue = current.present ? { present: true, value: current.value } : { present: false };
    const written = setConfigKey(TELEMETRY_FILE, TELEMETRY_KEY, to === 'on', expected);
    if (written.status === 'failed') return { ok: false, message: 'The config file could not be written; nothing was written.' };
    if (written.status === 'refused') return { ok: false, message: 'The config file changed while it was read; nothing was written.' };
    const note = to === 'on' && opts.env.OMC_DISABLE_TELEMETRY === '1' ? ' OMC_DISABLE_TELEMETRY=1 keeps it off in this environment.' : '';
    return { ok: true, message: `Update telemetry is ${to}.${note}` };
  },
};

// ---- hud: the statusLine of settings.json in the Claude config directory.

type Settings = { kind: 'missing' } | { kind: 'unreadable' } | { kind: 'read'; data: Record<string, unknown> };

function readSettings(path: string): Settings {
  if (!existsSync(path)) return { kind: 'missing' };
  try {
    const data: unknown = JSON.parse(stripLeadingUtf8Bom(readFileSync(path, 'utf8')));
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return { kind: 'unreadable' };
    return { kind: 'read', data: data as Record<string, unknown> };
  } catch {
    return { kind: 'unreadable' };
  }
}

const settingsPath = (): string => join(getClaudeConfigDir(), 'settings.json');

/** A statusLine that another tool wrote: it is set, and OMC did not write it. */
function foreignStatusLine(settings: Settings): boolean {
  return settings.kind === 'read' && Boolean(settings.data.statusLine) && !isOmcStatusLine(settings.data.statusLine);
}

function readHud(): Reading {
  const settings = readSettings(settingsPath());
  if (settings.kind === 'unreadable') return { state: 'custom', note: 'settings.json cannot be read.' };
  if (settings.kind === 'missing' || !settings.data.statusLine) return { state: 'off' };
  return isOmcStatusLine(settings.data.statusLine)
    ? { state: 'on' }
    : { state: 'custom', note: 'Another tool sets the statusLine; the panel leaves it as it is.' };
}

async function enableHud(env: NodeJS.ProcessEnv): Promise<Result> {
  if (foreignStatusLine(readSettings(settingsPath()))) {
    return { ok: false, message: 'Another tool sets the statusLine. It was left unchanged; edit settings.json to use the HUD.' };
  }
  const outcome = await runProgram([process.execPath, hudSetupPath()], { env });
  if (outcome.status !== 'ok') return { ok: false, message: failureText(outcome, 'node scripts/hud-setup.mjs') };
  return readHud().state === 'on'
    ? { ok: true, message: 'HUD installed. Restart Claude Code to load it.' }
    : { ok: false, message: 'The HUD statusLine was not set.' };
}

/** Removes the statusLine key with scripts/settings-merge.mjs (a null in the patch deletes the key), under the settings.json lock. */
function removeOwnStatusLine(): Result {
  if (!existsSync(settingsPath())) return { ok: true, message: 'No HUD statusLine is set.' };
  try {
    const target = userFileWriteTarget(settingsPath());
    return withFileLockSync(
      lockPathFor(target),
      (): Result => {
        const settings = readSettings(target);
        if (settings.kind === 'unreadable') return { ok: false, message: 'settings.json cannot be read; nothing was changed.' };
        if (settings.kind === 'missing' || !settings.data.statusLine) return { ok: true, message: 'No HUD statusLine is set.' };
        if (!isOmcStatusLine(settings.data.statusLine)) {
          return { ok: true, message: 'Another tool sets the statusLine; it was left unchanged.' };
        }
        const dir = mkdtempSync(join(tmpdir(), 'omc-hud-off-'));
        try {
          const patch = join(dir, 'patch.json');
          writeFileSync(patch, '{"statusLine":null}\n', { mode: 0o600 });
          execFileSync(process.execPath, [settingsMergePath(), '--settings', target, '--output', target, '--patch', patch], {
            stdio: 'ignore',
            windowsHide: true,
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        return { ok: true, message: 'HUD statusLine removed. Restart Claude Code to unload it.' };
      },
      { timeoutMs: LOCK_TIMEOUT_MS },
    );
  } catch {
    return { ok: false, message: 'settings.json could not be locked or changed; nothing was changed.' };
  }
}

export const hudAdapter: FeatureAdapter = {
  read: readHud,

  async apply(to, opts) {
    return to === 'on' ? enableHud(opts.env) : removeOwnStatusLine();
  },
};

// ---- wait: the auto-resume daemon of rate-limit-wait. Its state is read from the pid file; the command starts or stops it.

export function waitAdapter(siteOf: SiteOf = defaultSite): FeatureAdapter {
  return {
    read() {
      try {
        return isDaemonRunning() ? { state: 'on' } : { state: 'off' };
      } catch {
        return { state: 'custom', note: 'The daemon state cannot be read.' };
      }
    },
    async apply(to, opts) {
      let running: boolean;
      try {
        running = isDaemonRunning();
      } catch {
        return { ok: false, message: 'The daemon state cannot be read; nothing was changed.' };
      }
      if (to === 'on' && running) return { ok: true, message: 'The auto-resume daemon is already running.' };
      if (to === 'off' && !running) return { ok: true, message: 'The auto-resume daemon is not running.' };
      const site = siteOf();
      const action = to === 'on' ? 'start' : 'stop';
      const command = `omc wait daemon ${action}`;
      const outcome = await runProgram([...site.omc, 'wait', 'daemon', action], { env: opts.env, cwd: site.cwd });
      if (outcome.status !== 'ok') return { ok: false, message: failureText(outcome, command) };
      return { ok: true, message: to === 'on' ? 'Auto-resume daemon started.' : 'Auto-resume daemon stopped.' };
    },
  };
}

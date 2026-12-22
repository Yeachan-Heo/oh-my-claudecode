/**
 * Writes one accepted switch into the user's settings.json `env`. Claude Code passes that env to
 * the hook processes too, so the switch reaches them. The settings from before the first switch
 * was written are kept as settings.json.bak; the merge runs in scripts/settings-merge.mjs, which
 * writes the result atomically and reads its input before it replaces it.
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { getRuntimePackageRoot } from '../../installer/index.js';
import { parseJevCore } from '../../hooks/jev/config.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import type { WhatsNewEntry } from './types.js';

/** The switch is already set to another value in settings.json; nothing was written. */
export class SwitchConflictError extends Error {}

const SettingsObjectSchema = z
  .object({ env: z.record(z.string(), z.unknown()).optional() })
  .passthrough();

/** Follow a settings.json symlink to its target so writes keep the link intact; a missing file stays at its path. */
function settingsWriteTarget(settingsPath: string): string {
  try {
    if (!lstatSync(settingsPath).isSymbolicLink()) return settingsPath;
  } catch {
    return settingsPath;
  }
  try {
    return realpathSync(settingsPath);
  } catch {
    return resolve(dirname(settingsPath), readlinkSync(settingsPath));
  }
}

function currentEnvValue(settingsPath: string, name: string): unknown {
  const settings: unknown = JSON.parse(readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, ''));
  const parsed = SettingsObjectSchema.safeParse(settings);
  if (!parsed.success) throw new Error(`settings.json has an unexpected shape: ${settingsPath}`);
  return parsed.data.env?.[name];
}

/** Whether the current value already achieves the manifest switch, including semantic Jev point lists. */
function switchAlreadySatisfied(entry: WhatsNewEntry, current: unknown, strict: string | undefined): boolean {
  if (typeof current !== 'string') return false;
  if (current === entry.value) return true;
  if (entry.env === 'OMC_JEV' && entry.value === 'compaction') {
    const config = parseJevCore({ OMC_JEV: current, OMC_JEV_SESSION_STRICT: strict });
    return !config.masterOff && !config.offPoints.has('compaction') && config.points.has('compaction');
  }
  return false;
}

export function writeSwitchToUserSettings(entry: WhatsNewEntry, options: { force?: boolean } = {}): void {
  const settingsPath = join(getClaudeConfigDir(), 'settings.json');
  const backupPath = `${settingsPath}.bak`;
  const targetPath = settingsWriteTarget(settingsPath);
  const current = existsSync(targetPath) ? currentEnvValue(targetPath, entry.env) : undefined;
  // The reading of OMC_JEV follows OMC_JEV_SESSION_STRICT as the hooks see it: settings.json first, then the process environment.
  const strictInSettings = existsSync(targetPath) ? currentEnvValue(targetPath, 'OMC_JEV_SESSION_STRICT') : undefined;
  const strict = typeof strictInSettings === 'string' ? strictInSettings : process.env.OMC_JEV_SESSION_STRICT;
  if (switchAlreadySatisfied(entry, current, strict)) return;
  if (current !== undefined && options.force !== true) {
    // --force replaces the whole value. A comma-separated value holds other points, which the user must keep by hand.
    const listNote =
      typeof current === 'string' && current.includes(',')
        ? ` It lists other points; to keep them, edit ${entry.env} in settings.json to add ${entry.value} instead of using --force.`
        : '';
    throw new SwitchConflictError(
      `${entry.env} is already ${JSON.stringify(current)} in settings.json; it was not changed. ` +
        `To set it to ${JSON.stringify(entry.value)}, run: omc whats-new record ${entry.id} on --force.${listNote}`,
    );
  }

  if (!existsSync(targetPath)) atomicWriteFileSync(targetPath, '{}\n');
  // The first copy is kept, so a later switch does not replace the user's own settings in the backup.
  if (!existsSync(backupPath)) copyFileSync(targetPath, backupPath);

  const dir = mkdtempSync(join(tmpdir(), 'omc-whats-new-'));
  try {
    const patchPath = join(dir, 'patch.json');
    writeFileSync(patchPath, JSON.stringify({ env: { [entry.env]: entry.value } }), { mode: 0o600 });
    execFileSync(
      process.execPath,
      [
        join(getRuntimePackageRoot(), 'scripts', 'settings-merge.mjs'),
        '--settings', targetPath,
        '--output', targetPath,
        '--patch', patchPath,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
  } catch (error) {
    const stderr = (error as { stderr?: Buffer | string }).stderr;
    const detail = stderr ? String(stderr).trim() : (error instanceof Error ? error.message : String(error));
    throw new Error(`settings.json was not changed: ${detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

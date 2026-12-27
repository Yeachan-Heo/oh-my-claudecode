/**
 * Reads and writes one `env` value of the user's settings.json. Claude Code passes that env to the hook processes
 * too, so a switch reaches them. The settings from before the first write are kept as settings.json.bak; the merge
 * runs in scripts/settings-merge.mjs, which writes the result atomically and reads its input before it replaces it.
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { getRuntimePackageRoot } from '../../installer/index.js';
import { atomicWriteFileSync, userFileWriteTarget } from '../../lib/atomic-write.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import type { WhatsNewEntry } from './types.js';

/** The switch is already set to another value in settings.json; nothing was written. */
export class SwitchConflictError extends Error {}

const SettingsObjectSchema = z
  .object({ env: z.record(z.string(), z.unknown()).optional() })
  .passthrough();

function currentEnvValue(settingsPath: string, name: string): unknown {
  const settings: unknown = JSON.parse(readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, ''));
  const parsed = SettingsObjectSchema.safeParse(settings);
  if (!parsed.success) throw new Error(`settings.json has an unexpected shape: ${settingsPath}`);
  return parsed.data.env?.[name];
}

/** Whether settings.json already holds the manifest value of the switch. */
function switchAlreadySatisfied(entry: WhatsNewEntry, current: unknown): boolean {
  return current === entry.value;
}

/** The value of `env[name]` in the user's settings.json; undefined when the file or the name is missing. */
export function readUserSettingsEnv(name: string): unknown {
  const targetPath = userFileWriteTarget(join(getClaudeConfigDir(), 'settings.json'));
  return existsSync(targetPath) ? currentEnvValue(targetPath, name) : undefined;
}

/** Sets `env[name] = value` in the user's settings.json. Throws, and leaves the file as it was, when the merge fails. */
export function writeUserSettingsEnv(name: string, value: string): void {
  const settingsPath = join(getClaudeConfigDir(), 'settings.json');
  const backupPath = `${settingsPath}.bak`;
  const targetPath = userFileWriteTarget(settingsPath);
  if (!existsSync(targetPath)) atomicWriteFileSync(targetPath, '{}\n');
  // The first copy is kept, so a later switch does not replace the user's own settings in the backup.
  if (!existsSync(backupPath)) copyFileSync(targetPath, backupPath);

  const dir = mkdtempSync(join(tmpdir(), 'omc-settings-env-'));
  try {
    const patchPath = join(dir, 'patch.json');
    writeFileSync(patchPath, JSON.stringify({ env: { [name]: value } }), { mode: 0o600 });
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

export function writeSwitchToUserSettings(entry: WhatsNewEntry, options: { force?: boolean } = {}): void {
  const current = readUserSettingsEnv(entry.env);
  if (switchAlreadySatisfied(entry, current)) return;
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
  writeUserSettingsEnv(entry.env, entry.value);
}

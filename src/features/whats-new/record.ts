/**
 * Writes one accepted switch into the user's settings.json `env`. Claude Code passes that env to
 * the hook processes too, so the switch reaches them. The settings from before the first switch
 * was written are kept as settings.json.bak; the merge runs in scripts/settings-merge.mjs, which
 * writes the result atomically and reads its input before it replaces it.
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimePackageRoot } from '../../installer/index.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import type { WhatsNewEntry } from './manifest.js';

/** The switch is already set to another value in settings.json; nothing was written. */
export class SwitchConflictError extends Error {}

function currentEnvValue(settingsPath: string, name: string): unknown {
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '')) as { env?: Record<string, unknown> } | null;
  return settings?.env?.[name];
}

export function writeSwitchToUserSettings(entry: WhatsNewEntry, options: { force?: boolean } = {}): void {
  const settingsPath = join(getClaudeConfigDir(), 'settings.json');
  const backupPath = `${settingsPath}.bak`;
  const current = existsSync(settingsPath) ? currentEnvValue(settingsPath, entry.env) : undefined;
  if (current !== undefined && current !== entry.value && options.force !== true) {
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

  if (!existsSync(settingsPath)) atomicWriteFileSync(settingsPath, '{}\n');
  // The first copy is kept, so a later switch does not replace the user's own settings in the backup.
  if (!existsSync(backupPath)) copyFileSync(settingsPath, backupPath);

  const dir = mkdtempSync(join(tmpdir(), 'omc-whats-new-'));
  try {
    const patchPath = join(dir, 'patch.json');
    writeFileSync(patchPath, JSON.stringify({ env: { [entry.env]: entry.value } }), { mode: 0o600 });
    execFileSync(
      process.execPath,
      [
        join(getRuntimePackageRoot(), 'scripts', 'settings-merge.mjs'),
        '--settings', settingsPath,
        '--output', settingsPath,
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

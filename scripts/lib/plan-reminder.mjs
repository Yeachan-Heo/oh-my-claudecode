import { readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { getClaudeConfigDir } from './config-dir.mjs';

// The plansDirectory setting, read from the settings files in lookup order; the first file that sets a non-blank string wins.
function configuredPlansDirectory(directory) {
  const files = [
    join(directory, '.claude', 'settings.local.json'),
    join(directory, '.claude', 'settings.json'),
    join(getClaudeConfigDir(), 'settings.json'),
  ];
  for (const file of files) {
    let value;
    try {
      value = JSON.parse(readFileSync(file, 'utf-8'))?.plansDirectory;
    } catch {
      continue;
    }
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

// The project-local plans directory, relative to the project directory (the same relative form pre-tool-enforcer uses).
const PROJECT_PLANS_DIR = join('.omc', 'plans');

/**
 * The directories that hold plan files for a project: `<directory>/.omc/plans`, the plansDirectory setting when it is set
 * (relative values are resolved against the project directory), and the shared Claude plans directory.
 *
 * @param {string} directory - Project directory
 * @returns {Array<{path: string, shared: boolean}>}
 */
export function planDirectories(directory) {
  const dirs = [{ path: join(directory, PROJECT_PLANS_DIR), shared: false }];
  const configured = configuredPlansDirectory(directory);
  if (configured !== null) {
    dirs.push({ path: isAbsolute(configured) ? configured : resolve(directory, configured), shared: false });
  }
  dirs.push({ path: join(getClaudeConfigDir(), 'plans'), shared: true });
  return dirs;
}

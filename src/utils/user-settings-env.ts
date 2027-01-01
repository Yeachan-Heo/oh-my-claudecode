/**
 * The TypeScript reader of the `env` block of the user's settings.json. The `omc` commands read it through here.
 */

import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { getClaudeConfigDir } from './config-dir.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The env object of `settings.json` in `configDir`. A missing file or a file without an env object gives {} and no problem.
 * A file that cannot be read, or that is not a regular file (a FIFO would block the read), or that is not valid JSON gives {}
 * with one fixed problem line, so that the caller can report it and go on.
 */
export function userSettingsEnv(configDir: string = getClaudeConfigDir()): { env: Record<string, unknown>; problem?: string } {
  const path = join(configDir, 'settings.json');
  let text: string;
  try {
    if (!statSync(path).isFile()) return { env: {}, problem: `settings.json could not be read: ${path}` };
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { env: {} };
    return { env: {}, problem: `settings.json could not be read: ${path}` };
  }
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { env: {}, problem: `settings.json is not valid JSON: ${path}` };
  }
  const env = isRecord(data) ? data.env : undefined;
  return { env: isRecord(env) ? env : {} };
}

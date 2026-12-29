/**
 * `omc config --add-schema`: adds the `$schema` key that points editors at the OMC config schema.
 *
 * OMC does not read `$schema`; the key only tells the editor which schema to use. The edit goes through
 * jsonc-parser so comments and other keys survive, and the file is replaced atomically. A symlinked config
 * file is written through, so the link stays.
 */

import { existsSync, readFileSync, realpathSync } from 'fs';
import { dirname, join } from 'path';
import { applyEdits, modify } from 'jsonc-parser';
import { atomicWriteFileSync, ensureDirSync } from '../lib/atomic-write.js';
import { getConfigPaths } from '../config/loader.js';
import { parseJsonc } from '../utils/jsonc.js';
import { stripLeadingUtf8Bom } from '../../scripts/lib/utf8-bom.mjs';
import { projectConfigPath } from '../../scripts/lib/finalize-config.mjs';

export const CONFIG_SCHEMA_URL = 'https://raw.githubusercontent.com/Yeachan-Heo/oh-my-claudecode/main/docs/schemas/omc.schema.json';

/**
 * The project file is `<cwd>/.claude/omc.jsonc` when it exists. Otherwise it is the project config of the repository
 * root: a new file in a subdirectory would hide the config of the root.
 */
function configFileFor(options: { project: boolean; cwd: string }): string {
  if (!options.project) return getConfigPaths().user;
  const here = join(options.cwd, '.claude', 'omc.jsonc');
  return existsSync(here) ? here : projectConfigPath(options.cwd);
}

/**
 * Adds `$schema` to the user config, or to the project config with `project`. A missing file is created with only
 * `$schema`. An existing `$schema` is left alone. A file that is not a JSONC object is not written.
 * Returns the file written (the symlink target when the config is a link) and whether it changed.
 */
export function addConfigSchema(options: { project: boolean; cwd: string }): { file: string; changed: boolean } {
  const configPath = configFileFor(options);
  const file = existsSync(configPath) ? realpathSync(configPath) : configPath;
  const raw = existsSync(file) ? readFileSync(file, 'utf-8') : '';
  // The BOM is removed for the edit (jsonc-parser offsets start at the first character) and put back on write.
  const hasBom = raw.startsWith('\uFEFF');
  const text = stripLeadingUtf8Bom(raw);
  const source = text.trim() ? text : '{}\n';

  let parsed: unknown = null;
  try {
    parsed = parseJsonc(source);
  } catch {
    // Reported below with the same message as a non-object top level.
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Cannot add $schema: ${file} is not valid JSONC`);
  }
  if ((parsed as Record<string, unknown>).$schema !== undefined) return { file, changed: false };

  const edits = modify(source, ['$schema'], CONFIG_SCHEMA_URL, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
    getInsertionIndex: () => 0,
  });
  const updated = applyEdits(source, edits);
  ensureDirSync(dirname(file));
  atomicWriteFileSync(file, hasBom ? `\uFEFF${updated}` : updated);
  return { file, changed: true };
}

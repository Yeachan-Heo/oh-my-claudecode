/* global process */
// Whether a Read deny or ask rule of the Claude Code settings can cover a file. The document reader opens files by their
// own path, outside the Read tool, so it asks the question the Read tool asks. The rules are read with the readers of
// the provider worker (settings.cjs), and the cover test is readRuleCovers (instructions.cjs), which answers yes whenever
// it cannot tell: a file is refused rather than read past a rule.

import { realpathSync } from 'node:fs';
import { join } from 'node:path';
// Static imports, so the bundler (scripts/build-mcp-server.mjs) includes both files in bridge/mcp-server.cjs.
import settings from '../provider/lib/settings.cjs';
import instructions from '../provider/lib/instructions.cjs';

/**
 * The reason a Read rule refuses the file, or null when no rule can cover it. A path that does not resolve names no file
 * to read, so it gets no reason here: the read itself reports it.
 * @param {string} absolutePath - File to read, absolute.
 * @param {string} cwd - Working directory of the session: the project settings of it and of its parents are read.
 * @param {string} configDir - Claude Code configuration directory (the user settings file).
 * @param {NodeJS.ProcessEnv} [env=process.env] - Environment, for the project and managed settings.
 * @returns {string | null}
 */
export function readRuleRefusal(absolutePath, cwd, configDir, env = process.env) {
  let real;
  try {
    real = realpathSync(absolutePath);
  } catch {
    return null;
  }
  try {
    const { readRuleCovers } = instructions;
    // The Read rules of an organization policy source are not read here, so the presence of one refuses the file.
    if (settings.orgPolicyPresent(configDir, env)) {
      return 'an organization policy of this host may set Read rules, and they are not read here';
    }
    const rules = [
      ...settings.projectRestrictions(settings.readGateSettingSources([cwd, env.CLAUDE_PROJECT_DIR?.trim()].filter(Boolean)), cwd).read,
      ...settings.settingsReadRules(join(configDir, 'settings.json'), 'user'),
      ...settings.managedSettingsFiles(env).flatMap((file) => settings.settingsReadRules(file, 'managed')),
    ];
    const covering = readRuleCovers(rules, [absolutePath, real]);
    if (covering === null) return null;
    return `the Read rule ${covering.text === null ? '(unreadable)' : covering.text} from ${covering.source} may cover it`;
  } catch (error) {
    return `the Read rules cannot be checked (${error instanceof Error ? error.message : String(error)})`;
  }
}

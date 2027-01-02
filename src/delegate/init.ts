/**
 * `omc delegate init`: writes `.omc/delegate.jsonc` and returns the permission rules to paste into the settings. The file is
 * created exclusively, so an existing delegate file is never overwritten. OMC does not edit the user's settings.
 */

import { mkdirSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { compile, type PermissionRules } from './compile.js';
import { DELEGATE_CONFIG_RELATIVE_PATH, findDelegateConfigPath, parseDelegateConfig } from './schema.js';

// Claude Code skips an allow rule whose pattern is not anchored to a literal server prefix.
const MCP_PREFIX = /^mcp__[^*]+__/;

export interface DelegateInitOptions {
  cwd: string;
  level: number;
  read?: string[];
  draft?: string[];
  send?: string[];
  admin?: string[];
  hardBlock?: string[];
}

export interface DelegateInitResult {
  path: string;
  permissions: PermissionRules;
}

export function initDelegateFile(options: DelegateInitOptions): DelegateInitResult {
  const document = {
    level: options.level,
    tools: {
      read: options.read ?? [],
      draft: options.draft ?? [],
      send: options.send ?? [],
      admin: options.admin ?? [],
    },
    hardBlocks: options.hardBlock ?? [],
    audit: true,
  };
  const parsed = parseDelegateConfig(JSON.stringify(document));
  if (parsed.config === null) throw new Error(parsed.findings.join('; '));
  // A tool name has no white space, so such a pattern would be written and never match. Only a hard block that is
  // one permission rule of a built-in tool, as `Bash(git push *)`, may hold some in its parentheses: the rule goes to `permissions.deny`.
  const rule = /^[A-Z][A-Za-z]*\((?!.*\)\s+\w+\().*\)$/;
  const names = [...Object.values(document.tools).flat(), ...document.hardBlocks.filter((pattern) => !rule.test(pattern))];
  const blank = names.find((pattern) => /\s/.test(pattern));
  if (blank !== undefined) {
    throw new Error(`pattern "${blank}" contains white space and matches no tool: give a tool name pattern such as mcp__<server>__export* or Bash`);
  }
  for (const [klass, patterns] of Object.entries(document.tools)) {
    const unanchored = patterns.find((pattern) => !MCP_PREFIX.test(pattern));
    if (unanchored !== undefined) {
      throw new Error(`tools.${klass} pattern "${unanchored}" must start with the literal prefix mcp__<server>__`);
    }
  }
  const governing = findDelegateConfigPath(options.cwd);
  if (governing !== null) throw new Error(`${governing} already governs this directory; change it outside the session`);

  const path = join(options.cwd, DELEGATE_CONFIG_RELATIVE_PATH);
  mkdirSync(dirname(path), { recursive: true });
  // The flag `wx` fails with EEXIST when the file is there: an existing delegate file is never replaced.
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx' });
  return { path, permissions: compile(parsed.config) };
}

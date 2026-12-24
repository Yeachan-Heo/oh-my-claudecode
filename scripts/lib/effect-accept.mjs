// Rules of the effect acceptance guard: which tool calls perform a protected external effect, and which effect kind each
// one is. The file is .omc/effect-accept.json, a JSON array of rules { tool, match, effect_kind, require?,
// owner_authorization_ref? }. Dependency-free, so the PreToolUse hook and the TypeScript effect_commit tool read the same
// rules.

import { basename } from 'node:path';
import { readRegularFile } from './regular-file.mjs';

export const EFFECT_ACCEPT_RULES_FILE = 'effect-accept.json';
export const EFFECT_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

const RULE_FIELDS = new Set(['tool', 'match', 'effect_kind', 'require', 'owner_authorization_ref']);
const REQUIRE_VALUES = new Set(['strict', 'explicit_no_blind_retry']);
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);

function ruleProblem(rule) {
  if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) return 'not an object';
  for (const field of Object.keys(rule)) {
    if (!RULE_FIELDS.has(field)) return `unknown field ${field}`;
  }
  if (typeof rule.tool !== 'string' || rule.tool === '') return 'tool must be a non-empty string';
  if (typeof rule.match !== 'string' || rule.match === '') return 'match must be a non-empty string';
  if (typeof rule.effect_kind !== 'string' || !EFFECT_KIND_PATTERN.test(rule.effect_kind)) return 'effect_kind is not valid';
  if (rule.require !== undefined && !REQUIRE_VALUES.has(rule.require)) {
    return 'require must be strict or explicit_no_blind_retry';
  }
  const needsAuthorization = rule.require === 'explicit_no_blind_retry';
  if (needsAuthorization && (typeof rule.owner_authorization_ref !== 'string' || rule.owner_authorization_ref === '')) {
    return 'explicit_no_blind_retry needs owner_authorization_ref';
  }
  if (!needsAuthorization && rule.owner_authorization_ref !== undefined) {
    return 'owner_authorization_ref needs explicit_no_blind_retry';
  }
  return undefined;
}

/**
 * Parse the text of the rules file. Any problem makes the whole file invalid: a rule that cannot be read must not be
 * silently dropped, because the calls it covers would then pass unchecked.
 * @param {string} text
 * @returns {{ rules: object[], error?: string }}
 */
export function parseEffectAcceptRules(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { rules: [], error: 'not JSON' };
  }
  if (!Array.isArray(parsed)) return { rules: [], error: 'not an array' };
  for (let index = 0; index < parsed.length; index += 1) {
    const problem = ruleProblem(parsed[index]);
    if (problem) return { rules: [], error: `rule ${index}: ${problem}` };
  }
  return { rules: parsed };
}

/**
 * Read the rules file. Only a file that is absent (ENOENT) means no protected call: an unreadable or invalid file is
 * reported in `error`, because a policy that cannot be read must not be mistaken for a policy that does not exist.
 * @param {string} filePath
 * @returns {{ rules: object[], error?: string }}
 */
export function loadEffectAcceptRules(filePath) {
  let text;
  try {
    text = readRegularFile(filePath);
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return { rules: [] };
    return { rules: [], error: 'unreadable' };
  }
  return parseEffectAcceptRules(text);
}

/** Every string inside a tool input, joined: a match is searched in these values, not in their JSON escaping. */
function inputText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(inputText).join('\n');
  if (value !== null && typeof value === 'object') return Object.values(value).map(inputText).join('\n');
  return '';
}

/**
 * The first rule that covers a call: the same tool, and the rule's match occurs in the call's string values. A match of
 * `*` covers every input of the tool. A Monitor call whose input has a string `command` runs it as a Bash call does, so a
 * Bash rule covers it too; a Monitor call without a command string is not covered by a Bash rule.
 * @param {object[]} rules
 * @param {string} toolName
 * @param {unknown} toolInput
 * @returns {object | undefined}
 */
export function findProtectedRule(rules, toolName, toolInput) {
  const text = inputText(toolInput);
  const monitorRunsCommand = toolName === 'Monitor' && typeof toolInput?.command === 'string';
  const sameTool = (rule) => rule.tool === toolName || (monitorRunsCommand && rule.tool === 'Bash');
  return rules.find((rule) => sameTool(rule) && (rule.match === '*' || text.includes(rule.match)));
}

/**
 * Whether a call writes the rules file, or moves/removes its `.omc` directory while `removal` is true: a file tool that names
 * either, a shell command that mentions the rules file by name, or a destructive shell command that mentions `.omc` as a whole
 * path token. A name is refused whatever `removal` is; the guard passes whether effect state exists as `removal`, so a removal
 * of `.omc` is refused only then. The name is compared without case, so a write with different casing is still caught on
 * case-insensitive volumes.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @param {boolean} [removal=true]
 * @returns {boolean}
 */
export function isEffectRulesWrite(toolName, toolInput, removal = true) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  if (WRITE_TOOLS.has(toolName)) {
    return [input.file_path, input.notebook_path, input.path].some(
      (target) =>
        typeof target === 'string' &&
        (basename(target).toLowerCase() === EFFECT_ACCEPT_RULES_FILE || basename(target).toLowerCase() === '.omc'),
    );
  }
  if (SHELL_TOOLS.has(toolName)) {
    if (typeof input.command !== 'string') return false;
    if (input.command.toLowerCase().includes(EFFECT_ACCEPT_RULES_FILE)) return true;
    return removal && removesPolicyDirectory(toolName, toolInput);
  }
  return false;
}

/**
 * Whether a destructive shell command moves or removes the whole policy directory `.omc`: the rules file would then be absent,
 * which the guard reads as no policy.
 * @param {string} toolName
 * @param {unknown} toolInput
 * @returns {boolean}
 */
export function removesPolicyDirectory(toolName, toolInput) {
  const input = toolInput !== null && typeof toolInput === 'object' ? toolInput : {};
  return SHELL_TOOLS.has(toolName) && typeof input.command === 'string' && DESTRUCTIVE_COMMAND.test(input.command) && POLICY_DIRECTORY.test(input.command);
}

const DESTRUCTIVE_COMMAND = /\b(?:rm|rmdir|unlink|mv|move|ren|rename|del|erase|rd|truncate|set-content|out-file|new-item|clean|remove-item|rmtree|shutil\.rmtree|os\.remove|os\.unlink|os\.rename)\b/i;
/** `.omc` as a whole path token, optionally with a trailing slash: `mv .omc`, `rm -rf repo/.omc`, `rmtree('.omc')`. */
const POLICY_DIRECTORY = /(^|[\s'"`;&|()<>/])\.omc\/?(?=$|[\s'"`;&|()<>])/i;

/** Tools whose effect cannot be checked from the call itself: shell commands and MCP calls. */
export function isGuardedToolName(toolName) {
  return SHELL_TOOLS.has(toolName) || toolName.startsWith('mcp__');
}

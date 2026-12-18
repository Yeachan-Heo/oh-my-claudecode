// Rules of the effect acceptance guard: which tool calls perform a protected external effect, and which effect kind each
// one is. The file is .omc/effect-accept.json, a JSON array of rules { tool, match, effect_kind, require?,
// owner_authorization_ref? }. Dependency-free, so the PreToolUse hook and the TypeScript effect_commit tool read the same
// rules.

import { existsSync, readFileSync } from 'node:fs';

export const EFFECT_ACCEPT_RULES_FILE = 'effect-accept.json';
export const EFFECT_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

const RULE_FIELDS = new Set(['tool', 'match', 'effect_kind', 'require', 'owner_authorization_ref']);
const REQUIRE_VALUES = new Set(['strict', 'explicit_no_blind_retry']);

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
 * Read the rules file. A missing file means no protected call; an unreadable or invalid file is reported in `error`.
 * @param {string} filePath
 * @returns {{ rules: object[], error?: string }}
 */
export function loadEffectAcceptRules(filePath) {
  if (!existsSync(filePath)) return { rules: [] };
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return { rules: [], error: 'unreadable' };
  }
  return parseEffectAcceptRules(text);
}

/**
 * The scopes of the policy file. A scope names team roles (its permissions, sandbox and team sections apply to them) or
 * reply channels (its ingress applies to them). A scope adds to the global rules: effectiveDocument merges the scopes
 * that select a role or a channel into a copy of the global sections, and comparePolicyFiles compares a file with a base
 * for the global rules and for every selector the base scopes name.
 */

import { comparePolicies } from './compare.js';
import type { PolicyDocument, PolicyScope } from './schema.js';
import type { PolicyFinding } from './types.js';
import { allowListCovers, RULE_PATHS, readPath, writePath } from './vocabulary.js';

/** What a scope rule applies to: one team role, or one reply channel. */
export type PolicySelector = { role: string } | { channel: string };

const SECTIONS = ['permissions', 'sandbox', 'mcp', 'hooks', 'env', 'plugins', 'omc', 'team', 'ingress'] as const;

function selects(scope: PolicyScope, selector: PolicySelector): boolean {
  if ('role' in selector) return scope.roles?.includes(selector.role) ?? false;
  return scope.channels?.includes(selector.channel) ?? false;
}

/** The entries that two allow-lists both allow: an entry of either list that the other list allows, each once. */
function intersectAllowList(path: string, current: string[], allowed: string[]): string[] {
  const kept = [
    ...current.filter((entry) => allowListCovers(path, allowed, entry)),
    ...allowed.filter((entry) => allowListCovers(path, current, entry)),
  ];
  return [...new Set(kept)];
}

function stringsAt(data: object, path: string): string[] | undefined {
  const value = readPath(data, path);
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : undefined;
}

/**
 * The global sections, with every scope that selects `selector` merged in. An allow-list that a scope sets narrows the
 * list (the lists of two scopes intersect), a deny-list or a required list grows, and a required flag stays on. Without
 * a selector, the global sections. The policy it reads is not changed.
 */
export function effectiveDocument(policy: PolicyDocument, selector?: PolicySelector): PolicyDocument {
  const doc: PolicyDocument = {};
  for (const section of SECTIONS) {
    const value = policy[section];
    if (value !== undefined) writePath(doc, section, structuredClone(value));
  }
  if (selector === undefined) return doc;

  for (const scope of Object.values(policy.scopes ?? {})) {
    if (!selects(scope, selector)) continue;
    for (const path of RULE_PATHS.allowLists) {
      const allowed = stringsAt(scope, path);
      if (allowed === undefined) continue;
      const current = stringsAt(doc, path);
      writePath(doc, path, current === undefined ? allowed : intersectAllowList(path, current, allowed));
    }
    for (const path of [...RULE_PATHS.denyLists, ...RULE_PATHS.requireLists]) {
      const added = stringsAt(scope, path);
      if (added === undefined) continue;
      writePath(doc, path, [...new Set([...(stringsAt(doc, path) ?? []), ...added])]);
    }
    for (const path of RULE_PATHS.flags) {
      if (readPath(scope, path) === true) writePath(doc, path, true);
    }
  }
  return doc;
}

/** The selectors that the scopes of a policy name, one per role and per channel. */
function selectorsOf(policy: PolicyDocument): PolicySelector[] {
  const selectors: PolicySelector[] = [];
  for (const scope of Object.values(policy.scopes ?? {})) {
    for (const role of scope.roles ?? []) selectors.push({ role });
    for (const channel of scope.channels ?? []) selectors.push({ channel });
  }
  return selectors;
}

const findingKey = (finding: PolicyFinding): string => `${finding.checkId}|${finding.ocPath}|${finding.message}`;

/**
 * The findings of a policy file compared with a base policy: the global rules of comparePolicies, and the rules of
 * each selector that the base scopes name, compared between the effective documents of the base and the file. A
 * finding that both comparisons give is reported once.
 */
export function comparePolicyFiles(base: PolicyDocument, file: PolicyDocument): PolicyFinding[] {
  const findings = comparePolicies(base, file);
  const seen = new Set(findings.map(findingKey));
  for (const selector of selectorsOf(base)) {
    for (const finding of comparePolicies(effectiveDocument(base, selector), effectiveDocument(file, selector))) {
      if (seen.has(findingKey(finding))) continue;
      seen.add(findingKey(finding));
      findings.push(finding);
    }
  }
  return findings.sort((a, b) => a.checkId.localeCompare(b.checkId) || a.ocPath.localeCompare(b.ocPath));
}

/**
 * The fields that a scope repeats and that are weaker than the global field: a scope may add rules, but an allow-list
 * or a flag it repeats must be at least as strict as the global one (comparePolicies, over those fields only). A deny
 * list or a required list is merged with the global one by effectiveDocument, so a scope can only add to it.
 */
export function weakerScopeFindings(policy: PolicyDocument, scope: PolicyScope): PolicyFinding[] {
  const repeatedGlobal: PolicyDocument = {};
  for (const path of [...RULE_PATHS.allowLists, ...RULE_PATHS.flags]) {
    if (readPath(scope, path) === undefined) continue;
    const global = readPath(policy, path);
    if (global !== undefined) writePath(repeatedGlobal, path, global);
  }
  return comparePolicies(repeatedGlobal, scope);
}

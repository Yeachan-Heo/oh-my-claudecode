/**
 * The repairs of `omc policy fix`. Only narrowing repairs are automatic, and they are written to
 * .claude/settings.local.json and nowhere else: a required deny rule, a permission mode the policy approves, and a
 * denied project server (switched off through disabledMcpjsonServers, not through the allow-list of servers).
 * Every other finding stays a manual finding with the hint of its check.
 */

import { join } from 'path';
import { effectiveSetting, valueAt, settingValues, type JsonObject, type PolicyEvidence } from './evidence.js';
import type { PolicyDocument } from './schema.js';
import type { PolicyFinding } from './types.js';

export const LOCAL_SETTINGS_RELATIVE_PATH = join('.claude', 'settings.local.json');

export type SettingChange =
  | { op: 'addToList'; path: string[]; values: string[] }
  | { op: 'set'; path: string[]; value: string };

export interface FixPlan {
  changes: SettingChange[];
  /** Findings without an automatic repair: the user changes the named source. */
  manual: PolicyFinding[];
}

const PROJECT_SERVER_PREFIX = 'mcp-json:mcpServers.';
const MANAGED_SOURCE_PREFIX = 'settings.managed:';

/** Permission modes from the narrowest to the widest. A repair moves to a narrower approved mode only. */
const MODES_NARROWEST_FIRST = ['plan', 'default', 'acceptEdits', 'bypassPermissions'];

/** The narrowest approved mode that is narrower than the effective one, or null when none is (or the mode is unknown). */
function narrowingMode(policy: PolicyDocument, evidence: PolicyEvidence): string | null {
  const allowed = policy.permissions?.allowModes ?? [];
  const current = effectiveSetting(evidence, ['permissions', 'defaultMode'])?.value ?? 'default';
  const currentRank = typeof current === 'string' ? MODES_NARROWEST_FIRST.indexOf(current) : -1;
  const target = MODES_NARROWEST_FIRST.find((mode) => allowed.includes(mode));
  if (target === undefined || currentRank === -1) return null;
  return MODES_NARROWEST_FIRST.indexOf(target) < currentRank ? target : null;
}

/** The changes that repair the findings, and the findings a repair cannot reach. */
export function planFixes(policy: PolicyDocument, findings: PolicyFinding[], evidence: PolicyEvidence): FixPlan {
  const changes: SettingChange[] = [];
  const manual: PolicyFinding[] = [];
  const servers: string[] = [];

  for (const finding of findings) {
    if (finding.checkId === 'policy/permissions-mode-unapproved') {
      // Managed settings win over the local file, so a mode set there is left to the user.
      const target = finding.ocPath.startsWith(MANAGED_SOURCE_PREFIX) ? null : narrowingMode(policy, evidence);
      if (target === null) manual.push(finding);
      else changes.push({ op: 'set', path: ['permissions', 'defaultMode'], value: target });
    } else if (finding.checkId === 'policy/mcp-denied-server' && finding.ocPath.startsWith(PROJECT_SERVER_PREFIX)) {
      servers.push(finding.ocPath.slice(PROJECT_SERVER_PREFIX.length));
    } else if (finding.checkId !== 'policy/permissions-deny-missing') {
      manual.push(finding);
    }
  }

  // The required deny rules are repaired from the policy itself: a missing rule is one the sources do not list.
  const listedDeny = settingValues(evidence, ['permissions', 'deny']).flatMap(({ value }) =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [],
  );
  const missingDeny = (policy.permissions?.requireDeny ?? []).filter((rule) => !listedDeny.includes(rule));
  if (missingDeny.length > 0) changes.push({ op: 'addToList', path: ['permissions', 'deny'], values: missingDeny });
  if (servers.length > 0) changes.push({ op: 'addToList', path: ['disabledMcpjsonServers'], values: servers });

  return { changes, manual };
}

function setAt(root: JsonObject, path: readonly string[], value: unknown): void {
  let node = root;
  for (const key of path.slice(0, -1)) {
    const child = node[key];
    if (child === null || typeof child !== 'object' || Array.isArray(child)) node[key] = {};
    node = node[key] as JsonObject;
  }
  node[path[path.length - 1]] = value;
}

/** The settings with the changes applied. Lists gain only the values they do not hold; every other key is kept. */
export function applyFixChanges(settings: JsonObject, changes: SettingChange[]): JsonObject {
  const next = structuredClone(settings);
  for (const change of changes) {
    if (change.op === 'set') {
      setAt(next, change.path, change.value);
      continue;
    }
    const current = valueAt(next, change.path);
    const list = Array.isArray(current) ? [...current] : [];
    for (const value of change.values) {
      if (!list.includes(value)) list.push(value);
    }
    setAt(next, change.path, list);
  }
  return next;
}

/** One line for the user: what the change sets. */
export function describeChange(change: SettingChange): string {
  const path = change.path.join('.');
  return change.op === 'set'
    ? `set ${path} to "${change.value}"`
    : `add ${change.values.map((value) => `"${value}"`).join(', ')} to ${path}`;
}

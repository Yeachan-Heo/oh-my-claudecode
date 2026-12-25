/**
 * `omc policy compare`: a policy file is conformant when it is at least as strict as a base policy. The kind of each
 * key sets the direction: an allow-list may only shrink, a deny-list may only grow, a required list or a required
 * flag may not be dropped. A key the base does not set is no requirement.
 */

import { valueAt } from './evidence.js';
import type { PolicyDocument } from './schema.js';
import type { PolicyFinding } from './types.js';

export const CONFORMANCE_WEAKER = 'policy/policy-conformance-weaker';
export const CONFORMANCE_MISSING = 'policy/policy-conformance-missing';

// Lists that restrict: the file may name fewer entries than the base, and a base list the file omits is a loosening.
const ALLOW_LISTS = ['permissions.allowModes', 'mcp.servers.allow', 'plugins.allow'];
// Allow-lists where an empty list means no restriction (check.ts), so an empty base sets no requirement and an empty file
// list loosens a non-empty base. permissions.allowModes is not here: an empty list approves nothing.
const EMPTY_ALLOWS_ALL = ['mcp.servers.allow', 'plugins.allow'];
// Lists that forbid: the file must keep every entry the base names.
const DENY_LISTS = ['permissions.denyAllow', 'mcp.servers.deny', 'plugins.deny', 'env.denyVars', 'hooks.denyCommands'];
// Lists that require: the file must name every entry the base names.
const REQUIRE_LISTS = ['permissions.requireDeny', 'hooks.requireCommands', 'omc.requireSecurity'];
// Flags that the base sets to true: the file may not turn them off.
const REQUIRED_FLAGS = [
  'sandbox.requireEnabled',
  'sandbox.requireStrictAllowlist',
  'mcp.denyRemote',
  'env.denyPlaintextSecrets',
];

function at(document: PolicyDocument, path: string): unknown {
  return valueAt(document, path.split('.'));
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? (value as string[]) : undefined;
}

function finding(checkId: string, path: string, message: string): PolicyFinding {
  return {
    checkId,
    message,
    ocPath: `policy.jsonc:${path}`,
    fixHint: `Make ${path} in the policy file at least as strict as the base policy.`,
  };
}

/** The findings of a policy file compared with a base policy. An empty list means the file conforms. */
export function comparePolicies(base: PolicyDocument, file: PolicyDocument): PolicyFinding[] {
  const findings: PolicyFinding[] = [];

  for (const path of ALLOW_LISTS) {
    const baseList = strings(at(base, path));
    if (baseList === undefined) continue;
    const emptyAllowsAll = EMPTY_ALLOWS_ALL.includes(path);
    if (emptyAllowsAll && baseList.length === 0) continue;
    const fileList = strings(at(file, path));
    if (fileList === undefined) {
      findings.push(finding(CONFORMANCE_WEAKER, path, `${path} is not set, but the base policy restricts it`));
      continue;
    }
    if (emptyAllowsAll && fileList.length === 0) {
      findings.push(finding(CONFORMANCE_WEAKER, path, `${path} is empty, which allows every entry, but the base policy restricts it`));
      continue;
    }
    const extra = fileList.filter((entry) => !baseList.includes(entry));
    if (extra.length > 0) {
      findings.push(finding(CONFORMANCE_WEAKER, path, `${path} adds ${extra.map((entry) => `"${entry}"`).join(', ')}, which the base policy does not allow`));
    }
  }

  for (const path of DENY_LISTS) {
    const baseList = strings(at(base, path));
    if (baseList === undefined) continue;
    const fileList = strings(at(file, path)) ?? [];
    const dropped = baseList.filter((entry) => !fileList.includes(entry));
    if (dropped.length > 0) {
      findings.push(finding(CONFORMANCE_WEAKER, path, `${path} drops ${dropped.map((entry) => `"${entry}"`).join(', ')}, which the base policy denies`));
    }
  }

  for (const path of REQUIRE_LISTS) {
    const baseList = strings(at(base, path));
    if (baseList === undefined) continue;
    const fileList = strings(at(file, path)) ?? [];
    const missing = baseList.filter((entry) => !fileList.includes(entry));
    if (missing.length > 0) {
      findings.push(finding(CONFORMANCE_MISSING, path, `${path} lacks ${missing.map((entry) => `"${entry}"`).join(', ')}, which the base policy requires`));
    }
  }

  for (const path of REQUIRED_FLAGS) {
    if (at(base, path) !== true) continue;
    const fileValue = at(file, path);
    if (fileValue === undefined) {
      findings.push(finding(CONFORMANCE_MISSING, path, `${path} is not set, but the base policy requires it`));
    } else if (fileValue !== true) {
      findings.push(finding(CONFORMANCE_WEAKER, path, `${path} is turned off, but the base policy requires it`));
    }
  }

  return findings.sort((a, b) => a.checkId.localeCompare(b.checkId) || a.ocPath.localeCompare(b.ocPath));
}

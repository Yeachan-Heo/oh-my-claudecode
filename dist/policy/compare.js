/**
 * `omc policy compare`: a policy file is conformant when it is at least as strict as a base policy. The kind of each
 * key sets the direction: an allow-list may only shrink, a deny-list may only grow, a required list or a required
 * flag may not be dropped. A key the base does not set is no requirement.
 */
import { allowListCovers, RULE_PATHS, readPath } from './vocabulary.js';
export const CONFORMANCE_WEAKER = 'policy/policy-conformance-weaker';
export const CONFORMANCE_MISSING = 'policy/policy-conformance-missing';
// Allow-lists where an empty list means no restriction (check.ts), so an empty base sets no requirement and an empty file
// list loosens a non-empty base. The other allow-lists are not here: an empty list approves nothing.
const EMPTY_ALLOWS_ALL = ['mcp.servers.allow', 'plugins.allow'];
function strings(value) {
    return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : undefined;
}
function finding(checkId, path, message) {
    return {
        checkId,
        message,
        ocPath: `policy.jsonc:${path}`,
        fixHint: `Make ${path} in the policy file at least as strict as the base policy.`,
    };
}
/** The findings of a policy file compared with a base policy. An empty list means the file conforms. */
export function comparePolicies(base, file) {
    const findings = [];
    for (const path of RULE_PATHS.allowLists) {
        const baseList = strings(readPath(base, path));
        if (baseList === undefined)
            continue;
        const emptyAllowsAll = EMPTY_ALLOWS_ALL.includes(path);
        if (emptyAllowsAll && baseList.length === 0)
            continue;
        const fileList = strings(readPath(file, path));
        if (fileList === undefined) {
            findings.push(finding(CONFORMANCE_WEAKER, path, `${path} is not set, but the base policy restricts it`));
            continue;
        }
        if (emptyAllowsAll && fileList.length === 0) {
            findings.push(finding(CONFORMANCE_WEAKER, path, `${path} is empty, which allows every entry, but the base policy restricts it`));
            continue;
        }
        const extra = fileList.filter((entry) => !allowListCovers(path, baseList, entry));
        if (extra.length > 0) {
            findings.push(finding(CONFORMANCE_WEAKER, path, `${path} adds ${extra.map((entry) => `"${entry}"`).join(', ')}, which the base policy does not allow`));
        }
    }
    for (const path of RULE_PATHS.denyLists) {
        const baseList = strings(readPath(base, path));
        if (baseList === undefined)
            continue;
        const fileList = strings(readPath(file, path)) ?? [];
        const dropped = baseList.filter((entry) => !fileList.includes(entry));
        if (dropped.length > 0) {
            findings.push(finding(CONFORMANCE_WEAKER, path, `${path} drops ${dropped.map((entry) => `"${entry}"`).join(', ')}, which the base policy denies`));
        }
    }
    for (const path of RULE_PATHS.requireLists) {
        const baseList = strings(readPath(base, path));
        if (baseList === undefined)
            continue;
        const fileList = strings(readPath(file, path)) ?? [];
        const missing = baseList.filter((entry) => !fileList.includes(entry));
        if (missing.length > 0) {
            findings.push(finding(CONFORMANCE_MISSING, path, `${path} lacks ${missing.map((entry) => `"${entry}"`).join(', ')}, which the base policy requires`));
        }
    }
    for (const path of RULE_PATHS.flags) {
        if (readPath(base, path) !== true)
            continue;
        const fileValue = readPath(file, path);
        if (fileValue === undefined) {
            findings.push(finding(CONFORMANCE_MISSING, path, `${path} is not set, but the base policy requires it`));
        }
        else if (fileValue !== true) {
            findings.push(finding(CONFORMANCE_WEAKER, path, `${path} is turned off, but the base policy requires it`));
        }
    }
    return findings.sort((a, b) => a.checkId.localeCompare(b.checkId) || a.ocPath.localeCompare(b.ocPath));
}

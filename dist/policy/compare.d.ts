/**
 * `omc policy compare`: a policy file is conformant when it is at least as strict as a base policy. The kind of each
 * key sets the direction: an allow-list may only shrink, a deny-list may only grow, a required list or a required
 * flag may not be dropped. A key the base does not set is no requirement.
 */
import type { PolicyDocument } from './schema.js';
import type { PolicyFinding } from './types.js';
export declare const CONFORMANCE_WEAKER = "policy/policy-conformance-weaker";
export declare const CONFORMANCE_MISSING = "policy/policy-conformance-missing";
/** The findings of a policy file compared with a base policy. An empty list means the file conforms. */
export declare function comparePolicies(base: PolicyDocument, file: PolicyDocument): PolicyFinding[];

/**
 * The scopes of the policy file. A scope names team roles (its permissions, sandbox and team sections apply to them) or
 * reply channels (its ingress applies to them). A scope adds to the global rules: effectiveDocument merges the scopes
 * that select a role or a channel into a copy of the global sections, and comparePolicyFiles compares a file with a base
 * for the global rules and for every selector the base scopes name.
 */
import type { PolicyDocument, PolicyScope } from './schema.js';
import type { PolicyFinding } from './types.js';
/** What a scope rule applies to: one team role, or one reply channel. */
export type PolicySelector = {
    role: string;
} | {
    channel: string;
};
/**
 * The global sections, with every scope that selects `selector` merged in. An allow-list that a scope sets narrows the
 * list (the lists of two scopes intersect), a deny-list or a required list grows, and a required flag stays on. Without
 * a selector, the global sections. The policy it reads is not changed.
 */
export declare function effectiveDocument(policy: PolicyDocument, selector?: PolicySelector): PolicyDocument;
/**
 * The findings of a policy file compared with a base policy: the global rules of comparePolicies, and the rules of
 * each selector that the base scopes name, compared between the effective documents of the base and the file. A
 * finding that both comparisons give is reported once.
 */
export declare function comparePolicyFiles(base: PolicyDocument, file: PolicyDocument): PolicyFinding[];
/**
 * The fields that a scope repeats and that are weaker than the global field: a scope may add rules, but an allow-list
 * or a flag it repeats must be at least as strict as the global one (comparePolicies, over those fields only). A deny
 * list or a required list is merged with the global one by effectiveDocument, so a scope can only add to it.
 */
export declare function weakerScopeFindings(policy: PolicyDocument, scope: PolicyScope): PolicyFinding[];

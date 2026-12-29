/**
 * `.omc/policy.jsonc`: the reviewed posture a repository checks its Claude Code configuration against. The file is
 * written by hand and read with jsonc-parser. A file that does not parse, a key that is not defined, or a value of
 * the wrong type is one `policy/policy-jsonc-invalid` finding that names the key; the other sections are then not
 * applied. A section only checks what it names, so an absent section or key is no requirement.
 *
 * The section names of the policy file and the check ids follow the policy reference of openclaw (MIT licence,
 * docs/cli/policy/*.md): names and structure only, no text is copied.
 */
import type { PolicyFinding } from './types.js';
export declare const POLICY_RELATIVE_PATH: string;
export declare const POLICY_INVALID_CHECK = "policy/policy-jsonc-invalid";
export type PolicySections = {
    permissions?: {
        allowModes?: string[];
        requireDeny?: string[];
        denyAllow?: string[];
    };
    sandbox?: {
        requireEnabled?: boolean;
        requireStrictAllowlist?: boolean;
    };
    mcp?: {
        servers?: {
            allow?: string[];
            deny?: string[];
        };
        denyRemote?: boolean;
    };
    hooks?: {
        requireCommands?: string[];
        denyCommands?: string[];
    };
    env?: {
        denyVars?: string[];
        denyPlaintextSecrets?: boolean;
    };
    plugins?: {
        allow?: string[];
        deny?: string[];
    };
    omc?: {
        requireSecurity?: string[];
    };
    team?: {
        roleRouting?: {
            allowProviders?: string[];
            denyProviders?: string[];
        };
        workers?: {
            allowPermissionProfiles?: string[];
        };
    };
    ingress?: {
        reply?: {
            requireAuthorizedUsers?: boolean;
            allowPlatforms?: string[];
        };
    };
};
/** A scope names team roles (its permissions, sandbox and team sections apply to them) or reply channels (its ingress applies). */
export type PolicyScope = Pick<PolicySections, 'permissions' | 'sandbox' | 'team' | 'ingress'> & {
    roles?: string[];
    channels?: string[];
};
export type PolicyDocument = PolicySections & {
    scopes?: Record<string, PolicyScope>;
};
/**
 * Parses the text of a policy file. A valid file gives the document and no findings; an invalid one gives no document
 * and one finding per problem. Comments and trailing commas are allowed (JSONC).
 */
export declare function parsePolicy(text: string): {
    policy: PolicyDocument | null;
    findings: PolicyFinding[];
};
/** Reads and parses the policy file at `path`. `exists` is false when there is no file; a read error propagates. */
export declare function readPolicyFile(path: string): {
    exists: boolean;
    policy: PolicyDocument | null;
    findings: PolicyFinding[];
};

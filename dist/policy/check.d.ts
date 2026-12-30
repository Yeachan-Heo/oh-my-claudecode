/**
 * The rules of `omc policy check`. Each rule runs only when the policy names it, and reads the evidence collected by
 * evidence.ts. A finding names the value by its `ocPath` and never copies the value into the message.
 */
import type { SecurityConfig } from '../lib/security-config.js';
import { type PolicyEvidence } from './evidence.js';
import { type OmcStateSource } from './omc-state.js';
import type { PolicyDocument } from './schema.js';
import type { PolicyFinding } from './types.js';
export interface CheckOptions {
    /** The effective OMC security configuration; read only when the policy requires an OMC switch. */
    security: () => SecurityConfig;
    /** The OMC state that the team and ingress rules read; the repository's configuration by default, read only when a rule names it. */
    omc?: OmcStateSource;
    /** The team role that is checked: its scopes, worker profile and provider. Without a role, every canonical team role except the orchestrator, which is pinned to claude. */
    role?: string;
}
/** Every rule the policy names, run against the evidence. Findings are sorted by check id, then by path. */
export declare function checkPolicy(policy: PolicyDocument, evidence: PolicyEvidence, options: CheckOptions): PolicyFinding[];

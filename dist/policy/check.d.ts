/**
 * The rules of `omc policy check`. Each rule runs only when the policy names it, and reads the evidence collected by
 * evidence.ts. A finding names the value by its `ocPath` and never copies the value into the message.
 */
import type { SecurityConfig } from '../lib/security-config.js';
import { type PolicyEvidence } from './evidence.js';
import type { PolicyDocument } from './schema.js';
import type { PolicyFinding } from './types.js';
export interface CheckOptions {
    /** The effective OMC security configuration; read only when the policy requires an OMC switch. */
    security: () => SecurityConfig;
}
/** Every rule the policy names, run against the evidence. Findings are sorted by check id, then by path. */
export declare function checkPolicy(policy: PolicyDocument, evidence: PolicyEvidence, options: CheckOptions): PolicyFinding[];

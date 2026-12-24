/**
 * The current policy state of a repository, and its comparison with the accepted state. Shared by the command line
 * (`omc policy accept`, `watch`) and the session hooks (the drift notice), so both read the same evidence.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { getSecurityConfig } from '../lib/security-config.js';
import {
  ACCEPTED_RELATIVE_PATH,
  ATTESTATION_MISMATCH_CHECK,
  attestPolicy,
  readAcceptedState,
  type PolicyAttestation,
} from './attestation.js';
import { checkPolicy } from './check.js';
import { collectEvidence, type EvidenceOptions } from './evidence.js';
import type { OmcStateSource } from './omc-state.js';
import { parsePolicy, POLICY_RELATIVE_PATH } from './schema.js';
import type { PolicyFinding } from './types.js';

/** What a check reads beyond the policy file: the team role checked, and the OMC state (the repository's by default). */
export interface PolicyCheckScope {
  role?: string;
  omc?: OmcStateSource;
}

export interface PolicyState {
  findings: PolicyFinding[];
  attestation: PolicyAttestation;
}

export interface AcceptedComparison {
  /** 0 the state is the accepted one, 1 it differs, 2 there is nothing to compare (no policy file, nothing accepted). */
  code: number;
  lines: string[];
  /** The attestation hash of the current state, when there is one. Two different drifts differ here even if the lines match. */
  attestationHash?: string;
}

// The OMC security switches are read only when the policy requires one, so a check without it reads nothing extra.
// They come from the directory being checked, not from the working directory.
function omcSecurity(cwd: string): () => ReturnType<typeof getSecurityConfig> {
  return () => getSecurityConfig(cwd);
}

/**
 * The findings and the attestation of the policy file in `cwd`, or null when there is no policy file. An invalid file
 * gives only its own findings; the attestation covers the file as written either way.
 */
export function evaluatePolicyState(cwd: string, evidence?: EvidenceOptions, scope: PolicyCheckScope = {}): PolicyState | null {
  const path = join(cwd, POLICY_RELATIVE_PATH);
  if (!existsSync(path)) return null;
  const policyText = readFileSync(path, 'utf8');
  const parsed = parsePolicy(policyText);
  const collected = collectEvidence({ cwd, ...evidence });
  const findings = parsed.policy === null
    ? parsed.findings
    : checkPolicy(parsed.policy, collected, { security: omcSecurity(cwd), role: scope.role, omc: scope.omc });
  return { findings, attestation: attestPolicy({ policyText, evidence: collected, findings }) };
}

/** Compares the current state of `cwd` with the accepted state. A malformed accepted state throws. */
export function compareWithAccepted(cwd: string, evidence?: EvidenceOptions): AcceptedComparison {
  const state = evaluatePolicyState(cwd, evidence);
  if (state === null) return { code: 2, lines: [`policy: no ${POLICY_RELATIVE_PATH} in this directory`] };
  const accepted = readAcceptedState(join(cwd, ACCEPTED_RELATIVE_PATH));
  if (accepted === null) return { code: 2, lines: ['policy: nothing accepted yet; run omc policy accept'] };
  const attestationHash = state.attestation.attestationHash;
  if (accepted.attestationHash === attestationHash) return { code: 0, lines: [], attestationHash };
  return {
    code: 1,
    attestationHash,
    lines: [
      `${ATTESTATION_MISMATCH_CHECK} ${ACCEPTED_RELATIVE_PATH}: the configuration differs from the accepted state`,
      '  fix: review the change, then run omc policy accept',
    ],
  };
}

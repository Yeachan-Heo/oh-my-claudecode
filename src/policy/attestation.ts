/**
 * The attestation of a policy state. Four sha256 hashes describe it: the policy text, the evidence (the settings and the
 * MCP server definitions, without the files they were read from), the findings, and `attestationHash`, the digest of
 * the other three. The check time is stored next to an accepted state but is never hashed.
 *
 * `omc policy accept` writes the attestation of a state that has no findings to `.omc/policy-accepted.json`;
 * `omc policy watch` compares the current attestation with it.
 */

import { mkdirSync, readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { sha256, stableStringify } from '../lib/stable-hash.js';
import type { PolicyEvidence } from './evidence.js';
import type { PolicyFinding } from './types.js';

export const ACCEPTED_RELATIVE_PATH = join('.omc', 'policy-accepted.json');
export const ATTESTATION_MISMATCH_CHECK = 'policy/attestation-hash-mismatch';

export interface PolicyAttestation {
  policyHash: string;
  evidenceHash: string;
  findingsHash: string;
  attestationHash: string;
}

export interface AcceptedState extends PolicyAttestation {
  checkedAt: string;
}

export interface AttestInput {
  /** The policy file as written. */
  policyText: string;
  evidence: PolicyEvidence;
  findings: PolicyFinding[];
}

/** The attestation of one policy state. */
export function attestPolicy(input: AttestInput): PolicyAttestation {
  const policyHash = sha256(input.policyText);
  const evidenceHash = sha256(stableStringify({
    settings: input.evidence.settings.map((source) => ({ label: source.label, data: source.data })),
    mcpServers: input.evidence.mcpServers.map((server) => ({ name: server.name, ocPath: server.ocPath, config: server.config })),
  }));
  const findingsHash = sha256(stableStringify(
    input.findings
      .map((finding) => ({ checkId: finding.checkId, ocPath: finding.ocPath }))
      .sort((a, b) => a.checkId.localeCompare(b.checkId) || a.ocPath.localeCompare(b.ocPath)),
  ));
  const attestationHash = sha256(stableStringify({ policyHash, evidenceHash, findingsHash }));
  return { policyHash, evidenceHash, findingsHash, attestationHash };
}

/** The accepted state at `path`, or null when none was accepted. A file that is not a complete state throws. */
export function readAcceptedState(path: string): AcceptedState | null {
  if (!existsSync(path)) return null;
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<AcceptedState> | null;
  const fields = ['policyHash', 'evidenceHash', 'findingsHash', 'attestationHash', 'checkedAt'] as const;
  if (parsed === null || typeof parsed !== 'object' || fields.some((field) => typeof parsed[field] !== 'string')) {
    throw new Error(`${ACCEPTED_RELATIVE_PATH} is not a complete accepted state; run omc policy accept again`);
  }
  return parsed as AcceptedState;
}

/** Writes the accepted state atomically, with the check time; the hashes are the attestation itself. */
export function writeAcceptedState(path: string, attestation: PolicyAttestation, checkedAt: Date): void {
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteJsonSync(path, { ...attestation, checkedAt: checkedAt.toISOString() });
}

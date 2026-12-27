/**
 * The `omc ci-evidence` commands. Each returns its exit code: 0 on success, 2 on a refused input (no output file is
 * written then). The commands run only when the owner types them; nothing calls them from a hook.
 */

import { readBundle, sealBundle } from './bundle.js';
import { CiEvidenceError } from './canonical.js';
import { issueChallenge } from './challenge.js';
import { collectCiBundle } from './collect.js';
import { readDocument, readOwnerOnlyFile, writeOwnerOnlyFile } from './files.js';
import { readCiPolicy } from './policy.js';
import { loadSigningKey, readChallenge, signChallenge } from './sign.js';
import { verifySignedEvidence } from './verify.js';
import { projectRoot } from '../../../scripts/lib/finalize-config.mjs';
import { getOmcRoot } from '../worktree-paths.js';

export type CiEvidenceLog = (line: string) => void;

const defaultLog: CiEvidenceLog = (line) => console.error(line);

function positiveInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new CiEvidenceError(`${flag} must be a positive integer`);
  }
  return parsed;
}

function report(log: CiEvidenceLog, command: string, error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  log(`omc ci-evidence ${command}: ${message}`);
  return 2;
}

export interface ChallengeOptions {
  bundlePath: string;
  outPath: string;
  /** OMC state root that holds the nonce journal; the project's state root by default. */
  omcRoot?: string;
  now?: number;
  log?: CiEvidenceLog;
}

/** `omc ci-evidence challenge`: issues the challenge for a verified bundle and journals its nonce. */
export function ciEvidenceChallenge(options: ChallengeOptions): number {
  const log = options.log ?? defaultLog;
  try {
    const bundle = readBundle(readDocument(options.bundlePath, 'ci bundle'));
    const omcRoot = options.omcRoot ?? getOmcRoot(projectRoot(process.cwd()));
    writeOwnerOnlyFile(options.outPath, issueChallenge(bundle, omcRoot, options.now ?? Date.now()));
    return 0;
  } catch (error) {
    return report(log, 'challenge', error);
  }
}

export interface SignOptions {
  bundlePath: string;
  challengePath: string;
  keyPath: string;
  /** Policy of the bundle; the evidence is collected again with it before signing. */
  policyPath: string;
  outPath: string;
  omcRoot?: string;
  now?: number;
  ghBinary?: string;
  log?: CiEvidenceLog;
}

/** `omc ci-evidence sign`: signs a challenged bundle after a fresh collection reproduces its digest. */
export function ciEvidenceSign(options: SignOptions): number {
  const log = options.log ?? defaultLog;
  try {
    const bundle = readBundle(readDocument(options.bundlePath, 'ci bundle'));
    const challenge = readChallenge(readOwnerOnlyFile(options.challengePath, 'ci challenge'));
    const privateKey = loadSigningKey(readOwnerOnlyFile(options.keyPath, 'ci signing key'));
    const policy = readCiPolicy(options.policyPath);
    const omcRoot = options.omcRoot ?? getOmcRoot(projectRoot(process.cwd()));
    const signed = signChallenge({
      bundle, challenge, privateKey, policy, omcRoot, now: options.now ?? Date.now(), ghBinary: options.ghBinary,
    });
    writeOwnerOnlyFile(options.outPath, signed);
    return 0;
  } catch (error) {
    return report(log, 'sign', error);
  }
}

export interface VerifyOptions {
  bundlePath: string;
  signedPath: string;
  publicKeyPath: string;
  log?: CiEvidenceLog;
}

/** `omc ci-evidence verify`: exit 0 when the signed record verifies for the bundle, 1 otherwise. */
export function ciEvidenceVerify(options: VerifyOptions): number {
  const log = options.log ?? defaultLog;
  try {
    verifySignedEvidence(
      readDocument(options.bundlePath, 'ci bundle'),
      readDocument(options.signedPath, 'signed evidence'),
      readDocument(options.publicKeyPath, 'public key'),
    );
    log('omc ci-evidence verify: the bundle digest, the record fields and the signature match');
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`omc ci-evidence verify: ${message}`);
    return 1;
  }
}

export interface CollectOptions {
  policyPath: string;
  run: string;
  attempt: string;
  outPath: string;
  /** Time the result age is measured from; the current time by default. */
  now?: number;
  /** The gh executable; the default looks it up on PATH. */
  ghBinary?: string;
  log?: CiEvidenceLog;
}

/** `omc ci-evidence collect`: writes the canonical evidence bundle of one passing push run. */
export function ciEvidenceCollect(options: CollectOptions): number {
  const log = options.log ?? defaultLog;
  try {
    const policy = readCiPolicy(options.policyPath);
    const run = positiveInteger(options.run, '--run');
    const attempt = positiveInteger(options.attempt, '--attempt');
    const text = sealBundle(collectCiBundle(policy, run, attempt, options.now ?? Date.now(), options.ghBinary));
    writeOwnerOnlyFile(options.outPath, text);
    return 0;
  } catch (error) {
    return report(log, 'collect', error);
  }
}

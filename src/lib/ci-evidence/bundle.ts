/**
 * The CI evidence bundle: the canonical record of one passing push run, with the SHA-256 of its canonical bytes
 * (without the artifact_sha256 field) stored as artifact_sha256.
 */

import { canonicalJson, CiEvidenceError, isRecord, MAX_DOCUMENT_BYTES, sha256Hex } from './canonical.js';

export interface CiBundleJob {
  name: string;
  steps: Array<{ name: string; conclusion: string }>;
}

export interface CiBundlePin {
  path: string;
  blob: string;
  sha256: string;
}

export interface CiBundleBody {
  v: 1;
  repository: string;
  repository_id: number;
  workflow_id: number;
  workflow_path: string;
  branch: string;
  commit: string;
  event: string;
  conclusion: string;
  completed_at: string;
  run_id: number;
  attempt: number;
  jobs: CiBundleJob[];
  pins: CiBundlePin[];
}

export interface CiBundle extends CiBundleBody {
  artifact_sha256: string;
}

function refuse(message: string): never {
  throw new CiEvidenceError(`ci bundle: ${message}`);
}

/** Canonical text of the bundle, with its digest. Refuses a bundle over the document limit. */
export function sealBundle(body: CiBundleBody): string {
  const text = canonicalJson({ ...body, artifact_sha256: sha256Hex(canonicalJson(body)) });
  if (Buffer.byteLength(text, 'utf8') > MAX_DOCUMENT_BYTES) refuse(`larger than ${MAX_DOCUMENT_BYTES} bytes`);
  return text;
}

/**
 * Parses a bundle file. The file must be the canonical form of its own fields, and artifact_sha256 must be the
 * digest of the rest. Any other byte, including white space, makes the bundle invalid.
 */
export function readBundle(text: string): CiBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    refuse('not valid JSON');
  }
  if (!isRecord(parsed)) refuse('must be a JSON object');
  if (typeof parsed.artifact_sha256 !== 'string' || typeof parsed.commit !== 'string') refuse('is missing artifact_sha256 or commit');
  if (typeof parsed.run_id !== 'number' || typeof parsed.attempt !== 'number') refuse('is missing run_id or attempt');
  if (canonicalJson(parsed) !== text) refuse('is not in canonical form');
  const { artifact_sha256: digest, ...body } = parsed;
  if (sha256Hex(canonicalJson(body)) !== digest) refuse('artifact_sha256 does not match the bundle');
  return parsed as unknown as CiBundle;
}

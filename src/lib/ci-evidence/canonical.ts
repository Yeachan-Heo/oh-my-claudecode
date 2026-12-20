/**
 * Canonical JSON and SHA-256 helpers shared by the CI evidence bundle, challenge and signature.
 * The canonical form has sorted object keys and no white space; its bytes are what is hashed and signed.
 * Design follows secure-planning/V5.md (MIT).
 */

import { createHash } from 'node:crypto';

/** A failed evidence command. The command exits with code 2 and writes no output file. */
export class CiEvidenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CiEvidenceError';
  }
}

/** Largest policy, bundle or challenge document read or written, in bytes. */
export const MAX_DOCUMENT_BYTES = 256 * 1024;

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

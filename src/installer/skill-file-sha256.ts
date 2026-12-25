import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { HISTORICAL_SKILL_DIGEST_HEX_LENGTH, HISTORICAL_SKILL_DIGESTS } from './historical-skill-sha256.js';

/**
 * sha256 of a skill file's bytes with CRLF read as LF, so a checkout with CRLF line endings digests like the LF copy OMC
 * ships. Every skill digest in the installer, in the .omc-managed marker and in the historical list uses this form.
 */
export function normalizedSkillSha256(bytes: Buffer): string {
  const lf = Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  return createHash('sha256').update(lf).digest('hex');
}

/** Normalized digest of the file at path, or null when it cannot be read as a file. */
export function skillFileSha256(path: string): string | null {
  try {
    return normalizedSkillSha256(readFileSync(path));
  } catch {
    return null;
  }
}

/** True when OMC committed a file with this digest under skills/ at some point in history. */
export function isHistoricalSkillSha256(sha256: string): boolean {
  return HISTORICAL_SKILL_DIGESTS.has(sha256.slice(0, HISTORICAL_SKILL_DIGEST_HEX_LENGTH));
}

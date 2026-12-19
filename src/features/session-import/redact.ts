/**
 * Redaction of imported session text. Every string that leaves a source record passes through here: the
 * masking rules of the Jev pipeline (`maskSecrets`, git hashes kept) and then the token rules of
 * notifications/redact.ts. Adds no rules of its own.
 */
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { redactTokens } from '../../notifications/redact.js';

const MARKER = /\*\*\*/g;

function markerCount(text: string): number {
  return text.match(MARKER)?.length ?? 0;
}

/**
 * Redact `text`. `redactions` is the number of `***` markers the masking added, so a marker the source
 * already held is not counted.
 */
export function redactImportedText(text: string): { value: string; redactions: number } {
  const masked = redactTokens(maskSecrets(text, { keepGitHashes: true }));
  return { value: masked, redactions: Math.max(0, markerCount(masked) - markerCount(text)) };
}

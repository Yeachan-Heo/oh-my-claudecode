/**
 * Redaction of imported session text. Every string that leaves a source record passes through here: the token rules of
 * notifications/redact.ts in prose mode (the Bot and Bearer scheme words are masked only where an Authorization header
 * names them; the standalone Bearer rule is not run), then the masking rules of the Jev pipeline (`maskSecrets`, git hashes
 * kept). `maskSecrets` still masks `bearer <8 or more characters>` anywhere in the text, so a Bearer word in ordinary prose
 * is masked; only the Bot word stays readable there. The header rule runs first, because the masking rules would take the
 * scheme word of `Authorization: Bot <token>` and leave the token behind.
 *
 * The Bearer value is masked before the token rules run, with the rule of `maskSecrets`: a value that holds a GitHub JWT
 * would otherwise have its JWT replaced first, and the Bearer rule of `maskSecrets` would stop at the asterisks and leave
 * the rest of the value readable.
 *
 * The Jev long-string rule also masks any identifier of 32 or more letters and digits in the text, UUIDs and 32-character
 * hashes included. That is the wide profile's deliberate trade-off: a credential is never left readable in a transcript.
 * Identifiers that the import itself needs (the session id) are not passed through here.
 */
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { redactTokens } from '../../notifications/redact.js';
import { stripAnsi } from '../../utils/string-width.js';

const MARKER = /\*\*\*/g;
const BEARER_VALUE_RULE = /(\bbearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi;

function markerCount(text: string): number {
  return text.match(MARKER)?.length ?? 0;
}

/**
 * Redact `text`. `redactions` is the number of `***` markers the masking added, so a marker the source
 * already held is not counted.
 */
export function redactImportedText(text: string): { value: string; redactions: number } {
  const visible = stripAnsi(text);
  const outer = visible.replace(BEARER_VALUE_RULE, '$1***');
  const masked = maskSecrets(redactTokens(outer, { prose: true }), { keepGitHashes: true });
  return { value: masked, redactions: Math.max(0, markerCount(masked) - markerCount(visible)) };
}

/**
 * Redact every string leaf of a JSON value before serialization: JSON encodes control characters such as ESC, so
 * redacting only the serialized line would leave a coloured credential split across escape text.
 */
export function redactJsonValue(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, redact));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, redactJsonValue(item, redact)]),
    );
  }
  return value;
}

/**
 * Redact a JSON value for evidence: redact decoded string values first, serialize, then redact the serialized text again
 * so contextual rules keep field-name context such as `"password":"..."`.
 */
export function redactJsonEvidence(value: unknown, redact: (text: string) => string): string {
  const serialized = JSON.stringify(redactJsonValue(value, redact)) ?? 'null';
  return redact(serialized);
}

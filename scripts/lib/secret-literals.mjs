// The stored secret literals and the call text masked with them, shared by the PostToolUse hook (post-tool-verifier.mjs) and the
// PostToolUseFailure hook (post-tool-use-failure.mjs). Both hooks mask what they write or send with the same literals, so a stored
// value stays out of the state files, the shell history and the messages to the model.

import process from 'node:process';
import { maskSecrets } from './jev-mask.mjs';
import { maskSecretLiterals, secretLiteralParts, secretMaskLiterals } from './secret-mask.mjs';
import { loadEntries, secretsDir } from './secret-store.mjs';
import { isToolGroupEnabled } from './tool-groups.mjs';

// The masking literals of the stored secrets while the secrets group is on; none otherwise. A store that cannot be read gives none,
// and the notice says so: the output then is not masked, and the model is told that.
export const SECRET_STORE_UNREADABLE_NOTICE = '[SECRETS] the secret store cannot be read: stored values are not masked in this output. Repair the store file (secrets/store.json).';

// Synchronous: the SubagentStop hook reads the literals on a path that cannot await.
export function loadSecretLiterals() {
  if (!process.env.OMC_ENABLE_TOOLS) return { literals: [], notice: '' };
  try {
    if (!isToolGroupEnabled('secrets', process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS)) return { literals: [], notice: '' };
    return { literals: secretMaskLiterals(loadEntries(secretsDir())), notice: '' };
  } catch {
    return { literals: [], notice: SECRET_STORE_UNREADABLE_NOTICE };
  }
}

// Text masked with the stored secret literals and a credential masker together: both find their matches on the original text
// and the union is masked. `masker` is maskSecrets or maskHighConfidenceSecrets, which take the extra parts option.
export function maskStoredSecretsWith(text, literals, masker) {
  const source = String(text);
  if (literals.length === 0) return masker(source);
  const parts = secretLiteralParts(source, literals);
  return parts.length === 0 ? masker(source) : masker(source, { extraParts: parts });
}

// Every string and key of a value, masked with the stored secret literals. The masking is per string, before the value is written as JSON,
// so a quote or a backslash in a secret does not hide it.
export function maskStoredSecretsIn(value, literals) {
  if (literals.length === 0) return value;
  if (typeof value === 'string') return maskSecretLiterals(value, literals);
  if (Array.isArray(value)) return value.map(item => maskStoredSecretsIn(item, literals));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [maskSecretLiterals(key, literals), maskStoredSecretsIn(item, literals)]));
  }
  return value;
}

// Every string and key of a value, masked with the union of the stored secret literals and the wide credential rules: a
// stored literal in a field name (`pass` in `--password=...`) stays masked and so does the value after it, and a later
// maskSecrets on this text finds no field name to hide behind.
function maskCallText(value, literals) {
  const mask = (text) => maskStoredSecretsWith(text, literals, maskSecrets);
  if (typeof value === 'string') return mask(value);
  if (Array.isArray(value)) return value.map(item => maskCallText(item, literals));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [mask(key), maskCallText(item, literals)]));
  }
  return value;
}

// The fields of a hook input that carry the call's own text: its input, its response (both spellings) and its error. The context-pruning
// excerpt reads them, so it gets the text with the stored secret literals and credential patterns masked, keys included, as
// the rest of the output does. Without stored secrets the input is returned as it is.
const CALL_TEXT_FIELDS = ['tool_input', 'toolInput', 'tool_response', 'toolOutput', 'error'];
export function maskedCallData(data, literals) {
  if (literals.length === 0) return data;
  const masked = { ...data };
  for (const field of CALL_TEXT_FIELDS) if (field in data) masked[field] = maskCallText(data[field], literals);
  return masked;
}

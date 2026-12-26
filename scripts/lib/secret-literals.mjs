// The stored secret literals and the call text masked with them, shared by the PostToolUse hook (post-tool-verifier.mjs) and the
// PostToolUseFailure hook (post-tool-use-failure.mjs). Both hooks mask what they write or send with the same literals, so a stored
// value stays out of the state files, the shell history and the messages to the model.

import process from 'node:process';
import { highConfidenceSecretParts, maskHighConfidenceSecrets, maskSecrets } from './jev-mask.mjs';
import { opRead } from './onepassword.mjs';
import { recordAudit } from './secret-audit.mjs';
import { maskSecretLiterals, secretLiteralParts, secretMaskLiterals } from './secret-mask.mjs';
import { loadEntries, secretsDir } from './secret-store.mjs';
import { isToolGroupEnabled } from './tool-groups.mjs';

// The masking literals of the stored secrets while the secrets group is on; none otherwise. A store that cannot be read gives none,
// and the notice says so: the output then is not masked, and the model is told that.
export const SECRET_STORE_UNREADABLE_NOTICE = '[SECRETS] the secret store cannot be read: stored values are not masked in this output. Repair the store file (secrets/store.json).';

// One budget for the 1Password reads of one command, well below the hook's limit. An item whose read starts after the budget is
// spent is not read and counts as unread, so the output is withheld.
const OP_MASK_READ_BUDGET_MS = 4_000;
// The secret a command uses: the marker the model wrote, or the nonce read that the hook wrote in its place.
const SECRET_NAMED_IN_COMMAND = /\{\{omc-secret:([A-Z][A-Z0-9_]{1,63})\}\}|\bomc secret get ([A-Z][A-Z0-9_]{1,63}) --nonce\b/g;

// A 1Password item keeps no value in the store: when the command of the call names it, its value is read again here, in memory
// only, and masked like an env value. Each such read is audited. When a value the command used cannot be read, the output of that
// command is withheld whole: `withheld` is the notice that replaces it, and it names the item or the store and the reason, never a
// value. The literals of the stored entries and of the values read so far come back with the notice, so the command text is masked
// even when its output is withheld. Synchronous: the SubagentStop hook reads the literals on a path that cannot await.
export function loadSecretLiterals(toolInput, budgetMs = OP_MASK_READ_BUDGET_MS) {
  const result = (literals, notice = '', withheld = '') => ({ literals, notice, withheld });
  if (!process.env.OMC_ENABLE_TOOLS) return result([]);
  const command = typeof toolInput?.command === 'string' ? toolInput.command : '';
  const named = [...new Set([...command.matchAll(SECRET_NAMED_IN_COMMAND)].map((match) => match[1] ?? match[2]))];
  // The literals of what has been read so far: the stored entries, then each 1Password value as it is read.
  let known = [];
  const withhold = (reason) => result(known, '', `[REDACT] the output is withheld: ${reason}`);
  try {
    if (!isToolGroupEnabled('secrets', process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS)) return result([]);
    const entries = loadEntries(secretsDir());
    known = secretMaskLiterals(entries);
    const items = entries.filter((entry) => entry.source === 'op' && entry.policy !== 'deny' && named.includes(entry.name));
    const values = [];
    const unread = [];
    const deadline = Date.now() + budgetMs;
    for (const item of items) {
      const left = deadline - Date.now();
      if (left <= 0) {
        unread.push(`${item.name} (skipped)`);
        continue;
      }
      const read = opRead(item.ref, { deadlineMs: left });
      try {
        recordAudit(secretsDir(), { name: item.name, decision: read.ok ? 'read' : 'read-failed', reason: 'output masking' });
      } catch {
        // The value is only used for masking: a row that cannot be written does not stop the masking.
      }
      if (read.ok) {
        values.push({ value: read.value });
        known = secretMaskLiterals([...entries, ...values]);
      }
      else unread.push(`${item.name} (${read.status})`);
    }
    if (unread.length > 0) return withhold(`the 1Password value of ${unread.join(', ')} could not be read to mask it`);
    return result(known);
  } catch {
    // Without the store no value of the command's secrets is known, so its output cannot be masked: it is withheld.
    return named.length === 0 ? result([], SECRET_STORE_UNREADABLE_NOTICE) : withhold(`the secrets store cannot be read to mask ${named.join(', ')}`);
  }
}

// The replacement of a withheld tool result: every text field is emptied and the notice takes the place of stdout, so the result keeps
// the shape the tool gave (a Bash result is an object of stdout, stderr and flags). A result that is not an object becomes the notice.
export function withheldResponse(response, notice) {
  if (typeof response !== 'object' || response === null || Array.isArray(response)) return notice;
  const replaced = {};
  for (const [key, value] of Object.entries(response)) replaced[key] = typeof value === 'string' ? '' : value;
  replaced.stdout = notice;
  return replaced;
}

// The hook input with the output and the error of a withheld command replaced by the notice.
export function withheldCallData(data, notice) {
  const replaced = { ...data };
  for (const field of ['tool_response', 'toolOutput']) if (field in data) replaced[field] = withheldResponse(data[field], notice);
  if ('error' in data) replaced.error = notice;
  return replaced;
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

// The decoded text and boundary map of every JSON string token in `json` (keys and values). Each map[i] is the index in
// `json` where the decoded code unit at i starts; map[decoded.length] is the end of the token's content.
function jsonStringTokens(json) {
  const tokens = [];
  let i = 0;
  while (i < json.length) {
    if (json[i] !== '"') {
      i++;
      continue;
    }
    const start = i + 1;
    const chars = [];
    const map = [start];
    let at = start;
    while (at < json.length) {
      const ch = json[at];
      if (ch === '"') break;
      if (ch === '\\') {
        const next = json[at + 1];
        let outChar;
        let width = 2;
        if (next === '"' || next === '\\' || next === '/') outChar = next;
        else if (next === 'b') outChar = '\b';
        else if (next === 'f') outChar = '\f';
        else if (next === 'n') outChar = '\n';
        else if (next === 'r') outChar = '\r';
        else if (next === 't') outChar = '\t';
        else if (next === 'u') {
          outChar = String.fromCharCode(Number.parseInt(json.slice(at + 2, at + 6), 16));
          width = 6;
        } else {
          outChar = next ?? '';
        }
        chars.push(outChar);
        at += width;
        map.push(at);
      } else {
        chars.push(ch);
        at += 1;
        map.push(at);
      }
    }
    if (json[at] !== '"') break;
    tokens.push({ decoded: chars.join(''), map });
    i = at + 1;
  }
  return tokens;
}

// The JSON text of a value (the structured agent result) masked with the union of the stored secret literals and the
// high-confidence credential rules: each string and key is read decoded, as before serialization, so a quote or backslash
// in a nested JSON string does not hide its literal; those spans are mapped back to the serialized JSON and joined with
// the credential spans of the whole serialized text (key/value fields such as an Authorization header), then replaced once.
// The stored literals are also searched in the whole serialized text, so a value outside any string (`{"pin": 83920174}`) is masked too.
export function maskStoredSecretsJson(value, literals) {
  const json = JSON.stringify(value);
  if (typeof json !== 'string') return json;
  const parts = [];
  for (const part of secretLiteralParts(json, literals)) parts.push(part);
  for (const token of jsonStringTokens(json)) {
    if (token.decoded === '') continue;
    const local = [];
    if (literals.length > 0) {
      for (const [from, to, replacement] of secretLiteralParts(token.decoded, literals)) {
        if (from < to) local.push({ from, to, replacement, credential: false });
      }
    }
    for (const [from, to] of highConfidenceSecretParts(token.decoded)) {
      if (from < to) local.push({ from, to, replacement: '***', credential: true });
    }
    if (local.length === 0) continue;
    local.sort((a, b) => a.from - b.from || b.to - a.to);
    const merged = [];
    for (const part of local) {
      const last = merged[merged.length - 1];
      if (last && (part.from < last.to || (part.from === last.to && !last.credential && !part.credential))) {
        last.to = Math.max(last.to, part.to);
        last.credential = last.credential || part.credential;
      } else {
        merged.push({ ...part });
      }
    }
    for (const part of merged) parts.push([token.map[part.from], token.map[part.to], part.credential ? '***' : part.replacement]);
  }
  return parts.length === 0 ? maskHighConfidenceSecrets(json) : maskHighConfidenceSecrets(json, { extraParts: parts });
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

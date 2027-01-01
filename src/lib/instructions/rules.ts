/**
 * The rules an instruction file carries: the high-priority explicit directives that are still active and
 * the notes a person wrote by hand. Learned notes stay out, because the file is committed and shared.
 */

import { createHash } from 'crypto';
import { redactTokens } from '../../notifications/redact.js';
import { directiveId, isDirectiveActive } from '../../hooks/project-memory/directive-lifecycle.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { PRIVATE_KEY_BLOCK } from './file.js';
import { maskKeyShapes } from '../../../scripts/lib/credential-shapes.mjs';

export interface InstructionRule {
  /** Stable id: the directive id, or a hash of the note text. */
  id: string;
  /** One line of text with secrets masked. */
  text: string;
}

// A GitHub installation token with a JWT. redactTokens stops at its first dot, so maskKeys joins the parts to one word. A name such as
// `TOKEN` at its end stays readable for redactTokens. Without the dots the first part is consumed all the same, so no text is searched again
// from the middle and the time stays linear.
const GITHUB_JWT = /(?<![A-Za-z0-9])ghs_(?:\d+_)?eyJ(?:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*[A-Za-z0-9-]|[A-Za-z0-9_-]*[A-Za-z0-9-])/g;
// The same token after maskKeys: a part of it that looks like another key, or its start, can be masked already.
const MASKED_GITHUB_JWT = new RegExp(`(?:${GITHUB_JWT.source}|ghs_\\*{4})(?:_*(?:\\[REDACTED\\]|\\*{4})(?:[A-Za-z0-9_-]*[A-Za-z0-9-])?)*`, 'g');
// The GitHub and Slack rules of redactTokens stop inside some tokens: the part of a token that they leave after their mask. A `_` at its
// end can be Markdown emphasis and stays.
const UNMASKED_TAIL = /(gh[pos]_|github_pat_|xox[bpae]-|xapp-)\*{4}[A-Za-z0-9_-]*[A-Za-z0-9-]/g;
// The pattern of a `<hex>.<chars>` key does not look after a `=` or before the end of a sentence.
const HEX_EDGES = /=(?=[0-9a-f]{24})|(?<=[A-Za-z0-9_-])(?=\.+(?![A-Za-z0-9_.-]))/g;

// A NUL is a word boundary for every pattern.
const maskKeys = (text: string, keyShapes?: boolean): string => {
  const tokens = redactTokens(text.replace(GITHUB_JWT, (token) => token.replaceAll('.', '_')), { tokenShapedAuthorization: true, keyShapes });
  return maskKeyShapes(tokens.replace(UNMASKED_TAIL, '$1****').replace(HEX_EDGES, '$&\0')).replaceAll('\0', '');
};

// The `_` of Markdown emphasis and the end of a sentence hide the edge of a key from the patterns. An `_` can also be a part of the key, so
// the opening edges are read in three ways: at the start of a word, after any other character than a letter, a digit or `_`, and only before
// a `Bearer` or `Bot`, whose value can have an `_` of its own at its start (`_Bearer _<value>_`) that must not be set apart from it.
const OPENING_EDGES = [
  /(?<![A-Za-z0-9_.-])[_.-]*_(?=[A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_])_+(?=[A-Za-z0-9])/g,
  /(?<![A-Za-z0-9_])_+(?=(?:Bearer|Bot)\s)/gi,
];
const CLOSING_EDGE = /(?<=[A-Za-z0-9-])(?=[_.]+(?![A-Za-z0-9_.-]))/g;

const RULE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

/**
 * `text` with secrets masked. A Bearer or Bot word is masked only before a token-shaped value, so prose such as `The Bot
 * account must not push` stays. Other secrets are found by the shape of a known key, not by a name before them: `Tests must
 * pass: run npm test` stays. Text with a private key block is returned as it is: a mask could hide the header alone, and
 * checkInstructionBytes, which refuses the file, would then let the key through.
 */
export function maskRuleSecrets(text: string): string {
  if (PRIVATE_KEY_BLOCK.test(text)) return text;
  // The text is read as it is, then with the edges set apart. Each reading only adds to what is masked. The names that
  // OMC_REDACT_KEY_SHAPES=1 looks for are read in the first.
  let masked = maskKeys(text.replaceAll('\0', ' '));
  for (const opening of OPENING_EDGES) {
    masked = maskKeys(masked.replace(opening, '$&\0').replace(CLOSING_EDGE, '\0'), false);
    masked = maskKeys(masked.replace(opening, '$&\0'), false);
  }
  // No reading finds the token behind a name (`prefix_ghs_eyJ...`), or its rest behind the mask of another key. This comes last, so that a
  // longer secret around the token is masked as a whole.
  return masked.replace(MASKED_GITHUB_JWT, 'ghs_****');
}

/**
 * One line, without comment delimiters (they would hide or fake a marker), with secrets masked. Delimiters are removed
 * until none is left: one pass would join the pieces of a nested one (`<!<!---->--` becomes `<!--`).
 */
function sanitizeRuleText(text: string): string {
  let stripped = text.replaceAll('\0', ' ').replace(/<!--|-->/g, '');
  while (/<!--|-->/.test(stripped)) stripped = stripped.replace(/<!--|-->/g, '');
  return maskRuleSecrets(stripped.replace(/\s+/g, ' ').trim());
}

/**
 * Whether the memory can justify rules in an instruction file: it holds a directive (active or expired) or a manual
 * note. Without one, the rules it writes would be none.
 */
export function memoryHoldsRuleSource(memory: ProjectMemory): boolean {
  return memory.userDirectives.length > 0 || memory.customNotes.some((note) => note.source === 'manual');
}

/** The rules to write for `memory` at time `now`, in memory order, each id once. */
export function collectRules(memory: ProjectMemory | null, now: number): InstructionRule[] {
  if (!memory) return [];
  const rules: InstructionRule[] = [];
  const seen = new Set<string>();
  const add = (id: string, text: string): void => {
    const clean = sanitizeRuleText(text);
    if (clean === '' || seen.has(id)) return;
    seen.add(id);
    rules.push({ id, text: clean });
  };

  for (const directive of memory.userDirectives) {
    if (directive.priority !== 'high' || directive.source !== 'explicit') continue;
    if (!isDirectiveActive(directive, now)) continue;
    const id = directiveId(directive);
    add(RULE_ID.test(id) ? id : `dir-${sha1(directive.directive).slice(0, 8)}`, directive.directive);
  }
  for (const note of memory.customNotes) {
    if (note.source !== 'manual') continue;
    add(`note-${sha1(note.content).slice(0, 8)}`, note.content);
  }
  return rules;
}

/** The block lines for `rules`: one bullet per rule, marked with its id. */
export function renderRuleLines(rules: InstructionRule[]): string[] {
  return rules.map((rule) => `- ${rule.text} <!-- omc:${rule.id} -->`);
}

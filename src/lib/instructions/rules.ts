/**
 * The rules an instruction file carries: the high-priority explicit directives that are still active and
 * the notes a person wrote by hand. Learned notes stay out, because the file is committed and shared.
 */

import { createHash } from 'crypto';
import { redactTokens } from '../../notifications/redact.js';
import { directiveId, isDirectiveActive } from '../../hooks/project-memory/directive-lifecycle.js';
import type { ProjectMemory } from '../../hooks/project-memory/types.js';
import { PRIVATE_KEY_BLOCK } from './file.js';
import { maskCredentialShapesExceptBearer } from '../../../scripts/lib/credential-shapes.mjs';

export interface InstructionRule {
  /** Stable id: the directive id, or a hash of the note text. */
  id: string;
  /** One line of text with secrets masked. */
  text: string;
}

// The GitHub rules of redactTokens stop at the first `_` or `-` of a token: the part of it that they leave after their mask.
const UNMASKED_TAIL = /\b(gh[pos]_|github_pat_)\*{4}[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]{10,})*/g;

// `token=<value>` where the provider mask takes it for a credential, but the value ends before a Markdown delimiter, which must stay.
const TOKEN_PARAMETER = /((?:(?:^|[?;]|&+)(?:\w*_)?|(?<!\w)\w*_)token=[^&\s"'`)\]>]{4,})/i;

/** A token parameter with its value masked. A comparison (`access_token===undefined`) stays; in a URL `?token==x` is a value. */
function maskTokenParameter(text: string): string {
  const comparison = /^(?:&&)?\w*token={2,3}(?!=)/i.exec(text)?.[0];
  if (comparison === undefined) return text.replace(/(token=).+/i, '$1[REDACTED]');
  return comparison + maskCredentialShapesExceptBearer(text.slice(comparison.length));
}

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
function maskRuleSecrets(text: string): string {
  if (PRIVATE_KEY_BLOCK.test(text)) return text;
  return redactTokens(text, { tokenShapedAuthorization: true })
    .replace(UNMASKED_TAIL, '$1****')
    .split(TOKEN_PARAMETER)
    .map((part, i) => (i % 2 === 1 ? maskTokenParameter(part) : maskCredentialShapesExceptBearer(part)))
    .join('');
}

/**
 * One line, without comment delimiters (they would hide or fake a marker), with secrets masked. Delimiters are removed
 * until none is left: one pass would join the pieces of a nested one (`<!<!---->--` becomes `<!--`).
 */
function sanitizeRuleText(text: string): string {
  let stripped = text.replace(/<!--|-->/g, '');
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

/** A block line of an instruction file with its secrets masked as in a rule, for output. */
export function maskRuleLine(line: string): string {
  const bullet = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?/.exec(line)![0];
  return `${bullet}${maskRuleSecrets(line.slice(bullet.length))}`;
}

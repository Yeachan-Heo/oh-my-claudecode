import { detectPaneTrustPromptKind, focusedChoiceAt } from './pane-readiness.js';

/** What the agent's input field holds, read from `capture-pane -e -p` of the visible screen. */
export type PaneInputField =
  | { kind: 'empty'; agent: 'claude' | 'codex'; shell: boolean }
  | { kind: 'text'; agent: 'claude' | 'codex'; shell: boolean; text: string; styled: boolean }
  | { kind: 'unknown' };

/** One character of the capture, with the SGR style it was drawn in. */
interface Cell {
  ch: string;
  faint: boolean;
  inverse: boolean;
  gray: boolean;
}

interface Style {
  faint: boolean;
  inverse: boolean;
  gray: boolean;
}

/** A located field: its rows with the prompt marker and the space after it removed. */
interface Located {
  agent: 'claude' | 'codex';
  shell: boolean;
  rows: Cell[][];
  hasFooter?: boolean;
}

const CLAUDE_PROMPT = /^\s*[❯>!](?:[\s\u00a0]|$)/u;
const RULE = /^\s*[─━]{10,}/u;
// A footer is a row of its own, optionally after other `·`-separated hints; draft text that mentions the keys is not one.
const CLAUDE_CHOICE_FOOTER = /^\s*(?:[^·]*·\s)*(?:esc to cancel|enter to select)(?:\s*·|\s*$)/iu;
// Codex draws continuation rows indented two columns, so only a flush marker
// starts the composer.
const CODEX_PROMPT = /^›(?:\s|$)/u;
// A Codex menu marks its focused choice with the same › as the composer and ends
// with a choice-dialog footer, such as the update picker's "Press enter to
// continue". A numbered draft has no such footer.
const CODEX_FOCUSED_CHOICE = /^›\s*\d+\.\s/u;
const CODEX_SELECTION_FOOTER = /^\s*(?:press enter to (?:continue|confirm)|enter to (?:select|continue)|enter continue|esc to cancel)\b/iu;
// Codex draws a status footer under the composer: the model and working
// directory, then the key hints. A draft can hold blank rows and rows that look
// like a footer, so only a footer block confirmed by a known footer row at the
// bottom of the screen is cut off, and trimming stops at the blank or divider separator.
// A hint ends its row or is followed by a gap or a dot: `esc to interrupt the run` is draft text.
const CODEX_STATUS_HINT = /^\s*(?:←\s+for agents|\?\s+for shortcuts|⌃c quit|esc to interrupt)(?=\s*$|\s{2}|\s+·)/u;
const CODEX_FOOTER = /^\s*(?:(?:←\s+for agents|\?\s+for shortcuts|⌃c quit|esc to interrupt)(?=\s*$|\s{2}|\s+·)|(?:GPT-|gpt-).*·|.*\s·\s(?:\/|~|<|[A-Za-z]:[\\/]))/u;
// The footer's model and effort row, `<model> <effort> · <directory>`, is recognised for any model name, but only with a Codex
// effort level after the name, so a two-word row such as `Run tests · ~/work` is not taken for a footer. A status segment such
// as `80% left` may sit between the effort and the directory. A GPT row is also recognised by its name.
const CODEX_FOOTER_ANCHOR = /^\s*(?:(?:←\s+for agents|\?\s+for shortcuts|⌃c quit|esc to interrupt)(?=\s*$|\s{2}|\s+·)|(?:GPT-|gpt-).*·|\S+\s+(?:none|minimal|low|medium|high|xhigh|default)\s·\s(?:[^·]*·\s)*(?:\/|~|<|[A-Za-z]:[\\/]))/u;
// Codex closes the composer with a divider drawn flush left. A draft row is indented, so a flush divider is never draft text.
const CODEX_DIVIDER = /^[─━]{10,}/u;
const CODEX_MAX_LINES = 6;

export function readPaneInputField(captured: string): PaneInputField {
  const rows = parseRows(captured);
  const claude = locateClaudeField(rows);
  if (claude === 'unknown') return { kind: 'unknown' };
  // A Codex composer counts only below the Claude field's bottom divider; above it, the › row is transcript or draft text.
  const codex = locateCodexField(rows, claude === undefined ? undefined : lastRuleRow(rows));
  const located = codex ?? claude;
  if (located === undefined || located === 'unknown') return { kind: 'unknown' };
  const text = located.rows
    .map(row => visibleCells(row).map(cell => cell.ch).join('').trimEnd())
    .join('\n')
    .trim();
  const { agent, shell } = located;
  // A bare › row with no footer is as likely a shell prompt as a live composer.
  if (text === '' && agent === 'codex' && !located.hasFooter) return { kind: 'unknown' };
  if (text === '') return { kind: 'empty', agent, shell };
  return { kind: 'text', agent, shell, text, styled: captured.includes('\x1b') };
}

/** True when the field is text and `message`, with all whitespace removed, is inside it. */
export function inputFieldHolds(field: PaneInputField, message: string): boolean {
  const wanted = squeeze(message);
  return field.kind === 'text' && wanted !== '' && squeeze(field.text).includes(wanted);
}

/** True when the field is text and, with all whitespace removed, equals `message`. */
export function inputFieldIsExactly(field: PaneInputField, message: string): boolean {
  const wanted = squeeze(message);
  return field.kind === 'text' && wanted !== '' && squeeze(field.text) === wanted;
}

function squeeze(text: string): string {
  return text.replace(/\s+/gu, '');
}

function parseRows(captured: string): Cell[][] {
  const rows: Cell[][] = [[]];
  const style: Style = { faint: false, inverse: false, gray: false };
  const chars = Array.from(captured);
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i];
    if (ch === '\x1b') {
      i = skipEscape(chars, i, style);
      continue;
    }
    if (ch === '\n') rows.push([]);
    else if (ch !== '\r') rows[rows.length - 1].push({ ch, ...style });
    i += 1;
  }
  return rows;
}

/** Applies the sequence that starts at `start` and returns the index after it. */
function skipEscape(chars: string[], start: number, style: Style): number {
  const next = chars[start + 1];
  if (next === undefined) return chars.length;
  if (next === '[') {
    let end = start + 2;
    while (end < chars.length && !/[@-~]/u.test(chars[end])) end += 1;
    if (end >= chars.length) return chars.length;
    if (chars[end] === 'm') applySgr(style, chars.slice(start + 2, end).join(''));
    return end + 1;
  }
  if (next === ']') {
    let end = start + 2;
    while (end < chars.length && chars[end] !== '\x07' && !(chars[end] === '\x1b' && chars[end + 1] === '\\')) end += 1;
    if (end >= chars.length) return chars.length;
    return chars[end] === '\x07' ? end + 1 : end + 2;
  }
  // Charset designations such as ESC ( B take one more character.
  return '()*+'.includes(next) ? start + 3 : start + 2;
}

/** Applies one SGR sequence. `;` separates parameters and `:` groups a parameter's subparameters. */
function applySgr(style: Style, params: string): void {
  const groups = params.split(';');
  for (let k = 0; k < groups.length; k += 1) {
    const parts = groups[k].split(':');
    const code = parts[0] === '' ? 0 : Number(parts[0]);
    if (code === 0) {
      style.faint = false;
      style.inverse = false;
      style.gray = false;
    } else if (code === 2) style.faint = true;
    else if (code === 22) style.faint = false;
    else if (code === 7) style.inverse = true;
    else if (code === 27) style.inverse = false;
    else if (code === 90) style.gray = true;
    else if (code === 39 || (code >= 30 && code <= 37) || (code >= 91 && code <= 97)) style.gray = false;
    else if (code === 38 || code === 48 || code === 58) {
      // Extended colour: 5;n or 2;r;g;b, or the colon forms 38:5:n and 38:2:[colour-space]:r:g:b.
      // 48 (background) and 58 (underline colour) are skipped whole and never make text grey.
      // Keep subparameter groups whole so typography such as 4:2 is not read as faint.
      const colon = parts.length > 1;
      const mode = colon ? parts[1] : groups[k + 1];
      if (mode === '5') {
        const index = Number(colon ? parts[2] : groups[k + 2]);
        if (code === 38) style.gray = index === 8 || (index >= 238 && index <= 250);
        if (!colon) k += 2;
      } else if (mode === '2') {
        // The colour-space slot is present in a colon form with six parts (empty or not), and absent with five.
        const at = colon ? (parts.length >= 6 ? 3 : 2) : k + 2;
        const values = colon ? parts : groups;
        if (code === 38) style.gray = isGrey(Number(values[at]), Number(values[at + 1]), Number(values[at + 2]));
        if (!colon) k = at + 2;
      }
    }
  }
}

function isGrey(r: number, g: number, b: number): boolean {
  const high = Math.max(r, g, b);
  return high - Math.min(r, g, b) <= 12 && high >= 60 && high <= 190;
}

function plainText(row: Cell[]): string {
  return row.map(cell => cell.ch).join('');
}

function locateClaudeField(rows: Cell[][]): Located | 'unknown' | undefined {
  const lines = rows.map(plainText);
  for (let prompt = lines.length - 1; prompt >= 1; prompt -= 1) {
    if (!CLAUDE_PROMPT.test(lines[prompt]) || !RULE.test(lines[prompt - 1])) continue;
    // This row may itself be a quoted line below a divider in the draft of a prompt further up.
    if (lines.slice(1, prompt).some((line, index) => CLAUDE_PROMPT.test(line) && RULE.test(lines[index]))) return 'unknown';
    if (isInCodexDraft(lines, prompt - 1)) return 'unknown';
    // A draft can hold divider rows too: the field ends at the last one on the screen
    // that is not a row of a lower Codex draft. Without a lower divider the capture
    // ended before the field was closed; do not let the Codex fallback claim a draft row.
    const bottom = lastRuleRow(rows);
    if (bottom <= prompt) return 'unknown';
    if (lines.slice(bottom + 1).some(line => CLAUDE_CHOICE_FOOTER.test(line))) return 'unknown';
    const marker = markerIndex(rows[prompt]);
    return {
      agent: 'claude',
      shell: rows[prompt][marker].ch === '!',
      rows: [afterMarker(rows[prompt], marker), ...rows.slice(prompt + 1, bottom)],
    };
  }
  return undefined;
}

/** Whether the divider at `rule` can be a row of a Codex draft: every row from it up to a flush › is blank or indented as a continuation. */
function isInCodexDraft(lines: string[], rule: number): boolean {
  for (let row = rule; row >= 0; row -= 1) {
    if (CODEX_PROMPT.test(lines[row])) return true;
    if (lines[row].trim() !== '' && !/^\s{2}/u.test(lines[row])) return false;
  }
  return false;
}

function locateCodexField(rows: Cell[][], claudeBottom: number | undefined): Located | 'unknown' | undefined {
  const lines = rows.map(plainText);
  const prompt = lines.findLastIndex(line => CODEX_PROMPT.test(line));
  if (claudeBottom !== undefined && prompt <= claudeBottom) return undefined;
  // A trust dialog, hooks review or resume picker marks its focused choice with
  // the same › as the composer, so those menu rows are never input text.
  if (detectPaneTrustPromptKind(lines.join('\n'), 'codex') !== null) return 'unknown';
  if (prompt < 0) return undefined;
  // A non-trust selection menu, such as the update picker, also marks its
  // focused choice with ›; its dialog footer confirms it is not a draft. A
  // numbered draft with a footer-shaped row is text unless the choice has its options.
  if (CODEX_FOCUSED_CHOICE.test(lines[prompt]) && focusedChoiceAt(lines, prompt)
    && lines.slice(prompt + 1).some(line => CODEX_SELECTION_FOOTER.test(line))) return 'unknown';
  const boundary = codexContentEnd(lines, prompt);
  if (boundary === 'unknown') return 'unknown';
  if (boundary.end - prompt - 1 > CODEX_MAX_LINES) return 'unknown';
  // Codex indents every further row of a draft. A flush row below the prompt is output, so the › row is an earlier request
  // and the capture ended before the live input box.
  if (lines.slice(prompt + 1, boundary.end).some(line => line.trim() !== '' && !/^\s{2}/u.test(line))) return 'unknown';
  return {
    agent: 'codex',
    shell: false,
    hasFooter: boundary.footer,
    rows: [afterMarker(rows[prompt], markerIndex(rows[prompt])), ...rows.slice(prompt + 1, boundary.end)],
  };
}

/** Index of the last divider row outside a Codex draft, which is the bottom line of a Claude field. */
function lastRuleRow(rows: Cell[][]): number {
  const lines = rows.map(plainText);
  return lines.findLastIndex((line, index) => RULE.test(line) && !isInCodexDraft(lines, index));
}

/** A blank row or the composer's flush divider: neither is draft text, and both separate the draft from the footer. */
function isSeparatorRow(line: string): boolean {
  return line.trim() === '' || CODEX_DIVIDER.test(line);
}

/** Index where the Codex draft ends, after cutting a confirmed footer block. */
function codexContentEnd(lines: string[], prompt: number): { end: number; footer: boolean } | 'unknown' {
  let bottom = lines.length - 1;
  while (bottom > prompt && lines[bottom].trim() === '') bottom -= 1;
  if (bottom <= prompt) return { end: prompt + 1, footer: false };
  if (!CODEX_FOOTER.test(lines[bottom])) return { end: bottom + 1, footer: false };
  let top = bottom;
  let anchored = false;
  while (top > prompt && CODEX_FOOTER.test(lines[top])) {
    if (CODEX_FOOTER_ANCHOR.test(lines[top])) anchored = true;
    top -= 1;
  }
  // A footer-shaped row without a known footer row may be draft text.
  if (!anchored) return 'unknown';
  const footerStart = top + 1;
  // Without a separator row, the top row of the footer block could be the
  // last draft row, even when it is shaped like a footer anchor. Only a single
  // status hint cannot be draft text.
  if (footerStart > prompt && !isSeparatorRow(lines[footerStart - 1])
    && (bottom !== footerStart || !CODEX_STATUS_HINT.test(lines[footerStart]))) {
    return 'unknown';
  }
  let end = footerStart;
  while (end > prompt + 1 && isSeparatorRow(lines[end - 1])) end -= 1;
  return { end, footer: true };
}

/** Index of the first non-blank cell, which is the prompt marker of a matched row. */
function markerIndex(row: Cell[]): number {
  return row.findIndex(cell => cell.ch.trim() !== '');
}

/** The cells after the prompt marker and one space following it. */
function afterMarker(row: Cell[], marker: number): Cell[] {
  const rest = row.slice(marker + 1);
  return rest.length > 0 && /\s/u.test(rest[0].ch) ? rest.slice(1) : rest;
}

/** Drops placeholder text: faint or grey cells, and an inverse cursor cell in front of one. */
function visibleCells(row: Cell[]): Cell[] {
  return row.filter((cell, index) => {
    if (isHint(cell)) return false;
    if (!cell.inverse) return true;
    const next = row.slice(index + 1).find(other => other.ch.trim() !== '');
    return next === undefined || !isHint(next);
  });
}

function isHint(cell: Cell): boolean {
  return cell.faint || cell.gray;
}

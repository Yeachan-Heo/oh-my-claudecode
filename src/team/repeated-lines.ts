// Which parts of a changed line show, when they occur again elsewhere, that a worker repeats earlier work.

const COMMON_WORDS = new Set((
  'begin break case catch const continue default do done elif else end endif err error esac exit export false fi finally for from if import in let loop new nil '
  + 'none null pass return strict super switch then this throw true try undefined use var void while yield'
).split(' '));

/**
 * Whether an equal line elsewhere shows repeated work. Lines such as `}`, `return null;` or `} catch (error) {` are the same in unrelated work.
 * Without a name, a number of several digits beside other words still says something, and so does a long line of only signs.
 */
function isTellingLine(line: string): boolean {
  const words = line.match(/[\p{L}\p{N}_$]+/gu) ?? [];
  const names = words.filter((word) => !/^\d+$/.test(word));
  if (names.length === 0) return words.length > 0 || line.length >= 8;
  return names.some((word) => !COMMON_WORDS.has(word.toLowerCase())) || words.some((word) => /^\d{2,}$/.test(word));
}

/** A text in quotes, or a comment that has something before it. */
const TEXT_OR_COMMENT = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|(?<=\S)\s*\/\*.{0,500}?\*\/|(?<=\S)\s+(?:\/\/|# ).*$/g;

/**
 * A line without what differs between formats of the same JSON or code: spaces next to signs, a comma or semicolon at its end, the kind of
 * quotes, and quotes around a name. A comment behind something is left out too.
 */
const withoutFormat = (line: string): string => line.replace(TEXT_OR_COMMENT, (_all, text?: string) => text ?? '').replace(/\s+/g, ' ')
  .replace(/ ?([^\p{L}\p{N}_$ ]) ?/gu, '$1').replace(/\\?["'`]/g, '"').replace(/"([\p{L}_$][\p{L}\p{N}_$]*)":/gu, '$1:')
  .replace(/,(?=[)\]}])/g, '').replace(/[,;]$/, '');

/** A text in quotes, or a sign that other formats can have at the edge of a line. */
const SIGNS = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|[()[\]{};,]/g;

/** A longer text before the options of a call is not compared. */
const CALL_LENGTH = 200;

/**
 * The entries and statements between braces inside the brackets of a line, such as the options of a call, each with the name of the call and
 * what it has before the brace.
 */
function partsInBrackets(line: string): Array<{ part: string; call: string }> {
  const parts: Array<{ part: string; call: string }> = [];
  const open: Array<{ sign: string; start: number; inBrackets: boolean; call: string }> = [];
  /** What the call has up to this sign, or nothing if that is no call or too long. */
  const callAt = (index: number): string => {
    const last = open[open.length - 1];
    if (line[index] === '(') {
      const name = /[\p{L}\p{N}_$.]+ ?$/u.exec(line.slice(Math.max(0, index - CALL_LENGTH), index));
      if (name) return `${name[0]}(`;
    }
    if (!last?.call || last.call.length + index - last.start > CALL_LENGTH) return '';
    return `${last.call}${line.slice(last.start, index + 1)}`;
  };
  for (const { 0: sign, index } of line.matchAll(SIGNS)) {
    const last = open[open.length - 1];
    if (sign === '(' || sign === '[' || sign === '{') {
      open.push({ sign, start: index + 1, inBrackets: last !== undefined && (last.inBrackets || last.sign !== '{'), call: callAt(index) });
      continue;
    }
    if (sign.length > 1 || !last) continue;
    if (last.sign === '{' && last.inBrackets) {
      const part = line.slice(last.start, index).trim();
      // A name alone is in unrelated work too.
      if (/^[\p{L}\p{N}_$"'`[(]/u.test(part) && /[^\p{L}\p{N}_$\s]/u.test(part)) parts.push({ part, call: last.call });
      last.start = index + 1;
    }
    if (sign === ')' || sign === ']' || sign === '}') open.pop();
  }
  return parts;
}

/** The parts of a line of code that other formats have on lines of their own: statements, heads of blocks and entries of an object. */
function statementsOf(line: string): string[] {
  const parts: string[] = [];
  if (/^(?:import|export)\b.*\bfrom\b/.test(line)) return parts;
  let [start, brackets, braces] = [0, 0, 0];
  const cut = (end: number, isEntry = false): void => {
    const part = line.slice(start, end).replace(/^[}\s]+/, '').trim();
    // A name alone, as in an import, is in unrelated work too.
    if (/^[\p{L}\p{N}_$"'`[(]/u.test(part) && (!isEntry || /[^\p{L}\p{N}_$,\s]/u.test(part))) parts.push(part);
    start = end;
  };
  for (const { 0: sign, index } of line.matchAll(SIGNS)) {
    if (sign === '(' || sign === '[') brackets += 1;
    else if (sign === ')' || sign === ']') brackets = Math.max(0, brackets - 1);
    // What is inside brackets, such as the head of a loop or the options of a call, belongs to its statement.
    else if (brackets > 0 || sign.length > 1) continue;
    else if (sign === '{') {
      braces += 1;
      cut(index + 1);
    } else if (sign === '}') {
      braces = Math.max(0, braces - 1);
      cut(index, true);
    } else if (sign === ';') cut(index + 1);
    else if (braces > 0) cut(index + 1, true);
  }
  if (start > 0) cut(line.length);
  return parts;
}

/** So many words in a row, equal inside two different lines, are repeated work. */
const WORDS_IN_A_ROW = 8;

/** How many more round and square brackets a line opens than it closes. */
function opens(line: string): number {
  let count = 0;
  for (const [sign] of line.matchAll(SIGNS)) count += sign === '(' || sign === '[' ? 1 : sign === ')' || sign === ']' ? -1 : 0;
  return count;
}

/** A call over more lines is not read as one: its lines and their parts are compared. */
const LINES_OF_A_CALL = 30;

/**
 * What changed lines that follow each other show of repeated work. Equal parts of the `earlier` and the `new` work show it. One side can have
 * the options of a call on lines of their own and the other one in a single line. Such an option shows repeated work only beside a whole line
 * or in the same call, because many calls have an equal one, such as `{ recursive: true }`.
 */
export function* changedPartsOf(lines: string[], side: 'earlier' | 'new'): Generator<string> {
  const step = side === 'earlier' ? 4 : 1;
  const counts = lines.map(opens);
  for (const [i, line] of lines.entries()) {
    if (isTellingLine(line)) {
      const plain = withoutFormat(line);
      yield plain;
      yield `${side} line ${plain}`;
      yield* partsInLine(line, step);
    }
    for (const { part, call } of partsInBrackets(line)) {
      if (!isTellingLine(part)) continue;
      const plain = withoutFormat(part);
      yield `${side === 'earlier' ? 'new' : 'earlier'} line ${plain}`;
      if (call) yield `call ${withoutFormat(call)} ${plain}`;
    }
    let left = counts[i]!;
    if (left <= 0) continue;
    for (let end = i + 1; end < lines.length && end < i + LINES_OF_A_CALL; end += 1) {
      left += counts[end]!;
      if (left > 0) continue;
      const whole = lines.slice(i, end + 1).join(' ');
      if (isTellingLine(whole)) {
        yield withoutFormat(whole);
        yield* partsInLine(whole, step);
      }
      break;
    }
  }
}

/**
 * What the JSON of a telling line has on separate lines when it is written over several, and runs of words of a long line, so an edit
 * inside one line does not hide the rest of it. A run starts at every `step`th word. Compare parts with step 1 to those of a larger step.
 */
function* partsInLine(line: string, step: number): Generator<string> {
  if (/^[[{].*[\]}],?$/.test(line)) {
    let formatted: string | undefined;
    try {
      formatted = JSON.stringify(JSON.parse(line.replace(/,$/, '')), null, 1);
    } catch {
      // It is not JSON.
    }
    if (formatted !== undefined) {
      for (const part of formatted.split('\n')) {
        if (isTellingLine(part.trim())) yield withoutFormat(part.trim());
      }
      return;
    }
  }
  for (const part of statementsOf(line)) if (isTellingLine(part)) yield withoutFormat(part);
  const words = line.match(/[\p{L}\p{N}_$]+/gu) ?? [];
  for (let i = 0; i + WORDS_IN_A_ROW <= words.length; i += step) {
    const run = words.slice(i, i + WORDS_IN_A_ROW).join(' ');
    if (isTellingLine(run)) yield `words ${run}`;
  }
}

/** The object ID of an empty file, in SHA-1 and in SHA-256 repositories. */
export const EMPTY_BLOBS: ReadonlySet<string> = new Set([
  'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
]);

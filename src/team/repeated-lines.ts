// Which parts of a changed line show, when they occur again elsewhere, that a worker repeats earlier work.

const COMMON_WORDS = new Set((
  'begin break case catch const continue default do done elif else end endif err error esac exit export false fi finally for if in let loop new nil '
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

/** A line without a comma at its end and spaces next to signs, which differ between formats of the same JSON or code. */
const withoutFormat = (line: string): string => line.replace(/\s+/g, ' ').replace(/ ?([^\p{L}\p{N}_$ ]) ?/gu, '$1').replace(/,$/, '');

/** So many words in a row, equal inside two different lines, are repeated work. */
const WORDS_IN_A_ROW = 8;

/**
 * The line itself, what its JSON has on separate lines when it is written over several, and runs of words of a long line, so an edit
 * inside one line does not hide the rest of it. A run starts at every `step`th word. Compare parts with step 1 to those of a larger step.
 */
export function* linePartsToCompare(line: string, step: number): Generator<string> {
  if (!isTellingLine(line)) return;
  yield withoutFormat(line);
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

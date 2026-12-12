/**
 * The check of a text against the Jev API key: whether it holds part of the key, and the placeholder that stands for a text
 * that does. The status, the doctor, the shadow log, the script channel and the compaction hook all check through these two
 * functions, so a key fragment is withheld the same way on every path. No imports and no Node APIs: the Claude Code hooks
 * module hooks/jev-compaction.mjs imports this file too, and a hooks module may import only plain files of its plugin.
 */

/**
 * The placeholder candidates, in order of preference. A text that holds part of the API key is replaced by the first candidate
 * that holds no part of that key (withheldText). The candidates use different characters.
 */
const WITHHELD_CANDIDATES = ['[withheld]', '***'];

/**
 * What a text that holds part of the API key shows in place of it: the first candidate that holds no part of the key, or the
 * empty text when none does. The empty text is reachable only when the threshold of holdsPartOfKey changes: at 8 characters, a
 * key that holds '***' is shorter than 8 characters, and no such key holds '[withheld]', so one candidate is always free.
 */
export function withheldText(apiKey) {
  return WITHHELD_CANDIDATES.find((candidate) => !holdsPartOfKey(candidate, apiKey)) ?? '';
}

/**
 * Whether `text` holds part of the API key: a run of 8 of its characters, with white space and control characters removed
 * first, so a key split by them is still found. A key shorter than 8 characters is held only as a whole word: its characters
 * in order, with white space and control characters allowed between any two of them, the word boundaries checked on `text` as
 * it is, so a key split by white space is held wherever it stands in the line. A blank key holds nothing.
 */
export function holdsPartOfKey(text, apiKey) {
  const key = (apiKey ?? '').replace(/[\s\p{Cc}]+/gu, '');
  if (key === '') return false;
  if (key.length < 8) {
    // The characters of the key in order, with white space and control characters allowed between any two of them, so 'ok model'
    // printed as 'ok   model', or 'x ab c', is held. The word boundaries are checked on the text as it is, not on the text with
    // its white space removed, so a word that merely contains the key is shown.
    const pattern = Array.from(key, (char) => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\p{Cc}]*');
    return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, 'u').test(text);
  }
  const squeezed = text.replace(/[\s\p{Cc}]+/gu, '');
  const size = Math.min(8, key.length);
  for (let start = 0; start + size <= key.length; start += 1) {
    if (squeezed.includes(key.slice(start, start + size))) return true;
  }
  return false;
}

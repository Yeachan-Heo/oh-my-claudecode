// Compares the lines that two changes add, to judge whether the worker's own work is an edited form of a dropped change.
import { areWordless, KEYWORDS, type Place } from './line-history.js';

/**
 * Whether the worker changed what the dropped commits had changed. Lines right next to each other are not the same place,
 * unless the commits had more lines there: what the worker has there can be an edit of a line which they had added.
 */
export function samePlace(mine: Place, theirs: Place): boolean {
  if (mine.start < theirs.end && theirs.start < mine.end) return true;
  const touches = mine.start <= theirs.end && theirs.start <= mine.end;
  const grows = (place: Place): boolean => place.added > place.end - place.start;
  return touches && (theirs.start === theirs.end || (grows(mine) && grows(theirs)));
}

export const wordsOf = (text: string): Set<string> => new Set(text.match(/[\p{L}\p{N}_$]+/gu));

/** What stands before a name that is a number or quoted text, such as a JSON property, instead of before a value. */
const NAME_START = /(?:^(?:-\s*)*|[{,]\s*|\bcase\s+)$/;

/**
 * The line without its numbers, quoted texts, and switches such as `true` or `off` that are the whole value of a setting: what is
 * left of `const limit = 100;` when only the value may differ. Signs, a leading
 * point and an exponent belong to the number, as in `-250`, `.5` and `1e-5`. A quoted property name stays, because `"timeout": 3` and
 * `"retries": 3` are different settings. A backslash escapes the next character, unless the text would then have no end, as in `'C:\'`. `return true;` stays too, because such lines are common in unrelated work.
 */
const withoutValues = (line: string): string => line.replace(
  /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|"[^"]*"|'[^']*'|`[^`]*`|(?<![\p{L}\p{N}_$])[-+]?\.?\d[\p{L}\p{N}_.]*(?:(?<=[\d.]e)[-+]\d+)?|(?<=[:=]\s*)(?:true|false|yes|no|on|off|null)(?=\s*(?:[,;)}\]#]|\/[/*]|$)))(\s*:)?/giu,
  (text: string, _value: string, colon: string | undefined, at: number) => (
    colon === undefined ? '#' : NAME_START.test(line.slice(0, at)) ? text : `#${colon}`
  ),
);

/** The names in a line, in order, without its comments, numbers and quoted texts: `limit` for `const limit = 100; // max`. */
const namesOf = (line: string): string[] => Array.from(new Set(line
  .replace(/"[^"]*"|'[^']*'|`[^`]*`/g, ' ').replace(/\/\*.*?\*\/|\/\/.*$|\s#\s.*$/g, ' ')
  .match(/[\p{L}\p{N}_$]+/gu))).filter((word) => !/^\d/.test(word) && !KEYWORDS.has(word));

/**
 * The lines that `theirs` adds and `mine` has in an edited form. Lines that share a word and differ only in a value are one,
 * such as `timeout: 100` and `timeout: 250`. So is one that still names the same things, the first one first,
 * such as `const limit = 250; // max`. Otherwise more than half of the words must be the same, and one of them must not be
 * in the leader's file, which can have common words such as `const` too. Equal lines are not edited.
 */
export function editedLinesOf(mine: Place, theirs: Place, known: Set<string>): string[] {
  const added = ({ text }: Place): string[] => Array.from(text.matchAll(/^\+(.*)$/gm), ([, line]) => line!.trim());
  const lines = added(mine);
  const own = new Set(lines);
  const dropped = added(theirs).filter((line) => !own.has(line));
  if (dropped.length === 0) return [];
  // Looked up by word, name and value, because comparing each pair takes too long for a large rewrite. The shared-word test
  // only depends on a line's words, so lines with the same words share one entry. Buckets of common tokens (`const`) are
  // avoided: the value test uses the union of words for a value, and the shared-word test starts from its rarer side.
  const byWord = new Map<string, number[]>();
  const wordSets: Array<Set<string>> = [];
  const wordSetIds = new Map<string, number>();
  const byName = new Map<string, number[]>();
  const ownNames: Array<Set<string>> = [];
  const ownFirst: Array<string | undefined> = [];
  const valueWords = new Map<string, Set<string>>();
  for (const [index, line] of Array.from(own).entries()) {
    const words = wordsOf(line);
    const key = Array.from(words).sort().join('\0');
    let id = wordSetIds.get(key);
    if (id === undefined) {
      id = wordSets.length;
      wordSets.push(words);
      wordSetIds.set(key, id);
      for (const word of words) {
        const others = byWord.get(word);
        if (others) others.push(id);
        else byWord.set(word, [id]);
      }
    }
    const lineNames = namesOf(line);
    const names = new Set(lineNames);
    ownNames.push(names);
    ownFirst.push(lineNames[0]);
    for (const name of names) {
      const others = byName.get(name);
      if (others) others.push(index);
      else byName.set(name, [index]);
    }
    const value = withoutValues(line);
    let valueSet = valueWords.get(value);
    if (!valueSet) {
      valueSet = new Set();
      valueWords.set(value, valueSet);
    }
    for (const word of words) valueSet.add(word);
  }
  const seen = new Int32Array(wordSets.length);
  let stamp = 0;
  const bucketSize = (word: string): number => byWord.get(word)?.length ?? 0;
  const totalBucketSize = (buckets: number[][]): number => buckets.reduce((total, bucket) => total + bucket.length, 0);
  return dropped.filter((line) => {
    // A line still names the same things if it has all the names, the first one first: a new line only uses it, as `size = limit`.
    const names = namesOf(line);
    if (names.length > 0) {
      let rarest: number[] | undefined;
      for (const name of names) {
        const bucket = byName.get(name) ?? [];
        if (rarest === undefined || bucket.length < rarest.length) rarest = bucket;
        if (bucket.length === 0) break;
      }
      if (rarest?.some((index) => ownFirst[index] === names[0] && names.every((name) => ownNames[index]!.has(name)))) return true;
    }
    const words = wordsOf(line);
    const value = withoutValues(line);
    const valueSet = valueWords.get(value);
    if (valueSet && Array.from(words).some((word) => valueSet.has(word))) return true;
    const newWords = Array.from(words).filter((word) => !known.has(word));
    if (newWords.length === 0) return false;
    // More than half of a line's words must be shared, so every match shares one of the rarest words: at most
    // ceil(words.size / 2) words can be missed. A match also has to share one of the words the leader does not have.
    const needed = Math.floor(words.size / 2) + 1;
    const rare = Array.from(words).sort((a, b) => bucketSize(a) - bucketSize(b)).slice(0, words.size - needed + 1);
    const newBuckets = newWords.map((word) => byWord.get(word) ?? []);
    const rareBuckets = rare.map((word) => byWord.get(word) ?? []);
    const fromNew = totalBucketSize(newBuckets) <= totalBucketSize(rareBuckets);
    const buckets = fromNew ? newBuckets : rareBuckets;
    const required = fromNew ? rare : newWords;
    stamp += 1;
    for (const bucket of buckets) {
      for (const id of bucket) {
        if (seen[id] === stamp) continue;
        seen[id] = stamp;
        const candidate = wordSets[id]!;
        if (!required.some((word) => candidate.has(word))) continue;
        let shared = 0;
        for (const word of words) if (candidate.has(word)) shared += 1;
        if (shared >= needed) return true;
      }
    }
    return false;
  });
}

const addedTo = ({ text }: Place): string[] => Array.from(text.matchAll(/^\+(.*)$/gm), ([, line]) => line!.trim());

/** Whether both add binary content, but not the same: it has no lines to compare. */
export function editsBinary(mine: Place, theirs: Place): boolean {
  const [own, dropped] = [mine, theirs].map((place) => addedTo(place).join('\n').trim()) as [string, string];
  return own !== dropped && own.includes('\0') && dropped.includes('\0');
}

/** The lines of `theirs` if both add only signs such as `=====`, but not the same: they have no words to compare. */
export function wordlessEditsOf(mine: Place, theirs: Place): string[] {
  const [own, dropped] = [mine, theirs].map((place) => addedTo(place).filter((line) => line !== '')) as [string[], string[]];
  return areWordless(own) && areWordless(dropped) && own.join('\n') !== dropped.join('\n') ? dropped : [];
}

/**
 * Whether `theirs` adds a line of only spaces, and `mine` has one with other spaces: they are content in a YAML block, for example. A
 * line without any space does not count on either side, because the worker's own blank lines look the same.
 */
export function editsSpaces(mine: Place, theirs: Place): boolean {
  const added = ({ text }: Place): string[] => Array.from(text.matchAll(/^\+(.*)$/gm), ([, line]) => line!);
  const [own, dropped] = [added(mine), added(theirs)];
  const spaces = (line: string): boolean => /^\s+$/.test(line);
  return dropped.some(spaces)
    && own.some((line) => spaces(line) && !dropped.includes(line));
}

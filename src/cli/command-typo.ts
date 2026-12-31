/**
 * Typo suggestions for the first word of `omc <word>`, which otherwise starts a Claude session with that word as the prompt.
 */

const WORD = /^[A-Za-z][A-Za-z0-9-]*$/;

/**
 * Optimal string alignment distance: insert, delete, substitute one character, or swap two adjacent characters, each for 1.
 */
export function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = [];
  for (let i = 0; i < rows; i++) {
    const row: number[] = [];
    for (let j = 0; j < cols; j++) {
      row.push(i === 0 ? j : j === 0 ? i : 0);
    }
    d.push(row);
  }

  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, d[i - 2][j - 2] + 1);
      }
      d[i][j] = best;
    }
  }
  return d[rows - 1][cols - 1];
}

/**
 * Returns the command name that `args` (a single word) is a typo of, or null when `args` is not a single word that is close to one of `names`.
 * Threshold: distance 1 for words up to 5 characters, 2 from 6 characters. Ties go to the smaller distance, then to the alphabetically first name.
 * A word that is `un` followed by a name is the opposite command (uninstall, install), not a typo of it.
 */
export function suggestCommand(args: readonly string[], names: readonly string[]): string | null {
  if (args.length !== 1) return null;
  const word = args[0];
  if (!WORD.test(word)) return null;

  const typed = word.toLowerCase();
  const threshold = typed.length <= 5 ? 1 : 2;

  let bestName: string | null = null;
  let bestKey = '';
  let bestDistance = Infinity;
  for (const name of names) {
    const key = name.toLowerCase();
    if (typed === `un${key}`) continue;
    const distance = editDistance(typed, key);
    if (distance > threshold) continue;
    if (distance < bestDistance || (distance === bestDistance && key < bestKey)) {
      bestName = name;
      bestKey = key;
      bestDistance = distance;
    }
  }
  return bestName;
}

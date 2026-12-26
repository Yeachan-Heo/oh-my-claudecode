/**
 * Shared helpers of the command filters. `groupByDirectory` and `formatDirectoryGroups` group a listing by directory (`find`):
 * a path is split at its last slash, and a name with no directory is in `./`. `dropProgressLines` drops the progress and
 * header lines of a test or install run, and only where no program output follows them.
 */

import { isErrorOrSummary } from '../tool-output-compress.mjs';

/** Splits a path into its directory (`.` for none) and its name. */
export function splitPath(path) {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? { dir: '.', name: path } : { dir: path.slice(0, slash), name: path.slice(slash + 1) };
}

/** Map from directory to the names in it, in input order. */
export function groupByDirectory(paths) {
  const groups = new Map();
  for (const path of paths) {
    const { dir, name } = splitPath(path);
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push(name);
  }
  return groups;
}

/** One line per directory: `dir/: name name`. The root is written `./`. */
export function formatDirectoryGroups(groups) {
  return [...groups].map(([dir, names]) => `${dir === '.' ? './' : `${dir}/`}: ${names.join(' ')}`);
}

/**
 * Drops the lines that match `noise`: progress lines and the header of a passing file or package. A line is dropped only when
 * the next non-blank line is the end of the text, or matches `noise` or `structure` (the next line of the run's own structure).
 * A line followed by anything else starts program output and stays, and so does a line for which `isProtected(index)` is true.
 * An error or summary line always stays.
 */
export function dropProgressLines(text, noise, structure = null, isProtected = () => false) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!isProtected(i) && !isErrorOrSummary(line) && noise.test(line)) {
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === '') j++;
      const next = lines[j];
      if (next === undefined || noise.test(next) || (structure !== null && structure.test(next))) continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

// A name with a space cannot be told apart in a grouped line (`dir/: a b`), so such a listing passes unchanged.
function findList(text) {
  const other = [];
  const paths = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    if (line.startsWith('find:')) other.push(line);
    else paths.push(line);
  }
  if (paths.length === 0 || paths.some((path) => /\s/.test(path))) return text;
  return [...other, ...formatDirectoryGroups(groupByDirectory(paths))].join('\n');
}

export const GROUPED_FILTERS = [
  {
    id: 'find',
    match: /^find(\s|$)/,
    refuse: /\s-(exec|execdir|ls|printf|fprintf|print0)(\s|$)/,
    apply: findList,
    fixtures: [{ file: 'find.txt', command: 'find src -name "*.ts"' }],
  },
];

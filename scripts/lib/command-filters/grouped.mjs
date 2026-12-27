/**
 * Grouping for the command filters: a listing is grouped by directory, the `find` and `ls -l` listings use it. A path is
 * split at its last slash; a name with no directory is in `./`.
 */

const LS_LONG = /^([-dlcbps])[rwxsStT-]{9}[.+@]?\s+\d+\s+\S+\s+\S+\s+(\d+)\s+((?:[A-Za-z]{3}\s+\d+\s+\S+)|(?:\d{4}-\d{2}-\d{2}\s+\S+))\s+(.+)$/;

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

function findList(text) {
  const other = [];
  const paths = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    if (line.startsWith('find:')) other.push(line);
    else paths.push(line);
  }
  if (paths.length === 0) return text;
  return [...other, ...formatDirectoryGroups(groupByDirectory(paths))].join('\n');
}

// Owner, group, links and permissions go; the type letter, the size, the date and the name stay.
function lsLong(text) {
  const out = [];
  let entries = 0;
  for (const line of text.split('\n')) {
    if (/^total \d+$/.test(line)) continue;
    const match = LS_LONG.exec(line);
    if (match) {
      out.push(`${match[1]} ${match[2]} ${match[3]} ${match[4]}`);
      entries++;
    } else {
      out.push(line);
    }
  }
  return entries === 0 ? text : out.join('\n');
}

export const GROUPED_FILTERS = [
  {
    id: 'find',
    match: /^find(\s|$)/,
    refuse: /\s-(exec|execdir|ls|printf|fprintf|print0)(\s|$)/,
    apply: findList,
    fixtures: [{ file: 'find.txt', command: 'find src -name "*.ts"' }],
  },
  {
    id: 'ls-l',
    match: /^ls(\s+-[A-Za-z]*l[A-Za-z]*)+(\s|$)/,
    apply: lsLong,
    fixtures: [{ file: 'ls-l.txt', command: 'ls -la src' }],
  },
];

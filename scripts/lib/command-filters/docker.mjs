/**
 * Container, cluster and make output. A fixed-width table keeps the named columns, in the order given, with each cell
 * trimmed and the cells joined by two spaces. The list of commands follows the rtk table (Apache-2.0, docs/guide/
 * resources/what-rtk-covers.md); the code is written here. `make` drops the directory-change lines.
 */

const MAKE_NOISE = /^make(\[\d+\])?: (Entering|Leaving) directory /;

// The header names each column by its start position. Returns the input unchanged when no wanted column is in it.
function selectColumns(text, wanted) {
  const lines = text.split('\n');
  const starts = [...(lines[0] ?? '').matchAll(/\S+(?: \S+)*/g)].map((match) => ({ name: match[0], at: match.index }));
  const picked = wanted.map((name) => starts.findIndex((column) => column.name === name)).filter((index) => index >= 0);
  if (picked.length === 0) return text;
  const row = (line) =>
    picked
      .map((index) => {
        const end = index + 1 < starts.length ? starts[index + 1].at : undefined;
        return line.slice(starts[index].at, end).trim();
      })
      .join('  ')
      .trimEnd();
  const out = [row(lines[0])];
  for (const line of lines.slice(1)) {
    if (line.trim() !== '') out.push(row(line));
  }
  return out.join('\n');
}

const table = (wanted) => (text) => selectColumns(text, wanted);

const KUBECTL_POD_COLUMNS = 'NAME READY STATUS RESTARTS AGE';

// Only the default pod table is cut. A namespaced, wide or other-kind table, and output of several tables (a blank line
// between them), passes unchanged: the cut would drop the namespace, the IP or the port.
function kubectlGet(text) {
  const lines = text.replace(/\n+$/, '').split('\n');
  const columns = [...(lines[0] ?? '').matchAll(/\S+(?: \S+)*/g)].map((match) => match[0]).join(' ');
  if (columns !== KUBECTL_POD_COLUMNS || lines.some((line) => line.trim() === '')) return text;
  return selectColumns(text, ['NAME', 'READY', 'STATUS', 'RESTARTS']);
}

export const DOCKER_FILTERS = [
  {
    id: 'docker-ps',
    match: /^docker ps(\s|$)/,
    apply: table(['NAMES', 'IMAGE', 'STATUS', 'PORTS']),
    fixtures: [{ file: 'docker-ps.txt', command: 'docker ps' }],
  },
  {
    id: 'docker-images',
    match: /^docker images(\s|$)/,
    apply: table(['REPOSITORY', 'TAG', 'SIZE']),
    fixtures: [{ file: 'docker-images.txt', command: 'docker images' }],
  },
  {
    id: 'kubectl-get',
    match: /^kubectl get(\s|$)/,
    apply: kubectlGet,
    fixtures: [{ file: 'kubectl-get.txt', command: 'kubectl get pods -n web' }],
  },
  {
    id: 'make',
    match: /^make(\s|$)/,
    apply: (text) => text.split('\n').filter((line) => !MAKE_NOISE.test(line)).join('\n'),
    fixtures: [{ file: 'make.txt', command: 'make test' }],
  },
];

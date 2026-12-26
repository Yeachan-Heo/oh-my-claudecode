/**
 * pytest output. The platform, cachedir, rootdir, plugin and collection lines, the progress lines and the session header go,
 * and only before the first section (`=== FAILURES ===`, `=== short test summary info ===`, and so on): a line of captured
 * output inside a section stays. The list of commands follows the rtk table (Apache-2.0, docs/guide/resources/
 * what-rtk-covers.md); the code is written here.
 */

import { dropProgressLines } from './grouped.mjs';

const SESSION = /^=+ test session starts =+$/;
const SECTION = /^=+ .+ =+$/;
const PYTEST_NOISE = /^(?:=+ test session starts =+$|platform |cachedir: |rootdir: |configfile: |plugins: |collected \d+ items?|\S+\s+[.FEsxX]+\s*(?:\[\s*\d+%\])?$|[.FEsxX]+\s+\[\s*\d+%\]$)/;
const PYTEST_NEXT = /^(?:=+ |platform |cachedir: |rootdir: |configfile: |plugins: |collected \d|\S+\s+[.FEsxX]+\s*(?:\[\s*\d+%\])?$)/;

function cutPytest(text) {
  let inBody = false;
  const body = text.split('\n').map((line) => {
    if (!SESSION.test(line) && SECTION.test(line)) inBody = true;
    return inBody;
  });
  return dropProgressLines(text, PYTEST_NOISE, PYTEST_NEXT, (i) => body[i]);
}

export const PYTHON_FILTERS = [
  {
    id: 'pytest',
    match: /^(python3?\s+-m\s+)?pytest(\s|$)/,
    apply: cutPytest,
    fixtures: [{ file: 'pytest.txt', command: 'pytest -q' }],
  },
];

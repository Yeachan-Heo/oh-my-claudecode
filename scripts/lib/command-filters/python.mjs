/**
 * pytest output. The header, the dot progress lines and the collection line go; the failures, the short summary and the
 * result line stay. The list of commands follows the rtk table (Apache-2.0, docs/guide/resources/what-rtk-covers.md);
 * the code is written here.
 */

import { isErrorOrSummary } from '../tool-output-compress.mjs';

const PYTEST_NOISE = [
  /^=+ test session starts =+$/,
  /^(platform |cachedir: |rootdir: |configfile: |plugins: )/,
  /^collected \d+ items?/,
  /^\S+\s+[.FEsxX]+\s*(\[\s*\d+%\])?$/,
  /^[.FEsxX]+\s+\[\s*\d+%\]$/,
];

// A run of blank lines left by a dropped line shrinks to one blank line; a leading blank line goes.
function cutPytest(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!isErrorOrSummary(line) && PYTEST_NOISE.some((pattern) => pattern.test(line))) continue;
    if (line.trim() === '' && (out.length === 0 || out[out.length - 1].trim() === '')) continue;
    out.push(line);
  }
  return out.join('\n');
}

export const PYTHON_FILTERS = [
  {
    id: 'pytest',
    match: /^(python3?\s+-m\s+)?pytest(\s|$)/,
    apply: cutPytest,
    fixtures: [{ file: 'pytest.txt', command: 'pytest -q' }],
  },
];

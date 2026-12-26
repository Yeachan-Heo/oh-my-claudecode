/**
 * Cargo output (test, build, check, clippy). The progress lines, the `... ok` lines and the running-count line go; the
 * failures, the panics, the warnings, the errors and the result lines stay as they are. The list of commands follows the
 * rtk table (Apache-2.0, docs/guide/resources/what-rtk-covers.md); the code is written here.
 */

import { isErrorOrSummary } from '../tool-output-compress.mjs';

const PROGRESS = /^\s*(Compiling|Checking|Documenting|Downloaded|Downloading|Locking|Adding|Updating|Blocking|Finished|Fresh|Running|Doc-tests)\b/;
const PASSED_TEST = /\.\.\. ok$/;
const RUNNING_COUNT = /^running \d+ tests?$/;

// A failure block (`failures:` or `---- name stdout ----`) keeps every line up to its `test result:` line, so a panic or an
// assertion text that starts like a progress line stays.
const FAILURE_START = /^(failures:|---- .* stdout ----)$/;
const RESULT_LINE = /^test result:/;

function cutCargo(text) {
  const out = [];
  let failing = false;
  for (const line of text.split('\n')) {
    if (FAILURE_START.test(line)) failing = true;
    else if (RESULT_LINE.test(line)) failing = false;
    if (!failing && !isErrorOrSummary(line) && (PROGRESS.test(line) || PASSED_TEST.test(line) || RUNNING_COUNT.test(line))) continue;
    out.push(line);
  }
  return out.join('\n');
}

export const CARGO_FILTERS = [
  {
    id: 'cargo',
    match: /^cargo (test|build|check|clippy)(\s|$)/,
    apply: cutCargo,
    fixtures: [
      { file: 'cargo-test.txt', command: 'cargo test -p omc-core' },
      { file: 'cargo-build.txt', command: 'cargo build' },
    ],
  },
];

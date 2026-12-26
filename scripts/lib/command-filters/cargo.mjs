/**
 * Cargo output (test, build, check, clippy). The indented progress lines, the `... ok` lines and the running-count line go,
 * and only where no program output follows them. A failure block (`failures:` or `---- name stdout ----`) up to its
 * `test result:` line passes unchanged. The list of commands follows the rtk table (Apache-2.0, docs/guide/resources/
 * what-rtk-covers.md); the code is written here.
 */

import { dropProgressLines } from './grouped.mjs';

// Cargo indents its progress lines; a program line with the same word and no indent is output.
const CARGO_PROGRESS = /^\s{3,}(?:(?:Compiling|Checking|Documenting|Downloaded|Downloading|Adding|Removing)\s+\S+\s+v\d|(?:Locking|Updating|Blocking|Finished|Fresh|Running|Doc-tests)\s)/;
const CARGO_NOISE = new RegExp(`${CARGO_PROGRESS.source}|^(?:test )?\\S.* \\.\\.\\. ok$|^running \\d+ tests?$`);
const CARGO_NEXT = /^(?:(?:test )?\S.* \.\.\. |running \d|test result:|failures:|---- |warning|error|\s{3,}(?:Compiling|Checking|Documenting|Downloaded|Downloading|Adding|Removing|Locking|Updating|Blocking|Finished|Fresh|Running|Doc-tests)\s)/;

// A failure block keeps every line up to its `test result:` line, so a panic or an assertion text that starts like a
// progress line stays.
const FAILURE_START = /^(failures:|---- .* stdout ----)$/;
const RESULT_LINE = /^test result:/;

function cutCargo(text) {
  const failing = [];
  let inFailure = false;
  for (const line of text.split('\n')) {
    if (FAILURE_START.test(line)) inFailure = true;
    else if (RESULT_LINE.test(line)) inFailure = false;
    failing.push(inFailure);
  }
  return dropProgressLines(text, CARGO_NOISE, CARGO_NEXT, (i) => failing[i]);
}

export const CARGO_FILTERS = [
  {
    id: 'cargo',
    defaultOn: true,
    match: /^cargo (test|build|check|clippy)(\s|$)/,
    apply: cutCargo,
    fixtures: [
      { file: 'cargo-test.txt', command: 'cargo test -p omc-core' },
      { file: 'cargo-build.txt', command: 'cargo build' },
    ],
  },
];

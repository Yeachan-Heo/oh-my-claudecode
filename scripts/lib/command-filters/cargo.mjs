/**
 * Cargo output (test, build, check, clippy). The progress lines, the `... ok` lines and the running-count line go; the
 * failures, the panics, the warnings, the errors and the result lines stay as they are. The list of commands follows the
 * rtk table (Apache-2.0, docs/guide/resources/what-rtk-covers.md); the code is written here.
 */

const PROGRESS = /^\s*(Compiling|Checking|Documenting|Downloaded|Downloading|Locking|Adding|Updating|Blocking|Finished|Fresh|Running|Doc-tests)\b/;
const PASSED_TEST = /\.\.\. ok$/;
const RUNNING_COUNT = /^running \d+ tests?$/;

function cutCargo(text) {
  return text
    .split('\n')
    .filter((line) => !PROGRESS.test(line) && !PASSED_TEST.test(line) && !RUNNING_COUNT.test(line))
    .join('\n');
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

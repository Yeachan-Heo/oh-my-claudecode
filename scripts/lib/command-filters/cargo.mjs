/**
 * Cargo output (test, build, check, clippy). Progress lines go where no test block is open. Inside a block, which runs from
 * `running N tests` to its `test result:` line, only the `test <name> ... ok` lines go. A failure block (`failures:` or
 * `---- name stdout ----`) up to its `test result:` line passes unchanged. A command with `--nocapture`, `--no-capture` or `--show-output`
 * gets no filter, because its program output sits among the test lines. Output whose blocks do not pair up passes
 * unchanged. The list of commands follows the rtk table (Apache-2.0, docs/guide/resources/what-rtk-covers.md); the code is
 * written here.
 */

// Cargo right-aligns the verb in a 12-column field: `   Compiling core v0.1.0`, `    Finished ...`, `     Running ...`.
const PROGRESS_VERBS = new Set([
  'Compiling', 'Checking', 'Documenting', 'Downloaded', 'Downloading', 'Adding', 'Removing', 'Locking', 'Updating',
  'Blocking', 'Finished', 'Fresh', 'Running', 'Doc-tests',
]);
const RUNNING_COUNT = /^running \d+ tests?$/;
const TEST_OK = /^test .+ \.\.\. ok$/;
const RESULT_LINE = /^test result:/;

// A failure block keeps every line up to its `test result:` line, so a panic or an assertion text that starts like a
// progress line stays.
const FAILURE_START = /^(failures:|---- .* stdout ----)$/;

function isProgressLine(line) {
  const m = /^( *)(\S+) /.exec(line);
  return m !== null && m[1].length + m[2].length === 12 && PROGRESS_VERBS.has(m[2]);
}

function cutCargo(text) {
  const lines = text.split('\n');
  // Pass one marks the lines of each block. A `running` line before the block closes, a `test result:` line with no block
  // open, or a block that never closes is a structure that is not recognized: the text passes unchanged.
  const inBlock = new Array(lines.length).fill(false);
  let open = -1;
  for (let i = 0; i < lines.length; i++) {
    if (RUNNING_COUNT.test(lines[i])) {
      if (open >= 0) return text;
      open = i;
    } else if (RESULT_LINE.test(lines[i])) {
      if (open < 0) return text;
      inBlock.fill(true, open, i + 1);
      open = -1;
    }
  }
  if (open >= 0) return text;

  const out = [];
  let inFailure = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FAILURE_START.test(line)) inFailure = true;
    else if (RESULT_LINE.test(line)) inFailure = false;
    const drop = !inFailure && (inBlock[i] ? TEST_OK.test(line) : isProgressLine(line));
    if (!drop) out.push(line);
  }
  return out.join('\n');
}

export const CARGO_FILTERS = [
  {
    id: 'cargo',
    match: /^cargo (test|build|check|clippy)(\s|$)/,
    refuse: /\s--(nocapture|no-capture|show-output)(\s|$)/,
    // The only lines cutCargo removes are progress lines outside a block and `test <name> ... ok` lines inside one. Outside a
    // block a `test ... ok` line is never removed, and inside one a progress-shaped line is kept, so this union is exact for
    // the lines the guard can see as missing.
    isOwnLine: (line) => isProgressLine(line) || TEST_OK.test(line),
    apply: cutCargo,
    fixtures: [
      { file: 'cargo-test.txt', command: 'cargo test -p omc-core' },
      { file: 'cargo-build.txt', command: 'cargo build' },
    ],
  },
];

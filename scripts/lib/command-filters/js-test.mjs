/**
 * JavaScript and Go test runners and npm/pnpm install. The passing-test lines and the progress lines go; the failures
 * and the summaries stay. The list of commands follows the rtk table (Apache-2.0, docs/guide/resources/
 * what-rtk-covers.md); the code is written here.
 */

const JS_PASS = /^\s*(✓|✔|√|PASS\s)/;
const GO_NOISE = /^(=== (RUN|PAUSE|CONT)\s|\s*--- PASS|PASS$|ok\s|\?\s)/;
const PKG_PROGRESS = /^(Progress: |npm (http|timing) )/;

const dropLines = (text, drop) => text.split('\n').filter((line) => !drop.test(line)).join('\n');

export const JS_FILTERS = [
  {
    id: 'js-test',
    match: /^(npx\s+|pnpm\s+exec\s+|pnpm\s+)?(jest|vitest)(\s|$)/,
    apply: (text) => dropLines(text, JS_PASS),
    fixtures: [{ file: 'js-test.txt', command: 'npx vitest run' }],
  },
  {
    id: 'go-test',
    match: /^go test(\s|$)/,
    apply: (text) => dropLines(text, GO_NOISE),
    fixtures: [{ file: 'go-test.txt', command: 'go test ./...' }],
  },
  {
    id: 'pkg-install',
    match: /^(npm|pnpm) (install|i)(\s|$)/,
    apply: (text) => dropLines(text, PKG_PROGRESS),
    fixtures: [{ file: 'pkg-install.txt', command: 'pnpm install' }],
  },
];

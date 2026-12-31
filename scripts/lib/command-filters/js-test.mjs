/**
 * JavaScript and Go test runners and npm/pnpm install. The progress lines and the header lines of a passing file or package
 * go, and only where no program output follows them (dropProgressLines); the failures and the summaries stay. The list of
 * commands follows the rtk table (Apache-2.0, docs/guide/resources/what-rtk-covers.md); the code is written here.
 */

import { dropProgressLines } from './grouped.mjs';

// A passing file line of the default reporter (`✓ src/a.test.ts (3 tests) 12ms`) or a Jest `PASS src/a.test.ts` line.
const JS_PASS = /^\s*(?:[✓✔√]\s+\S+\s+\(\d+ tests?\b[^)]*\)|PASS\s+\S+)/;
const JS_SUMMARY = /^\s*(?:Test Files|Tests|Test Suites|Snapshots|Start at|Duration|Time)\b/;
// An ok line with a coverage figure (go test -cover without -v) carries the result of its package, so it stays.
const GO_NOISE = /^(?:=== (?:RUN|PAUSE|CONT)\s|\s*--- PASS|PASS$|ok\s(?!.*coverage:)|\?\s)/;
const GO_NEXT = /^(?:=== |--- |PASS$|ok\s|\?\s)/;
const PKG_PROGRESS = /^(?:Progress: |npm (?:http|timing) )/;
const PKG_NEXT = /^(?:added \d|up to date|removed \d|changed \d|found \d|audited |npm (?:http|timing) )/;

// Only go test is in the default set. Measured on public Actions logs (docs/HOOKS.md): vitest and jest cut nothing or
// reached 2 projects, npm install reached 1 project and cut nothing, so they run only with OMC_COMPRESS_OUTPUT=1.
export const JS_FILTERS = [
  {
    id: 'js-test',
    match: /^(npx\s+|pnpm\s+exec\s+|pnpm\s+)?(jest|vitest)(\s|$)/,
    apply: (text) => dropProgressLines(text, JS_PASS, JS_SUMMARY),
    fixtures: [{ file: 'js-test.txt', command: 'npx vitest run' }],
  },
  {
    id: 'go-test',
    defaultOn: true,
    match: /^go test(\s|$)/,
    apply: (text) => dropProgressLines(text, GO_NOISE, GO_NEXT),
    fixtures: [{ file: 'go-test.txt', command: 'go test ./...' }],
  },
  {
    id: 'pkg-install',
    match: /^(npm|pnpm) (install|i)(\s|$)/,
    apply: (text) => dropProgressLines(text, PKG_PROGRESS, PKG_NEXT),
    fixtures: [{ file: 'pkg-install.txt', command: 'pnpm install' }],
  },
];

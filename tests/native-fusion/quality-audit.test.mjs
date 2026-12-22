import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { scanUnslop, validateAgentDocs, validateComments } from '../../scripts/quality-audit.mjs';

const script = fileURLToPath(new URL('../../scripts/quality-audit.mjs', import.meta.url));
const fixture = (name) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8');
const docs = () => JSON.parse(fixture('agent-docs-valid.json'));
const comments = () => JSON.parse(fixture('comments-valid.json'));
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const has = (result, id) => result.issues.some((issue) => issue.id === id);

// These reports are synthetic schema fixtures, not evidence that an audit ran.
test('unslop compliant golden sample has zero false positives', () => {
  assert.deepEqual(scanUnslop(fixture('unslop-compliant.txt')).findings, []);
});

test('unslop flagged golden sample preserves upstream IDs and source locations', () => {
  const result = scanUnslop(fixture('unslop-flagged.txt'));
  assert.deepEqual(result.findings.map(({ ruleId, line, column, match }) => ({ ruleId, line, column, match })), [
    { ruleId: 5, line: 1, column: 1, match: 'Experts believe' },
    { ruleId: 7, line: 2, column: 1, match: 'Additionally' },
    { ruleId: 7, line: 2, column: 29, match: 'pivotal' },
    { ruleId: 8, line: 3, column: 6, match: 'serves as' },
    { ruleId: 9, line: 4, column: 7, match: 'not just a patch, but' },
    { ruleId: 20, line: 5, column: 1, match: 'I hope this helps!' },
    { ruleId: 22, line: 6, column: 1, match: 'Great question!' },
    { ruleId: 23, line: 7, column: 1, match: 'In order to' },
    { ruleId: 31, line: 7, column: 23, match: 'utilize' },
  ]);
  assert.match(result.disclaimer, /human review/i);
  assert.equal(result.semanticAuditComplete, false);
});

test('unslop respects word boundaries, CRLF, escapes and contractions', () => {
  assert.deepEqual(scanUnslop("The reader's delver utilizes a feature.\r\n\"An escaped \\\"delve\\\" example\"\r\n").findings, []);
  assert.deepEqual(scanUnslop('Plain text.\r\nUtilize it.').findings.map(({ ruleId, line, column }) => [ruleId, line, column]), [[31, 2, 1]]);
});

test('unslop ignores code fences, inline code, quotations and URL destinations', () => {
  const text = '````text\n```\nutilize\n````\n[Read it](https://example.invalid/delve) "delve" ‘utilize’ `pivotal`\nUtilize it.';
  assert.deepEqual(scanUnslop(text).findings.map(({ ruleId, line }) => [ruleId, line]), [[31, 6]]);
});

test('unslop rejects non-text input', () => {
  assert.throws(() => scanUnslop(null), /text/i);
});

test('agent-docs accepts complete synthetic enforcement evidence without claiming completion', () => {
  const input = docs();
  const original = JSON.stringify(input);
  const result = validateAgentDocs(input);
  assert.equal(result.ok, true);
  assert.equal(result.semanticAuditComplete, false);
  assert.deepEqual(result.bytes, { before: 80, after: 40 });
  assert.equal(JSON.stringify(input), original);
});

for (const kind of ['enforceable', 'restates', 'guardrail']) {
  test(`agent-docs rejects speculative ${kind} removal`, () => {
    const input = docs();
    input.claims[0].kind = kind;
    delete input.claims[0].enforcement;
    assert.equal(has(validateAgentDocs(input), 'agent-docs.enforcement-required'), true);
  });
}

for (const mutate of [
  (e) => { e.inspected = false; },
  (e) => { e.passing.exitCode = 1; },
  (e) => { e.violation.exitCode = 0; },
  (e) => { e.violation.command = 'some other check'; },
  (e) => { e.passing.output = ''; },
  (e) => { e.violation.description = ''; },
]) {
  test('agent-docs rejects incomplete, failing or unrelated enforcement evidence', () => {
    const input = docs();
    mutate(input.claims[0].enforcement);
    assert.equal(validateAgentDocs(input).ok, false);
  });
}

test('agent-docs conservatively keeps guardrails even with reported checks', () => {
  const input = docs();
  input.claims[0].kind = 'guardrail';
  assert.equal(has(validateAgentDocs(input), 'agent-docs.guardrail-retained'), true);
});

test('agent-docs does not substitute structural validation for blinded ablation', () => {
  const input = docs();
  input.claims[0].kind = 'judgment';
  assert.equal(has(validateAgentDocs(input), 'agent-docs.ablation-required'), true);
});

test('agent-docs rejects out-of-scope claims and duplicate claim IDs', () => {
  const input = docs();
  input.claims[0].path = 'outside.md';
  input.claims[1].id = input.claims[0].id;
  const result = validateAgentDocs(input);
  assert.equal(has(result, 'report.scope'), true);
  assert.equal(has(result, 'report.duplicate'), true);
});

test('comments accepts the keep-list golden report with a comment-only deletion', () => {
  const input = comments();
  const original = JSON.stringify(input);
  assert.equal(validateComments(input).ok, true);
  assert.equal(validateComments(input).deletedComments, 1);
  assert.equal(JSON.stringify(input), original);
});

test('comments rejects application code edits and extra undeclared comment edits', () => {
  const input = comments();
  input.files[0].after = input.files[0].after.replace('() => text', '() => null');
  assert.equal(has(validateComments(input), 'comments.comment-only'), true);
  input.files[0].after = '';
  assert.equal(validateComments(input).ok, false);
});

test('comments requires every original comment to be inventoried exactly once', () => {
  const input = comments();
  input.comments.pop();
  assert.equal(has(validateComments(input), 'comments.inventory'), true);
  input.comments.push(input.comments[0]);
  assert.equal(has(validateComments(input), 'report.duplicate'), true);
});

for (const reason of ['legal', 'public-api', 'external-constraint', 'style-directive', 'issue-link', 'intentional-fail-open']) {
  test(`comments rejects deletion of protected ${reason} comments`, () => {
    const input = comments();
    input.comments[1].reason = reason;
    assert.equal(has(validateComments(input), 'comments.protected'), true);
  });
}

for (const text of [
  '// Copyright Example', '/** The public API contract. */', '// prettier-ignore',
  '// eslint-disable-next-line no-unsafe-call', '// @ts-expect-error unsupported call',
  '// https://example.invalid/issues/1', '// External protocol constraint',
  '// @ts-check', '// biome-ignore lint/suspicious/noExplicitAny',
  '// deno-lint-ignore no-explicit-any', '// tslint:disable-next-line', '/// <reference path="types.d.ts" />',
  '// IMPORTANT: do not remove the retry boundary.', '// sourceMappingURL=module.js.map',
  '// Intentional fail-open: log and continue within this optional step.',
]) {
  test(`comments rejects relabeling a protected comment as narration: ${text}`, () => {
    const input = comments();
    input.files[0].before = input.files[0].before.replace('// Uploads the report.', text);
    input.comments[1].text = text;
    assert.equal(has(validateComments(input), 'comments.protected'), true);
  });
}

test('comments requires scoped actionable flags for our-code surprises', () => {
  const input = comments();
  input.comments[1].reason = 'our-code-surprise';
  assert.equal(has(validateComments(input), 'comments.reshape-required'), true);
  input.flags.push({ path: 'src/upload.js', line: 2, symbol: 'upload', reason: 'Rename the ambiguous upload operation.' });
  assert.equal(validateComments(input).ok, true);
  input.flags[0].path = 'src/outside.js';
  assert.equal(has(validateComments(input), 'report.scope'), true);
});

test('comments rejects unproven keeps, fabricated locations and out-of-scope changes', () => {
  const input = comments();
  input.comments[0].evidence = '';
  assert.equal(has(validateComments(input), 'comments.evidence'), true);
  input.comments[0].line = 99;
  assert.equal(has(validateComments(input), 'comments.inventory'), true);
  input.files[0].path = '../outside.js';
  assert.equal(validateComments(input).ok, false);
});

for (const source of ['const value = `template`;', 'const value = /regex/;', 'const value = <div />;', 'const value = "unterminated;']) {
  test('comments rejects syntax outside its conservative scanner subset', () => {
    const input = comments();
    input.files[0].before += source;
    input.files[0].after += source;
    assert.equal(has(validateComments(input), 'comments.unsupported-syntax'), true);
  });
}

for (const separator of [String.fromCharCode(13), String.fromCharCode(0x2028), String.fromCharCode(0x2029)]) {
  test('comments rejects unsupported line separators that can conceal application code', () => {
    const input = comments();
    input.files[0].before = `// Narration${separator}const value = 1;`;
    input.files[0].after = '';
    input.comments = [{ path: 'src/upload.js', line: 1, text: input.files[0].before, action: 'delete', reason: 'narration', evidence: 'A purported comment.' }];
    assert.equal(has(validateComments(input), 'comments.unsupported-syntax'), true);
  });
}

test('comments preserves CRLF and accepts whole comment deletion at EOF', () => {
  const input = comments();
  input.files[0].before = 'const value = 1;\r\n// Narration';
  input.files[0].after = 'const value = 1;\r\n';
  input.comments = [{ path: 'src/upload.js', line: 2, text: '// Narration', action: 'delete', reason: 'narration', evidence: 'Repeats value.' }];
  assert.equal(validateComments(input).ok, true);
});

for (const prefix of [
  '#!node "\\\n', '--> "\\\n', 'const preceding = 1;\n--> "\\\n',
  '// preceding\n--> "\\\n', '/* preceding */\n--> "\\\n',
  'const preceding = 1;\n \t--> "\\\n', '/* preceding */--> "\\\n',
  'const preceding = 1;\n/* preceding */ --> "\\\n',
]) {
  test(`comments rejects hashbang and Annex-B prefixes: ${JSON.stringify(prefix)}`, () => {
    const input = comments();
    const before = `${prefix}const value = \`"\n// narration\n"\`; // "\nvalue;\n`;
    const after = before.replace('// narration\n', '');
    assert.notEqual(runInNewContext(before), runInNewContext(after), 'deletion changes executable behavior');
    input.scope = ['src/probe.cjs'];
    input.files = [{ path: 'src/probe.cjs', before, after }];
    const line = before.slice(0, before.indexOf('// narration')).split('\n').length;
    input.comments = [{ path: 'src/probe.cjs', line, text: '// narration', action: 'delete', reason: 'narration', evidence: 'Purported narration inside a template literal.' }];
    const result = validateComments(input);
    assert.equal(has(result, 'comments.unsupported-syntax'), true);
    assert.equal(result.ok, false);
    assert.equal(result.next, 'retry-once');
    const cli = spawnSync(process.execPath, [script, '--comments', '-'], { input: JSON.stringify(input), encoding: 'utf8' });
    assert.equal(cli.status, 1, cli.stderr);
    assert.equal(has(JSON.parse(cli.stdout), 'comments.unsupported-syntax'), true);
  });
}

test('comments keeps hashbang and HTML markers literal inside strings or comments', () => {
  const input = comments();
  const before = '// narration\nconst value = "#!node <!-- -->"; /* <!-- --> */\n';
  input.files = [{ path: 'src/upload.js', before, after: before.replace('// narration\n', '') }];
  input.comments = [
    { path: 'src/upload.js', line: 1, text: '// narration', action: 'delete', reason: 'narration', evidence: 'Only narration is removed.' },
    { path: 'src/upload.js', line: 2, text: '/* <!-- --> */', action: 'keep', reason: 'uncertain', evidence: 'Retain literal example for semantic review.' },
  ];
  assert.equal(validateComments(input).ok, true);
});

test('comments supports standalone multiline block deletion without touching string literals', () => {
  const input = comments();
  input.files[0].before = '/* Banner\n * with two lines. */\nconst text = "/* literal */";\n';
  input.files[0].after = 'const text = "/* literal */";\n';
  input.comments = [{ path: 'src/upload.js', line: 1, text: '/* Banner\n * with two lines. */', action: 'delete', reason: 'banner', evidence: 'Presentation, not a constraint.' }];
  assert.equal(validateComments(input).ok, true);
});

test('comments rejects inline deletions instead of risking token or line-break changes', () => {
  const input = comments();
  input.files[0].before = 'const /* narration */ value = 1;\n';
  input.files[0].after = 'const value = 1;\n';
  input.comments = [{ path: 'src/upload.js', line: 1, text: '/* narration */', action: 'delete', reason: 'narration', evidence: 'Restates value.' }];
  assert.equal(has(validateComments(input), 'comments.standalone-only'), true);
});

for (const validate of [validateAgentDocs, validateComments]) {
  test('report validation rejects malformed input and unknown fields', () => {
    for (const invalid of [null, [], {}, { ...docs(), attempt: 0 }, { ...docs(), attempt: 3 }]) {
      assert.throws(() => validate(invalid), /report|attempt|version|scope/i);
    }
    const input = validate === validateAgentDocs ? docs() : comments();
    input.execute = 'never run this';
    assert.throws(() => validate(input), /unknown/i);
  });
  test('report rejection permits one rerun, then fails and reports open without granting approval', () => {
    const input = validate === validateAgentDocs ? docs() : comments();
    input.scope = ['unrelated.md'];
    assert.equal(validate(input).next, 'retry-once');
    input.attempt = 2;
    assert.equal(validate(input).next, 'fail-and-report-open');
    assert.equal(validate(input).ok, false);
  });
}

test('CLI supports help, stdout JSON, stdin and all three modes', () => {
  assert.equal(run('--help').status, 0);
  for (const [mode, input] of [['--unslop', fixture('unslop-compliant.txt')], ['--agent-docs', JSON.stringify(docs())], ['--comments', JSON.stringify(comments())]]) {
    const result = spawnSync(process.execPath, [script, mode, '-'], { input, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).semanticAuditComplete, false);
  }
});

test('CLI returns 1 for candidates and rejected reports, 2 for invalid invocations or input', () => {
  const rejected = docs();
  rejected.claims[0].kind = 'guardrail';
  const result = spawnSync(process.execPath, [script, '--agent-docs', '-'], { input: JSON.stringify(rejected), encoding: 'utf8' });
  assert.equal(result.status, 1);
  const flagged = run('--unslop', fileURLToPath(new URL('fixtures/unslop-flagged.txt', import.meta.url)));
  assert.equal(flagged.status, 1);
  for (const args of [[], ['--unknown'], ['--unslop'], ['--unslop', '--comments', '-'], ['--unslop', '-', 'extra'], ['--unslop', '--help'], ['--unslop', 'missing-file']]) {
    const bad = run(...args);
    assert.equal(bad.status, 2, JSON.stringify(args));
    assert.equal(bad.stdout, '');
  }
  for (const input of ['{', 'null', '{"version":1}']) {
    const bad = spawnSync(process.execPath, [script, '--comments', '-'], { input, encoding: 'utf8' });
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, '');
  }
});

test('CLI never executes report commands or writes the input file', () => {
  const input = docs();
  input.claims[0].enforcement.passing.command = 'exit 99';
  input.claims[0].enforcement.violation.command = 'exit 99';
  const result = spawnSync(process.execPath, [script, '--agent-docs', '-'], { input: JSON.stringify(input), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const path = fileURLToPath(new URL('fixtures/comments-valid.json', import.meta.url));
  const before = readFileSync(path, 'utf8');
  assert.equal(run('--comments', path).status, 0);
  assert.equal(readFileSync(path, 'utf8'), before);
});

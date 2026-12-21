/* global process */
/**
 * Tests for scripts/reviewer-plan.mjs, the script behind the manual pr-reviewers skill.
 *
 * .mjs so vitest picks it up without typechecking the script. The plan tests run the CLI
 * against a temporary git repository. The request tests put a gh stub first on PATH: a
 * stateful script that records each call and answers pr view, pr edit and pr comment from a
 * state file, so the readback after a write sees what that write did.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { compileCodeownersPattern, routeFor } from '../../scripts/reviewer-plan.mjs';

const root = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SCRIPT = join(root, 'scripts', 'reviewer-plan.mjs');
const NODE = process.execPath;
const PR_URL = 'https://github.com/owner/repo/pull/7';
const BOB_EMAIL = 'bob@example.test';
const CAROL_EMAIL = 'carol@example.test';
const RECOMMENDATION_SCHEMA = 'omc.reviewer_recommendation.v0';
const REQUEST_SCHEMA = 'omc.reviewer_request.v0';

const tmp = mkdtempSync(join(tmpdir(), 'reviewer-plan-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const identityPath = join(tmp, 'identity.json');
writeFileSync(identityPath, JSON.stringify({ [BOB_EMAIL]: 'bob' }));

function runScript(args, { enabled = true, env = {} } = {}) {
  const childEnv = { ...process.env, ...env };
  delete childEnv.OMC_PR_REVIEWERS;
  if (enabled) childEnv.OMC_PR_REVIEWERS = '1';
  const result = spawnSync(NODE, [SCRIPT, ...args], { encoding: 'utf8', env: childEnv });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function gitIn(cwd, args, author = { name: 'Bob', email: BOB_EMAIL }) {
  return execFileSync('git', ['-C', cwd, '-c', 'commit.gpgsign=false', ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: author.name,
      GIT_COMMITTER_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_EMAIL: author.email,
    },
  }).trim();
}

// Two commits by bob touch src/a.ts before the base; a third one changes it after the base.
function makeRepo(name, codeowners = 'src/ @alice\n') {
  const repo = join(tmp, name);
  mkdirSync(join(repo, 'src'), { recursive: true });
  gitIn(repo, ['init', '-q']);
  writeFileSync(join(repo, 'CODEOWNERS'), codeowners);
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  gitIn(repo, ['add', 'CODEOWNERS', 'src/a.ts']);
  gitIn(repo, ['commit', '-q', '-m', 'add module']);
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 2;\n');
  gitIn(repo, ['commit', '-q', '-am', 'tune module']);
  const base = gitIn(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 3;\n');
  gitIn(repo, ['commit', '-q', '-am', 'change module']);
  return { repo, base, head: gitIn(repo, ['rev-parse', 'HEAD']) };
}

// Bob adds src/a.ts before the base; carol adds src/new.ts after it, so the change's only
// file has no history before the base and its one commit belongs to the change itself.
function makeOwnCommitRepo() {
  const repo = join(tmp, 'own-commit');
  mkdirSync(join(repo, 'src'), { recursive: true });
  gitIn(repo, ['init', '-q']);
  writeFileSync(join(repo, 'CODEOWNERS'), 'src/ @alice\n');
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  gitIn(repo, ['add', 'CODEOWNERS', 'src/a.ts']);
  gitIn(repo, ['commit', '-q', '-m', 'add module']);
  const base = gitIn(repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'src', 'new.ts'), 'export const b = 1;\n');
  gitIn(repo, ['add', 'src/new.ts']);
  gitIn(repo, ['commit', '-q', '-m', 'add new module'], { name: 'Carol', email: CAROL_EMAIL });
  return { repo, base };
}

describe('CODEOWNERS common subset', () => {
  it.each([
    ['*', 'any/path.ts', true],
    ['**', 'any/path.ts', true],
    ['src/', 'src/a.ts', true],
    ['src/', 'lib/src/a.ts', true],
    ['/docs/guide.md', 'docs/guide.md', true],
    ['/docs/guide.md', 'x/docs/guide.md', false],
    ['src/lib', 'src/lib/a.ts', true],
    ['src/lib', 'src/library/a.ts', false],
  ])('pattern %s on %s matches %s', (pattern, file, expected) => {
    expect(compileCodeownersPattern(pattern)(file)).toBe(expected);
  });

  it.each(['*.ts', 'src/**/a.ts', 'docs/?.md', '[ab].md', '!src/', '/'])('leaves %s unsupported', (pattern) => {
    expect(compileCodeownersPattern(pattern)).toBeNull();
  });
});

describe('maintainer routes', () => {
  const routes = [
    { prefix: '', primary: [], fallback: ['dana'] },
    { prefix: 'src/', primary: ['erin'], fallback: [] },
    { prefix: 'src/a.ts', primary: ['frank'], fallback: [] },
  ];

  it('the most specific route applies, the empty prefix is the repository fallback', () => {
    expect(routeFor(routes, 'src/a.ts').primary).toEqual(['frank']);
    expect(routeFor(routes, 'src/b.ts').primary).toEqual(['erin']);
    expect(routeFor(routes, 'docs/x.md').fallback).toEqual(['dana']);
  });

  it('a prefix matches whole path segments only', () => {
    expect(routeFor([{ prefix: 'src', primary: ['erin'], fallback: [] }], 'srcx/a.ts')).toBeUndefined();
  });
});

describe('reviewer-plan plan', () => {
  let fixture;
  beforeAll(() => {
    fixture = makeRepo('plan');
  });

  function plan(extra = []) {
    const result = runScript(['plan', '--repo-path', fixture.repo, '--base-ref', fixture.base, ...extra]);
    return { ...result, json: result.status === 0 ? JSON.parse(result.stdout) : null };
  }

  it('ranks the CODEOWNERS owner above the path-history contributor', () => {
    const { status, json } = plan(['--identity-map-json', identityPath]);
    expect(status).toBe(0);
    expect(json).toMatchObject({ schema: RECOMMENDATION_SCHEMA, status: 'planned', codeowners_pattern_support: 'common_subset' });
    expect(json.candidates.map((candidate) => candidate.login)).toEqual(['alice', 'bob']);
    expect(json.candidates[0].reasons).toEqual(['repository_codeowners_match']);
    expect(json.candidates[1].reasons).toEqual(['changed_path_git_history']);
  });

  it('drops an excluded reviewer', () => {
    const { json } = plan(['--identity-map-json', identityPath, '--exclude-reviewer', 'alice']);
    expect(json.candidates.map((candidate) => candidate.login)).toEqual(['bob']);
  });

  it('does not recommend a history author without a verified identity, and prints no e-mail', () => {
    const { stdout, json } = plan();
    expect(json.candidates.map((candidate) => candidate.login)).toEqual(['alice']);
    expect(stdout).not.toContain('@example.test');
  });

  it('does not count the commits of the change itself as path history', () => {
    const own = makeOwnCommitRepo();
    const identities = join(tmp, 'identity-carol.json');
    writeFileSync(identities, JSON.stringify({ [BOB_EMAIL]: 'bob', [CAROL_EMAIL]: 'carol' }));
    const result = runScript(['plan', '--repo-path', own.repo, '--base-ref', own.base, '--identity-map-json', identities]);
    expect(result.status).toBe(0);
    const json = JSON.parse(result.stdout);
    expect(json.candidates.map((candidate) => candidate.login)).toEqual(['alice', 'bob']);
    expect(json.candidates[1].reasons).toEqual(['module_git_history']);
  });

  it('adds the declared maintainer of the changed path', () => {
    const maintainers = join(tmp, 'maintainers.json');
    writeFileSync(maintainers, JSON.stringify({ routes: [{ path_prefix: 'src/', primary: ['erin'] }] }));
    const { json } = plan(['--maintainers-json', maintainers]);
    expect(json.candidates.map((candidate) => candidate.login)).toEqual(['alice', 'erin']);
    expect(json.candidates[1].reasons).toEqual(['repository_declared_primary_contact']);
  });

  it('reports an unsupported CODEOWNERS line with its code and skips it', () => {
    const diag = makeRepo('diag', '*.md @carol\nsrc/ @alice\n');
    const result = runScript(['plan', '--repo-path', diag.repo, '--base-ref', diag.base, '--identity-map-json', identityPath]);
    const json = JSON.parse(result.stdout);
    expect(json.diagnostics).toEqual([{ code: 'codeowners_pattern_unsupported', line: 1 }]);
    expect(json.candidates.map((candidate) => candidate.login)).toEqual(['alice', 'bob']);
  });

  it('is off unless OMC_PR_REVIEWERS=1', () => {
    const result = runScript(['plan', '--repo-path', fixture.repo, '--base-ref', fixture.base], { enabled: false });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('OMC_PR_REVIEWERS=1');
  });

  it('rejects a base ref that does not resolve to a commit', () => {
    const result = runScript(['plan', '--repo-path', fixture.repo, '--base-ref', 'no-such-ref']);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
  });

  it('reads CODEOWNERS from the base, and reports a change that edits it', () => {
    const edited = makeRepo('owners-edit');
    writeFileSync(join(edited.repo, 'CODEOWNERS'), '* @friend\n');
    gitIn(edited.repo, ['commit', '-q', '-am', 'give friend the repository']);
    const result = runScript(['plan', '--repo-path', edited.repo, '--base-ref', edited.base, '--identity-map-json', identityPath]);
    const json = JSON.parse(result.stdout);
    expect(json.candidates.map((candidate) => candidate.login)).not.toContain('friend');
    expect(json.candidates[0].login).toBe('alice');
    expect(json.diagnostics).toEqual([{ code: 'codeowners_changed_by_change', path: 'CODEOWNERS' }]);
  });

  it('scores each changed file, so the score grows with the files a reason covers', () => {
    const wide = makeRepo('score');
    writeFileSync(join(wide.repo, 'src', 'b.ts'), 'export const b = 1;\n');
    gitIn(wide.repo, ['add', 'src/b.ts']);
    gitIn(wide.repo, ['commit', '-q', '-m', 'add a second file']);
    const result = runScript(['plan', '--repo-path', wide.repo, '--base-ref', wide.base, '--identity-map-json', identityPath]);
    const json = JSON.parse(result.stdout);
    expect(json.candidates[0]).toMatchObject({ login: 'alice', score: 2000 });
    expect(json.candidates[1]).toMatchObject({
      login: 'bob',
      score: 15,
      reasons: ['changed_path_git_history', 'module_git_history'],
    });
  });

  it('caps the ranked files and reports the cut', () => {
    const many = makeRepo('many');
    for (let index = 0; index < 301; index += 1) writeFileSync(join(many.repo, 'src', `f${index}.ts`), `export const f${index} = 1;\n`);
    gitIn(many.repo, ['add', 'src']);
    gitIn(many.repo, ['commit', '-q', '-m', 'add 301 files']);
    const result = runScript(['plan', '--repo-path', many.repo, '--base-ref', many.base]);
    const json = JSON.parse(result.stdout);
    expect(json.diagnostics).toContainEqual({ code: 'changed_files_truncated', ranked: 300, changed: 302 });
  }, 120000);
});

// gh stub: a stateful script that logs each call and answers pr view, pr edit and pr comment
// from a state file. GH_STUB_EDIT_STDERR makes pr edit fail with that stderr text; GH_STUB_NO_RECORD
// makes pr edit succeed without recording the request; GH_STUB_COMMENT_FAIL makes pr comment fail.
const GH_STUB = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const { GH_STUB_LOG, GH_STUB_STATE, GH_STUB_EDIT_STDERR, GH_STUB_NO_RECORD, GH_STUB_COMMENT_FAIL } = process.env;
const args = process.argv.slice(2);
appendFileSync(GH_STUB_LOG, JSON.stringify(args) + '\\n');
const state = JSON.parse(readFileSync(GH_STUB_STATE, 'utf8'));
const save = () => writeFileSync(GH_STUB_STATE, JSON.stringify(state));
const [group, verb] = args;
if (group === 'pr' && verb === 'view') {
  process.stdout.write(JSON.stringify(state.view));
} else if (group === 'pr' && verb === 'edit') {
  if (GH_STUB_EDIT_STDERR) {
    process.stderr.write(GH_STUB_EDIT_STDERR + '\\n');
    process.exit(1);
  }
  if (!GH_STUB_NO_RECORD) state.view.reviewRequests.push({ login: args[args.indexOf('--add-reviewer') + 1] });
  save();
} else if (group === 'pr' && verb === 'comment') {
  if (GH_STUB_COMMENT_FAIL) {
    process.stderr.write('HTTP 500: comment failed\\n');
    process.exit(1);
  }
  state.view.comments.push({ body: args[args.indexOf('--body') + 1] });
  save();
} else {
  process.stderr.write('unexpected gh call\\n');
  process.exit(2);
}
`;

// The request tests use a POSIX shell wrapper as the gh binary.
const posixOnly = process.platform === 'win32' ? describe.skip : describe;

posixOnly('reviewer-plan request with a gh stub', () => {
  const binDir = join(tmp, 'bin');
  const statePath = join(tmp, 'gh-state.json');
  const logPath = join(tmp, 'gh-calls.log');
  let fixture;

  beforeAll(() => {
    fixture = makeRepo('request');
    mkdirSync(binDir);
    const stub = join(tmp, 'gh-stub.mjs');
    writeFileSync(stub, GH_STUB);
    const gh = join(binDir, 'gh');
    writeFileSync(gh, `#!/bin/sh\nexec "${NODE}" "${stub}" "$@"\n`);
    chmodSync(gh, 0o755);
  });

  function resetGh({ author = 'erin', reviewRequests = [], reviews = [], comments = [], headRefOid = fixture.head } = {}) {
    const view = { author: { login: author }, headRefOid, reviewRequests, reviews, comments };
    writeFileSync(statePath, JSON.stringify({ view }));
    writeFileSync(logPath, '');
  }

  function ghCalls() {
    return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  function writesOf(calls) {
    return calls.filter(([group, verb]) => group === 'pr' && (verb === 'edit' || verb === 'comment'));
  }

  function ghEnv({ editStderr = '', noRecord = false, commentFails = false } = {}) {
    return {
      PATH: `${binDir}${delimiter}${process.env.PATH}`,
      GH_STUB_LOG: logPath,
      GH_STUB_STATE: statePath,
      GH_STUB_EDIT_STDERR: editStderr,
      GH_STUB_NO_RECORD: noRecord ? '1' : '',
      GH_STUB_COMMENT_FAIL: commentFails ? '1' : '',
    };
  }

  function request({ execute = false, editStderr = '', noRecord = false, commentFails = false, exclude = [] } = {}) {
    const args = ['request', '--pr', PR_URL, '--repo-path', fixture.repo, '--base-ref', fixture.base, '--identity-map-json', identityPath];
    for (const login of exclude) args.push('--exclude-reviewer', login);
    if (execute) args.push('--execute');
    const result = runScript(args, { env: ghEnv({ editStderr, noRecord, commentFails }) });
    return { ...result, json: result.stdout ? JSON.parse(result.stdout) : null };
  }

  it('previews the top candidate without any write', () => {
    resetGh();
    const { status, json } = request();
    expect(status).toBe(0);
    expect(json).toMatchObject({ schema: REQUEST_SCHEMA, status: 'preview', pr: PR_URL, reviewer: 'alice' });
    expect(writesOf(ghCalls())).toEqual([]);
  });

  it('requests the top candidate and verifies the request on readback', () => {
    resetGh();
    const { status, json } = request({ execute: true });
    expect(status).toBe(0);
    expect(json).toMatchObject({ status: 'requested_verified', reviewer: 'alice' });
    expect(writesOf(ghCalls())).toEqual([['pr', 'edit', PR_URL, '--add-reviewer', 'alice']]);
  });

  it('writes nothing on a second run once a reviewer is requested', () => {
    resetGh();
    request({ execute: true });
    writeFileSync(logPath, '');
    const { status, json } = request({ execute: true });
    expect(status).toBe(0);
    expect(json.status).toBe('already_requested');
    expect(writesOf(ghCalls())).toEqual([]);
  });

  it('comments with a mention only after a confirmed 403 and verifies the comment', () => {
    resetGh();
    const { status, json } = request({ execute: true, editStderr: 'HTTP 403: Resource not accessible by integration' });
    expect(status).toBe(0);
    expect(json).toMatchObject({ status: 'commented_verified', reviewer: 'alice' });
    const writes = writesOf(ghCalls());
    expect(writes.map(([, verb]) => verb)).toEqual(['edit', 'comment']);
    const comment = writes[1];
    expect(comment.slice(0, 3)).toEqual(['pr', 'comment', PR_URL]);
    expect(comment[comment.indexOf('--body') + 1]).toContain('@alice');
  });

  it('treats the visible fallback comment as the request already made', () => {
    resetGh();
    request({ execute: true, editStderr: 'HTTP 404: Not Found' });
    writeFileSync(logPath, '');
    const { json } = request({ execute: true, editStderr: 'HTTP 404: Not Found' });
    expect(json.status).toBe('already_requested');
    expect(writesOf(ghCalls())).toEqual([]);
  });

  it('does not comment after a network error', () => {
    resetGh();
    const { status, json } = request({ execute: true, editStderr: 'error connecting to api.github.com: dial tcp: i/o timeout' });
    expect(status).toBe(1);
    expect(json.status).toBe('request_failed');
    expect(writesOf(ghCalls()).map(([, verb]) => verb)).toEqual(['edit']);
  });

  it('never recommends the pull request author', () => {
    resetGh({ author: 'alice' });
    const { json } = request();
    expect(json).toMatchObject({ status: 'preview', reviewer: 'bob' });
  });

  it('counts a reviewer already requested by a person as coverage', () => {
    resetGh({ reviewRequests: [{ login: 'carol' }] });
    const { json } = request({ execute: true });
    expect(json.status).toBe('already_requested');
    expect(writesOf(ghCalls())).toEqual([]);
  });

  it('is off unless OMC_PR_REVIEWERS=1, and calls no gh', () => {
    resetGh();
    const result = runScript(
      ['request', '--pr', PR_URL, '--repo-path', fixture.repo, '--base-ref', fixture.base, '--execute'],
      { enabled: false, env: ghEnv() },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('OMC_PR_REVIEWERS=1');
    expect(ghCalls()).toEqual([]);
  });

  it('refuses when the checkout is not the head of the pull request, and writes nothing', () => {
    resetGh({ headRefOid: '0'.repeat(40) });
    const { status, json } = request({ execute: true });
    expect(status).toBe(1);
    expect(json).toMatchObject({ status: 'head_mismatch', pr: PR_URL });
    expect(writesOf(ghCalls())).toEqual([]);
  });

  it('a human comment that names a reviewer is not a request made', () => {
    resetGh({ comments: [{ body: '@alice thanks for the review of the first draft' }] });
    const { status, json } = request({ execute: true, editStderr: 'HTTP 403: Resource not accessible by integration' });
    expect(status).toBe(0);
    expect(json).toMatchObject({ status: 'commented_verified', reviewer: 'alice' });
  });

  it('a write that succeeds but is not visible on readback is request_unverified', () => {
    resetGh();
    const { status, json } = request({ execute: true, noRecord: true });
    expect(status).toBe(1);
    expect(json).toMatchObject({ status: 'request_unverified', reviewer: 'alice' });
  });

  it('a failed fallback comment is request_failed', () => {
    resetGh();
    const { status, json } = request({ execute: true, editStderr: 'HTTP 403: Resource not accessible by integration', commentFails: true });
    expect(status).toBe(1);
    expect(json.status).toBe('request_failed');
    expect(writesOf(ghCalls()).map(([, verb]) => verb)).toEqual(['edit', 'comment']);
  });

  it('a 403 from a rate limit is not a permission refusal: no comment', () => {
    resetGh();
    const { status, json } = request({ execute: true, editStderr: 'HTTP 403: You have exceeded a secondary rate limit' });
    expect(status).toBe(1);
    expect(json.status).toBe('request_failed');
    expect(writesOf(ghCalls()).map(([, verb]) => verb)).toEqual(['edit']);
  });

  it('a requested team counts as coverage', () => {
    resetGh({ reviewRequests: [{ name: 'core-team' }] });
    const { json } = request({ execute: true });
    expect(json.status).toBe('already_requested');
    expect(writesOf(ghCalls())).toEqual([]);
  });

  it('a review by a person counts as coverage, a bot review does not', () => {
    resetGh({ reviews: [{ author: { login: 'carol' } }] });
    expect(request({ execute: true }).json.status).toBe('already_requested');
    resetGh({ reviews: [{ author: { login: 'github-actions[bot]' } }] });
    expect(request().json).toMatchObject({ status: 'preview', reviewer: 'alice' });
  });

  it('with the top candidate excluded, the request takes the next one', () => {
    resetGh();
    const { json } = request({ exclude: ['alice'] });
    expect(json).toMatchObject({ status: 'preview', reviewer: 'bob' });
  });
});

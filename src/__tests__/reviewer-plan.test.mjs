/* global process */
/**
 * Tests for scripts/reviewer-plan.mjs, the script behind the manual pr-reviewers skill.
 *
 * .mjs so vitest picks it up without typechecking the script. The plan tests run the CLI
 * against a temporary git repository. The request tests put a gh stub first on PATH: a
 * stateful script that records each call and answers pr view, the REST reviews read (gh api --paginate), the reviewer request (gh api) and pr comment from a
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
  const childEnv = { ...process.env };
  delete childEnv.OMC_PR_REVIEWERS;
  delete childEnv.OMC_PR_REVIEWERS_DEEP_HISTORY;
  Object.assign(childEnv, env);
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

  it('reports a CODEOWNERS owner that is not a login, and keeps the other owners of the line', () => {
    const team = makeRepo('owner-team', 'src/ @org/team @alice\n');
    const result = runScript(['plan', '--repo-path', team.repo, '--base-ref', team.base, '--identity-map-json', identityPath]);
    const json = JSON.parse(result.stdout);
    expect(json.diagnostics).toEqual([{ code: 'codeowners_owner_unsupported', line: 1 }]);
    expect(json.candidates[0]).toMatchObject({ login: 'alice', reasons: ['repository_codeowners_match'] });
  });

  it('a comment after the owners of a CODEOWNERS line is not an owner', () => {
    const inline = makeRepo('inline-comment', 'src/ @alice # backend\n');
    const result = runScript(['plan', '--repo-path', inline.repo, '--base-ref', inline.base, '--identity-map-json', identityPath]);
    const json = JSON.parse(result.stdout);
    expect(json.diagnostics).toEqual([]);
    expect(json.candidates[0]).toMatchObject({ login: 'alice', reasons: ['repository_codeowners_match'] });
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

describe('reviewer-plan domain evidence', () => {
  const DAN_EMAIL = 'dan@example.test';
  const BOT_EMAIL = 'dependabot@users.noreply.example.test';
  const AUTHORS = {
    ala: ['Ala', 'ala@example.test'],
    bob: ['Bob', BOB_EMAIL],
    cyd: ['Cyd', 'cyd@example.test'],
    dan: ['Dan', DAN_EMAIL],
    eve: ['Eve', 'eve@example.test'],
    bot: ['dependabot[bot]', BOT_EMAIL],
  };
  const domainIdentityPath = join(tmp, 'domain-identity.json');
  writeFileSync(
    domainIdentityPath,
    JSON.stringify({
      'ala@example.test': 'ala',
      [BOB_EMAIL]: 'bob',
      'cyd@example.test': 'cyd',
      [DAN_EMAIL]: 'dan',
      [BOT_EMAIL]: 'dependabot[bot]',
    }),
  );
  const domainFilesPath = join(tmp, 'domain-files.txt');
  writeFileSync(domainFilesPath, 'src/slash/a.ts\nsrc/slash/b.ts\n');

  let repo;
  beforeAll(() => {
    // Dan is the checkout's user.email, so he must never be recommended.
    repo = join(tmp, 'domain');
    mkdirSync(join(repo, 'src', 'slash'), { recursive: true });
    mkdirSync(join(repo, 'src', 'auth'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    gitIn(repo, ['config', 'user.email', DAN_EMAIL]);
    gitIn(repo, ['config', 'user.name', 'Dan']);
    const write = (file, text) => writeFileSync(join(repo, file), text);
    const commit = (who, message, files) => {
      const [name, email] = AUTHORS[who];
      const env = { ...process.env, GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email };
      execFileSync('git', ['-C', repo, 'add', '--', ...files], { env });
      execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message], { env });
    };
    // Ala: 5 commits, all in b.ts.
    write('src/slash/b.ts', 'b0\n');
    commit('ala', 'ala 1', ['src/slash/b.ts']);
    for (let i = 1; i <= 4; i += 1) {
      write('src/slash/b.ts', `b${i}\n`);
      commit('ala', `ala ${i + 1}`, ['src/slash/b.ts']);
    }
    // A bot: 9 commits in b.ts.
    for (let i = 0; i < 9; i += 1) {
      write('src/slash/b.ts', `bot${i}\n`);
      commit('bot', `bot ${i}`, ['src/slash/b.ts']);
    }
    // Bob: 3 commits in a.ts, writing lines 1 to 9.
    write('src/slash/a.ts', Array.from({ length: 9 }, (_, i) => `a${i + 1}`).join('\n') + '\n');
    commit('bob', 'bob 1', ['src/slash/a.ts']);
    for (const [line, text] of [[1, 'x1'], [2, 'x2']]) {
      const lines = readFileSync(join(repo, 'src/slash/a.ts'), 'utf8').split('\n');
      lines[line - 1] = text;
      write('src/slash/a.ts', lines.join('\n'));
      commit('bob', `bob ${line + 1}`, ['src/slash/a.ts']);
    }
    // Cyd: 1 commit in a.ts, writing lines 10 to 20.
    write('src/slash/a.ts', `${readFileSync(join(repo, 'src/slash/a.ts'), 'utf8')}${Array.from({ length: 11 }, (_, i) => `c${i + 10}`).join('\n')}\n`);
    commit('cyd', 'cyd 1', ['src/slash/a.ts']);
    // Dan: 4 commits in a.ts, lines 3 to 6 only.
    for (let i = 0; i < 4; i += 1) {
      const lines = readFileSync(join(repo, 'src/slash/a.ts'), 'utf8').split('\n');
      lines[2 + i] = `d${i}`;
      write('src/slash/a.ts', lines.join('\n'));
      commit('dan', `dan ${i}`, ['src/slash/a.ts']);
    }
    write('src/auth/c.ts', 'export const c = 1;\n');
    commit('eve', 'eve auth', ['src/auth/c.ts']);
    // The branch changes lines 12 to 14 of a.ts.
    gitIn(repo, ['checkout', '-q', '-b', 'feat']);
    const lines = readFileSync(join(repo, 'src/slash/a.ts'), 'utf8').split('\n');
    for (let line = 12; line <= 14; line += 1) lines[line - 1] = `f${line}`;
    write('src/slash/a.ts', lines.join('\n'));
    commit('eve', 'feat change', ['src/slash/a.ts']);
  });

  function planDomain(extra) {
    const result = runScript(['plan', '--repo-path', repo, '--base-ref', 'main', ...extra]);
    return { ...result, json: result.status === 0 ? JSON.parse(result.stdout) : null };
  }

  it('ranks domain experts first, then path and line evidence; skips the current user and bots', () => {
    const { status, stdout, json } = planDomain(['--domain-files', domainFilesPath, '--identity-map-json', domainIdentityPath]);
    expect(status).toBe(0);
    expect(json.candidates.map((candidate) => candidate.login)).toEqual(['ala', 'bob', 'cyd']);
    expect(json.candidates[0].reasons).toEqual(['domain_history']);
    expect(json.candidates[1].reasons).toEqual(['domain_history', 'changed_path_git_history']);
    expect(json.candidates[2].reasons).toEqual(expect.arrayContaining(['domain_history', 'line_blame']));
    expect(stdout).not.toContain('@example.test');
  });

  it('without --domain-files there is no domain or line evidence, and the current user stays excluded', () => {
    const { status, json } = planDomain(['--identity-map-json', domainIdentityPath]);
    expect(status).toBe(0);
    expect(json.candidates.map((candidate) => candidate.login)).toEqual(['bob', 'cyd']);
    for (const candidate of json.candidates) {
      expect(candidate.reasons).not.toContain('domain_history');
      expect(candidate.reasons).not.toContain('line_blame');
    }
  });

  it('rejects an empty --domain-files list', () => {
    const empty = join(tmp, 'empty-domain-files.txt');
    writeFileSync(empty, '\n');
    const { status, stdout, stderr } = planDomain(['--domain-files', empty, '--identity-map-json', domainIdentityPath]);
    expect(status).toBe(2);
    expect(stdout).toBe('');
    expect(stderr).toContain('--domain-files');
  });

  it('refuses to rank on the base branch and names it', () => {
    const onBase = makeRepo('on-base');
    gitIn(onBase.repo, ['checkout', '-q', '-B', 'main']);
    const result = runScript(['plan', '--repo-path', onBase.repo, '--base-ref', 'main']);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('main');
  });
});

describe('reviewer-plan domain evidence stays below the CODEOWNERS weight', () => {
  const HEAVY_EMAIL = 'heavy@example.test';
  const LIGHT_EMAIL = 'light@example.test';
  const heavyIdentityPath = join(tmp, 'heavy-identity.json');
  writeFileSync(heavyIdentityPath, JSON.stringify({ [HEAVY_EMAIL]: 'heavy' }));
  const heavyDomainFilesPath = join(tmp, 'heavy-domain-files.txt');
  writeFileSync(heavyDomainFilesPath, 'src/slash/a.ts\n');

  let repo;
  beforeAll(() => {
    // Heavy has 90 domain commits; alice owns src/auth/ in CODEOWNERS and nobody else has history there.
    repo = join(tmp, 'domain-cap');
    mkdirSync(join(repo, 'src', 'slash'), { recursive: true });
    mkdirSync(join(repo, 'src', 'auth'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    const commitAs = (email, name, message, files) => {
      const env = { ...process.env, GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email };
      execFileSync('git', ['-C', repo, 'add', '--', ...files], { env });
      execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message], { env });
    };
    writeFileSync(join(repo, 'CODEOWNERS'), 'src/auth/ @alice\n');
    writeFileSync(join(repo, 'src', 'auth', 'x.ts'), 'export const x = 1;\n');
    commitAs('eve@example.test', 'Eve', 'add auth', ['CODEOWNERS', 'src/auth/x.ts']);
    for (let i = 0; i < 90; i += 1) {
      writeFileSync(join(repo, 'src', 'slash', 'a.ts'), `h${i}\n`);
      commitAs(HEAVY_EMAIL, 'Heavy', `heavy ${i}`, ['src/slash/a.ts']);
    }
    for (let i = 0; i < 10; i += 1) {
      writeFileSync(join(repo, 'src', 'slash', 'a.ts'), `l${i}\n`);
      commitAs(LIGHT_EMAIL, 'Light', `light ${i}`, ['src/slash/a.ts']);
    }
    gitIn(repo, ['checkout', '-q', '-b', 'feat']);
    writeFileSync(join(repo, 'src', 'auth', 'x.ts'), 'export const x = 2;\n');
    commitAs('eve@example.test', 'Eve', 'change auth', ['src/auth/x.ts']);
  }, 60000);

  it('a domain author with 90 commits does not outrank the CODEOWNERS owner', () => {
    const result = runScript(['plan', '--repo-path', repo, '--base-ref', 'main', '--domain-files', heavyDomainFilesPath, '--identity-map-json', heavyIdentityPath]);
    expect(result.status).toBe(0);
    const json = JSON.parse(result.stdout);
    expect(json.candidates[0].login).toBe('alice');
    expect(json.candidates[0].reasons).toEqual(['repository_codeowners_match']);
    const heavy = json.candidates.find((candidate) => candidate.login === 'heavy');
    expect(heavy.reasons).toEqual(['domain_history']);
    expect(heavy.score).toBeLessThan(json.candidates[0].score);
  });

  it('by default the domain cap is 10 commits, so 90 commits tie 10 commits on the same file', () => {
    const identityPath = join(tmp, 'cap-identity.json');
    writeFileSync(identityPath, JSON.stringify({ [HEAVY_EMAIL]: 'heavy', [LIGHT_EMAIL]: 'light' }));
    const result = runScript(['plan', '--repo-path', repo, '--base-ref', 'main', '--domain-files', heavyDomainFilesPath, '--identity-map-json', identityPath]);
    expect(result.status).toBe(0);
    const scoreOf = (login) => JSON.parse(result.stdout).candidates.find((candidate) => candidate.login === login).score;
    expect(scoreOf('heavy')).toBe(12 * 10);
    expect(scoreOf('heavy')).toBe(scoreOf('light'));
  });

  it('with OMC_PR_REVIEWERS_DEEP_HISTORY=1 the cap is 50 commits, so 90 commits outweigh 10 on the same file', () => {
    const identityPath = join(tmp, 'deep-cap-identity.json');
    writeFileSync(identityPath, JSON.stringify({ [HEAVY_EMAIL]: 'heavy', [LIGHT_EMAIL]: 'light' }));
    const result = runScript(['plan', '--repo-path', repo, '--base-ref', 'main', '--domain-files', heavyDomainFilesPath, '--identity-map-json', identityPath], { env: { OMC_PR_REVIEWERS_DEEP_HISTORY: '1' } });
    expect(result.status).toBe(0);
    const scoreOf = (login) => JSON.parse(result.stdout).candidates.find((candidate) => candidate.login === login).score;
    expect(scoreOf('heavy')).toBe(12 * 50);
    expect(scoreOf('heavy')).toBeGreaterThan(scoreOf('light'));
  });
});

describe('reviewer-plan domain history stops at the merge base', () => {
  const ALA_EMAIL = 'ala@example.test';
  const baseDomainFilesPath = join(tmp, 'base-domain-files.txt');
  writeFileSync(baseDomainFilesPath, 'src/slash/a.ts\n');

  let repo;
  beforeAll(() => {
    repo = join(tmp, 'domain-base');
    mkdirSync(join(repo, 'src', 'slash'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    const commitAs = (email, name, message, files) => {
      const env = { ...process.env, GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email };
      execFileSync('git', ['-C', repo, 'add', '--', ...files], { env });
      execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message], { env });
    };
    writeFileSync(join(repo, 'src', 'slash', 'a.ts'), 'base\n');
    commitAs(BOB_EMAIL, 'Bob', 'bob base', ['src/slash/a.ts']);
    gitIn(repo, ['checkout', '-q', '-b', 'feat']);
    // The pull request author makes 12 commits on the branch, all in the domain file.
    for (let i = 1; i <= 12; i += 1) {
      writeFileSync(join(repo, 'src', 'slash', 'a.ts'), `ala ${i}\n`);
      commitAs(ALA_EMAIL, 'Ala', `ala ${i}`, ['src/slash/a.ts']);
    }
  }, 60000);

  it('does not credit the pull request author with the commits on the branch', () => {
    const identityPath = join(tmp, 'base-identity.json');
    writeFileSync(identityPath, JSON.stringify({ [BOB_EMAIL]: 'bob', [ALA_EMAIL]: 'ala' }));
    const result = runScript(['plan', '--repo-path', repo, '--base-ref', 'main', '--domain-files', baseDomainFilesPath, '--identity-map-json', identityPath]);
    expect(result.status).toBe(0);
    const json = JSON.parse(result.stdout);
    expect(json.candidates[0].login).toBe('bob');
    const ala = json.candidates.find((candidate) => candidate.login === 'ala');
    expect(ala?.reasons ?? []).not.toContain('domain_history');
  });
});

describe('reviewer-plan blame reads the merge base', () => {
  const ALA_EMAIL = 'ala@example.test';
  const ERIN_EMAIL = 'erin@example.test';
  const domainPath = join(tmp, 'merge-base-blame-domain-files.txt');
  writeFileSync(domainPath, 'src/a.ts\n');
  const mapPath = join(tmp, 'merge-base-blame-identity.json');
  writeFileSync(mapPath, JSON.stringify({ [ALA_EMAIL]: 'ala', [CAROL_EMAIL]: 'carol' }));

  let repo;
  beforeAll(() => {
    repo = join(tmp, 'merge-base-blame');
    mkdirSync(join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'src', 'a.ts'), 'l1\nl2\nl3\nl4\nl5\nl6\n');
    gitIn(repo, ['add', '--', 'src/a.ts']);
    gitIn(repo, ['commit', '-q', '-m', 'ala writes the module'], { name: 'Ala', email: ALA_EMAIL });
    gitIn(repo, ['checkout', '-q', '-b', 'feat']);
    writeFileSync(join(repo, 'src', 'a.ts'), 'f1\nf2\nf3\nl4\nl5\nl6\n');
    gitIn(repo, ['commit', '-q', '-am', 'erin changes lines 1 to 3'], { name: 'Erin', email: ERIN_EMAIL });
    gitIn(repo, ['checkout', '-q', 'main']);
    writeFileSync(join(repo, 'src', 'a.ts'), 'n1\nn2\nn3\nl1\nl2\nl3\nl4\nl5\nl6\n');
    gitIn(repo, ['commit', '-q', '-am', 'carol inserts three lines above'], { name: 'Carol', email: CAROL_EMAIL });
    gitIn(repo, ['checkout', '-q', 'feat']);
  }, 60000);

  it('blames the lines the branch changes at the merge base, not at the moved base tip', () => {
    const result = runScript(['plan', '--repo-path', repo, '--base-ref', 'main', '--domain-files', domainPath, '--identity-map-json', mapPath]);
    expect(result.status).toBe(0);
    // ala: domain 12 (the base commit), 3 blamed lines x 7 = 21, path history 10. At the moved tip carol would own lines 1 to 3.
    expect(JSON.parse(result.stdout).candidates[0]).toMatchObject({ login: 'ala', score: 43 });
  });

  it('refuses a checkout on the base branch under every name the base has', () => {
    gitIn(repo, ['checkout', '-q', 'main']);
    gitIn(repo, ['update-ref', 'refs/remotes/origin/main', 'refs/heads/main']);
    try {
      for (const baseRef of ['main', 'origin/main', 'refs/heads/main']) {
        const result = runScript(['plan', '--repo-path', repo, '--base-ref', baseRef, '--domain-files', domainPath, '--identity-map-json', mapPath]);
        expect(result.status).toBe(2);
        expect(result.stderr).toContain('the checkout is on the base branch');
      }
    } finally {
      gitIn(repo, ['checkout', '-q', 'feat']);
    }
  });
});

describe('reviewer-plan skips submodule pointers in line blame', () => {
  const SHA_OLD = 'a'.repeat(40);
  const SHA_NEW = 'b'.repeat(40);
  const domainPath = join(tmp, 'submodule-domain-files.txt');
  writeFileSync(domainPath, 'vendor/lib\n');

  let repo;
  beforeAll(() => {
    repo = join(tmp, 'submodule-blame');
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    gitIn(repo, ['update-index', '--add', '--cacheinfo', `160000,${SHA_OLD},vendor/lib`]);
    gitIn(repo, ['commit', '-q', '-m', 'pin the submodule']);
    gitIn(repo, ['checkout', '-q', '-b', 'feat']);
    gitIn(repo, ['update-index', '--add', '--cacheinfo', `160000,${SHA_NEW},vendor/lib`]);
    gitIn(repo, ['commit', '-q', '-m', 'bump the submodule']);
  }, 60000);

  it('plans without blame when the pull request moves a submodule pointer', () => {
    const result = runScript(['plan', '--repo-path', repo, '--base-ref', 'main', '--domain-files', domainPath, '--identity-map-json', identityPath]);
    expect(result.status).toBe(0);
    const json = JSON.parse(result.stdout);
    expect(json.status).toBe('planned');
    expect(json.candidates.flatMap((candidate) => candidate.reasons)).not.toContain('line_blame');
  });
});

describe('reviewer-plan line blame stays below the CODEOWNERS owner', () => {
  const LINES = 150;
  const domainPath = join(tmp, 'owner-blame-domain-files.txt');
  writeFileSync(domainPath, 'src/auth/x.ts\n');

  let repo;
  beforeAll(() => {
    repo = join(tmp, 'owner-blame');
    mkdirSync(join(repo, 'src', 'auth'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    writeFileSync(join(repo, 'CODEOWNERS'), 'src/auth/ @alice\n');
    writeFileSync(join(repo, 'src', 'auth', 'x.ts'), `${Array.from({ length: LINES }, (_, i) => `x${i}`).join('\n')}\n`);
    gitIn(repo, ['add', '--', 'CODEOWNERS', 'src/auth/x.ts']);
    gitIn(repo, ['commit', '-q', '-m', 'bob writes the module']);
    gitIn(repo, ['checkout', '-q', '-b', 'feat']);
    writeFileSync(join(repo, 'src', 'auth', 'x.ts'), `${Array.from({ length: LINES }, (_, i) => `y${i}`).join('\n')}\n`);
    gitIn(repo, ['commit', '-q', '-am', 'rewrite every line']);
  }, 60000);

  it('keeps the CODEOWNERS owner above a reviewer who wrote 150 rewritten lines', () => {
    const result = runScript(['plan', '--repo-path', repo, '--base-ref', 'main', '--domain-files', domainPath, '--identity-map-json', identityPath]);
    expect(result.status).toBe(0);
    const json = JSON.parse(result.stdout);
    expect(json.candidates[0]).toMatchObject({ login: 'alice', score: 1000 });
    // bob: domain 12 + 150 blamed lines x 7 = 1062, capped at 600, plus path history 10.
    expect(json.candidates.find((candidate) => candidate.login === 'bob').score).toBe(610);
  });
});

describe('reviewer-plan level before points', () => {
  const ALA_EMAIL = 'ala@example.test';
  const body = (count, prefix) => Array.from({ length: count }, (_, index) => `export const ${prefix}${index} = ${index};\n`).join('');

  // Bob wrote src/auth/tokens.ts (100 lines) and `others` one-line files under src/other before the base, so every
  // changed file has his history. The change rewrites all of them.
  function makeCrowdedRepo(name, codeowners, others) {
    const repo = join(tmp, name);
    const files = ['src/auth/tokens.ts', ...Array.from({ length: others }, (_, index) => `src/other/f${index}.ts`)];
    const lines = (file, prefix) => body(file.endsWith('tokens.ts') ? 100 : 1, prefix);
    mkdirSync(join(repo, 'src', 'auth'), { recursive: true });
    mkdirSync(join(repo, 'src', 'other'), { recursive: true });
    gitIn(repo, ['init', '-q']);
    writeFileSync(join(repo, 'CODEOWNERS'), codeowners);
    for (const file of files) writeFileSync(join(repo, file), lines(file, 'a'));
    gitIn(repo, ['add', 'CODEOWNERS', 'src']);
    gitIn(repo, ['commit', '-q', '-m', 'add the modules']);
    const base = gitIn(repo, ['rev-parse', 'HEAD']);
    for (const file of files) writeFileSync(join(repo, file), lines(file, 'b'));
    gitIn(repo, ['commit', '-q', '-am', 'rewrite the modules'], { name: 'Ala', email: ALA_EMAIL });
    const domain = join(tmp, `${name}-domain-files.txt`);
    writeFileSync(domain, 'src/auth/tokens.ts\n');
    return { repo, base, domain };
  }

  function rank(crowd, extra = []) {
    const result = runScript(['plan', '--repo-path', crowd.repo, '--base-ref', crowd.base, '--domain-files', crowd.domain, '--identity-map-json', identityPath, ...extra]);
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout).candidates.map(({ login, score }) => [login, score]);
  }

  it('a declared primary contact outranks a reviewer whose path history alone is more points', () => {
    const crowd = makeCrowdedRepo('crowd-primary', '', 20);
    const maintainers = join(tmp, 'crowd-primary-maintainers.json');
    writeFileSync(maintainers, JSON.stringify({ routes: [{ path_prefix: 'src/auth/', primary: ['alice'] }] }));
    // bob: domain and blame points reach the 600 cap, and his 21 files add 10 path points each: 810 against 800.
    expect(rank(crowd, ['--maintainers-json', maintainers])).toEqual([['alice', 800], ['bob', 810]]);
  }, 60000);

  it('a CODEOWNERS owner of one file among many outranks a reviewer whose history covers them all', () => {
    const crowd = makeCrowdedRepo('crowd-owner', 'src/auth/ @carol\n', 45);
    // bob: 600 capped history and 10 path points from each of his 46 files: 1060 against 1000.
    expect(rank(crowd)).toEqual([['carol', 1000], ['bob', 1060]]);
  }, 60000);
});

describe('reviewer-plan line blame cap', () => {
  const FILE_COUNT = 51;
  const names = Array.from({ length: FILE_COUNT }, (_, index) => `src/slash/f${index}.ts`);
  const blameDomainFilesPath = join(tmp, 'blame-cap-domain-files.txt');
  writeFileSync(blameDomainFilesPath, 'src/slash/f0.ts\n');

  let repo;
  beforeAll(() => {
    repo = join(tmp, 'blame-cap');
    mkdirSync(join(repo, 'src', 'slash'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    for (const name of names) writeFileSync(join(repo, name), 'base\n');
    gitIn(repo, ['add', '.']);
    gitIn(repo, ['commit', '-q', '-m', 'base']);
    gitIn(repo, ['checkout', '-q', '-b', 'feat']);
    for (const name of names) writeFileSync(join(repo, name), 'changed\n');
    gitIn(repo, ['commit', '-q', '-am', 'change every file']);
  }, 60000);

  it('inspects at most 50 changed files for line blame and reports the cap', () => {
    const result = runScript(['plan', '--repo-path', repo, '--base-ref', 'main', '--domain-files', blameDomainFilesPath, '--identity-map-json', identityPath]);
    expect(result.status).toBe(0);
    const json = JSON.parse(result.stdout);
    expect(json.diagnostics).toContainEqual({ code: 'line_blame_truncated', limit: 50 });
    // bob: domain 12 (one base commit on f0.ts), 50 blamed lines x 7 = 350, path history 10 on each of the 51 files.
    expect(json.candidates[0]).toMatchObject({ login: 'bob', score: 12 + 350 + 510 });
  });
});

// gh stub: a stateful script that logs each call and answers pr view, api --paginate (the REST reviews, one JSON array per page),
// api (the reviewer request) and pr comment from a state file. GH_STUB_REQUEST_STDERR makes the request fail with that stderr text,
// which is in the form `gh api` prints for a REST error (`gh: <message> (HTTP <status>)`);
// GH_STUB_NO_RECORD makes the request succeed without recording it; GH_STUB_COMMENT_FAIL makes pr comment fail.
const GH_STUB = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const { GH_STUB_LOG, GH_STUB_STATE, GH_STUB_REQUEST_STDERR, GH_STUB_NO_RECORD, GH_STUB_COMMENT_FAIL } = process.env;
const args = process.argv.slice(2);
appendFileSync(GH_STUB_LOG, JSON.stringify(args) + '\\n');
const state = JSON.parse(readFileSync(GH_STUB_STATE, 'utf8'));
const save = () => writeFileSync(GH_STUB_STATE, JSON.stringify(state));
const [group, verb] = args;
if (group === 'pr' && verb === 'view') {
  process.stdout.write(JSON.stringify(state.view));
} else if (group === 'api' && args.includes('--paginate')) {
  if (state.reviewsError) {
    process.stderr.write(state.reviewsError);
    process.exit(1);
  }
  // gh 2.46 prints each page's JSON array back to back, with no separator.
  process.stdout.write(state.reviewPages.map((page) => JSON.stringify(page)).join(''));
} else if (group === 'api') {
  if (GH_STUB_REQUEST_STDERR) {
    process.stderr.write(GH_STUB_REQUEST_STDERR + '\\n');
    process.exit(1);
  }
  const reviewer = args.find((arg) => arg.startsWith('reviewers[]=')).slice('reviewers[]='.length);
  if (!GH_STUB_NO_RECORD) state.view.reviewRequests.push({ login: reviewer });
  save();
} else if (group === 'pr' && verb === 'comment') {
  if (GH_STUB_COMMENT_FAIL) {
    process.stderr.write('gh: comment failed (HTTP 500)\\n');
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

  function resetGh({ author = 'erin', reviewRequests = [], reviewPages = [[]], reviewsError = '', comments = [], headRefOid = fixture.head } = {}) {
    const view = { author: { login: author }, headRefOid, reviewRequests, comments };
    writeFileSync(statePath, JSON.stringify({ view, reviewPages, reviewsError }));
    writeFileSync(logPath, '');
  }

  // A REST review as gh api prints it: the account type sits on the user object.
  const restReview = (login, type, body = 'looks good') => ({ state: 'COMMENTED', body, user: { login, type } });

  function ghCalls() {
    return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }

  // A reviewer request is a REST POST (it carries -X); a fallback comment is pr comment. The REST reviews read is a GET.
  function writesOf(calls) {
    return calls.filter((args) => args.includes('-X') || (args[0] === 'pr' && args[1] === 'comment'));
  }

  function kindsOf(calls) {
    return calls.map(([group, verb]) => (group === 'api' ? 'request' : verb));
  }

  function ghEnv({ requestStderr = '', noRecord = false, commentFails = false } = {}) {
    return {
      PATH: `${binDir}${delimiter}${process.env.PATH}`,
      GH_STUB_LOG: logPath,
      GH_STUB_STATE: statePath,
      GH_STUB_REQUEST_STDERR: requestStderr,
      GH_STUB_NO_RECORD: noRecord ? '1' : '',
      GH_STUB_COMMENT_FAIL: commentFails ? '1' : '',
    };
  }

  function request({ execute = false, requestStderr = '', noRecord = false, commentFails = false, exclude = [] } = {}) {
    const args = ['request', '--pr', PR_URL, '--repo-path', fixture.repo, '--base-ref', fixture.base, '--identity-map-json', identityPath];
    for (const login of exclude) args.push('--exclude-reviewer', login);
    if (execute) args.push('--execute');
    const result = runScript(args, { env: ghEnv({ requestStderr, noRecord, commentFails }) });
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
    expect(writesOf(ghCalls())).toEqual([['api', '--hostname', 'github.com', '-X', 'POST', 'repos/owner/repo/pulls/7/requested_reviewers', '-f', 'reviewers[]=alice']]);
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
    const { status, json } = request({ execute: true, requestStderr: 'gh: Resource not accessible by integration (HTTP 403)' });
    expect(status).toBe(0);
    expect(json).toMatchObject({ status: 'commented_verified', reviewer: 'alice' });
    const writes = writesOf(ghCalls());
    expect(kindsOf(writes)).toEqual(['request', 'comment']);
    const comment = writes[1];
    expect(comment.slice(0, 3)).toEqual(['pr', 'comment', PR_URL]);
    expect(comment[comment.indexOf('--body') + 1]).toContain('@alice');
  });

  it('treats the visible fallback comment as the request already made', () => {
    resetGh();
    request({ execute: true, requestStderr: 'gh: Not Found (HTTP 404)' });
    writeFileSync(logPath, '');
    const { json } = request({ execute: true, requestStderr: 'gh: Not Found (HTTP 404)' });
    expect(json.status).toBe('already_requested');
    expect(writesOf(ghCalls())).toEqual([]);
  });

  it('a fallback comment for another reviewer is a request already made', () => {
    resetGh({ comments: [{ body: '@carol please review this pull request. A review request could not be added with the current account, so this comment asks for the review directly.' }] });
    const { status, json } = request({ execute: true });
    expect(status).toBe(0);
    expect(json.status).toBe('already_requested');
    expect(writesOf(ghCalls())).toEqual([]);
  });

  it('does not comment after a network error', () => {
    resetGh();
    const { status, json } = request({ execute: true, requestStderr: 'error connecting to api.github.com: dial tcp: i/o timeout' });
    expect(status).toBe(1);
    expect(json.status).toBe('request_failed');
    expect(kindsOf(writesOf(ghCalls()))).toEqual(['request']);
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

  it('request ranks reviewers with --domain-files the same way plan does', () => {
    const alaEmail = 'ala@example.test';
    const domainRepo = join(tmp, 'request-domain');
    mkdirSync(join(domainRepo, 'src', 'slash'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', domainRepo]);
    writeFileSync(join(domainRepo, 'src', 'x.ts'), 'x0\n');
    gitIn(domainRepo, ['add', '--', 'src/x.ts']);
    gitIn(domainRepo, ['commit', '-q', '-m', 'bob writes x']);
    for (let i = 0; i < 3; i += 1) {
      writeFileSync(join(domainRepo, 'src', 'slash', 'a.ts'), `a${i}\n`);
      gitIn(domainRepo, ['add', '--', 'src/slash/a.ts']);
      gitIn(domainRepo, ['commit', '-q', '-m', `ala ${i}`], { name: 'Ala', email: alaEmail });
    }
    gitIn(domainRepo, ['checkout', '-q', '-b', 'feat']);
    writeFileSync(join(domainRepo, 'src', 'x.ts'), 'x1\n');
    gitIn(domainRepo, ['commit', '-q', '-am', 'change x']);
    const head = gitIn(domainRepo, ['rev-parse', 'HEAD']);
    const mapPath = join(tmp, 'request-domain-identity.json');
    writeFileSync(mapPath, JSON.stringify({ [BOB_EMAIL]: 'bob', [alaEmail]: 'ala' }));
    const domainPath = join(tmp, 'request-domain-files.txt');
    writeFileSync(domainPath, 'src/slash/a.ts\n');
    const previewWith = (extra) => {
      resetGh({ headRefOid: head });
      const result = runScript(['request', '--pr', PR_URL, '--repo-path', domainRepo, '--base-ref', 'main', '--identity-map-json', mapPath, ...extra], { env: ghEnv() });
      expect(result.status).toBe(0);
      return JSON.parse(result.stdout);
    };
    // Without the domain files only path history ranks: bob. With them, ala's three domain commits (36) outrank bob (10 + 7).
    expect(previewWith([])).toMatchObject({ status: 'preview', reviewer: 'bob' });
    expect(previewWith(['--domain-files', domainPath])).toMatchObject({ status: 'preview', reviewer: 'ala' });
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
    const { status, json } = request({ execute: true, requestStderr: 'gh: Resource not accessible by integration (HTTP 403)' });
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
    const { status, json } = request({ execute: true, requestStderr: 'gh: Resource not accessible by integration (HTTP 403)', commentFails: true });
    expect(status).toBe(1);
    expect(json.status).toBe('request_failed');
    expect(kindsOf(writesOf(ghCalls()))).toEqual(['request', 'comment']);
  });

  it('a 403 from a rate limit is not a permission refusal: no comment', () => {
    resetGh();
    const { status, json } = request({ execute: true, requestStderr: 'gh: You have exceeded a secondary rate limit (HTTP 403)' });
    expect(status).toBe(1);
    expect(json.status).toBe('request_failed');
    expect(kindsOf(writesOf(ghCalls()))).toEqual(['request']);
  });

  it('a requested team counts as coverage', () => {
    resetGh({ reviewRequests: [{ name: 'core-team' }] });
    const { json } = request({ execute: true });
    expect(json.status).toBe('already_requested');
    expect(writesOf(ghCalls())).toEqual([]);
  });

  it('reads every REST review page: a person on a later page counts, a bot review does not', () => {
    resetGh({ reviewPages: [[restReview('coderabbitai[bot]', 'Bot', 'closing ][ and "quoted" \\\\ text')], [restReview('carol', 'User')]] });
    expect(request({ execute: true }).json.status).toBe('already_requested');
    expect(ghCalls()).toContainEqual(['api', '--paginate', '--hostname', 'github.com', 'repos/owner/repo/pulls/7/reviews']);
    resetGh({ reviewPages: [[restReview('coderabbitai[bot]', 'Bot')], [restReview('copilot-pull-request-reviewer', 'Bot'), restReview('github-actions[bot]', 'Bot')]] });
    expect(request().json).toMatchObject({ status: 'preview', reviewer: 'alice' });
    resetGh({ reviewPages: [[{ state: 'APPROVED', body: '', user: null }]] });
    expect(request().json.status).toBe('already_requested');
    resetGh({ reviewPages: [[restReview('erin', 'User')]] });
    expect(request().json).toMatchObject({ status: 'preview', reviewer: 'alice' });
    resetGh({ reviewRequests: [{ login: 'coderabbitai[bot]' }] });
    expect(request().json).toMatchObject({ status: 'preview', reviewer: 'alice' });
  });

  it('a failed reviews read is an error and writes nothing, never an empty review list', () => {
    resetGh({ reviewsError: 'gh: Resource not accessible by integration (HTTP 403)' });
    const { status, json, stderr } = request({ execute: true });
    expect(status).toBe(1);
    expect(json).toBeNull();
    expect(stderr).toContain('gh api reviews failed');
    expect(writesOf(ghCalls())).toEqual([]);
  });

  it('with the top candidate excluded, the request takes the next one', () => {
    resetGh();
    const { json } = request({ exclude: ['alice'] });
    expect(json).toMatchObject({ status: 'preview', reviewer: 'bob' });
  });
});

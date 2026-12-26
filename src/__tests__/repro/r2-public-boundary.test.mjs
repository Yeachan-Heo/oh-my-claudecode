/* global process */
// Audit positions P01118 and P01119 (PowerShell: a parenthesis in an argument, an assignment, `if` and `try` in front of a
// send) and P01123 (a body file that the same command overwrites) on scripts/lib/public-boundary.mjs. Each red test has a
// control next to it: the same send without the construct is refused today, so a red result comes from the construct.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publicBoundaryDenial } from '../../../scripts/lib/public-boundary.mjs';

// An invented token in the shape of a GitHub token; the public rules match it.
const TOKEN = 'ghp_testtokenbezsensu0123456';
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

let base;
let savedHome;
let repo;

function git(args) {
  return execFileSync('git', args, { cwd: repo, env: { ...process.env, ...GIT_ENV, HOME: base }, stdio: 'pipe' });
}

function denial(toolName, command) {
  return publicBoundaryDenial({
    toolName,
    toolInput: { command },
    cwd: repo,
    configPath: join(base, 'no-config.json'),
    env: { OMC_PUBLIC_BOUNDARY: '1' },
  });
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'r2-public-boundary-'));
  savedHome = process.env.HOME;
  process.env.HOME = base;
  repo = join(base, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', join(base, 'remote.git')], { stdio: 'pipe' });
  git(['init', '-q']);
  git(['remote', 'add', 'origin', join(base, 'remote.git')]);
  writeFileSync(join(repo, 'notas.txt'), `token=${TOKEN}\n`);
  git(['add', 'notas.txt']);
  git(['commit', '-q', '-m', 'init']);
});

afterAll(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

describe('PowerShell sends behind a parenthesis, an assignment, if and try', () => {
  it('[P01118] control: a PowerShell gh body that holds the token is refused', () => {
    expect(denial('PowerShell', `gh pr create --title x --body '${TOKEN}'`)).not.toBeNull();
  });

  it('[P01118] a parenthesis in a gh body argument makes the body unknown, so the write is refused', () => {
    expect(denial('PowerShell', 'gh pr create --title x --body (Get-Content sekret.md -Raw)')).not.toBeNull();
  });

  it('[P01118] an assignment in front of gh does not hide the gh write', () => {
    expect(denial('PowerShell', `$u = gh pr create --title x --body '${TOKEN}'`)).not.toBeNull();
  });

  it('[P01119] control: a PowerShell git push of the commit that holds the token is refused', () => {
    expect(denial('PowerShell', 'git push')).not.toBeNull();
  });

  it('[P01119] an `if` in front of git push does not hide the push', () => {
    expect(denial('PowerShell', 'if ($?) { git push }')).not.toBeNull();
  });

  it('[P01119] a `try` in front of git push does not hide the push', () => {
    expect(denial('PowerShell', 'try { git push } catch {}')).not.toBeNull();
  });
});

describe('a body file that the same command overwrites', () => {
  it('[P01123] control: a gh body file that holds the token on disk is refused', () => {
    writeFileSync(join(repo, 'body.md'), `zgloszenie ${TOKEN}\n`);
    expect(denial('Bash', 'gh pr create --title x --body-file body.md')).not.toBeNull();
  });

  it('[P01123] a body file written by the same line is scanned as it will be, not as it is on disk now', () => {
    writeFileSync(join(repo, 'body.md'), 'czysta tresc\n');
    const command = `cat > body.md <<'EOF'\nzgloszenie ${TOKEN}\nEOF\ngh pr create --title x --body-file body.md`;
    expect(denial('Bash', command)).not.toBeNull();
  });
});

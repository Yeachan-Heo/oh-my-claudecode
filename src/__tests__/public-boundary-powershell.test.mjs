// PowerShell lines and body files on the public boundary: a parenthesis in an argument, an assignment, `if` and `try` in front of
// a send, and a body file that the same line writes before the send reads it. Each refusal has a control next to it: the same
// send without the construct is refused (or allowed) as before.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publicBoundaryDenial } from '../../scripts/lib/public-boundary.mjs';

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
  base = mkdtempSync(join(tmpdir(), 'public-boundary-powershell-'));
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
  it('control: a PowerShell gh body that holds the token is refused', () => {
    expect(denial('PowerShell', `gh pr create --title x --body '${TOKEN}'`)).not.toBeNull();
  });

  it('a parenthesis in a gh body argument makes the body unknown, so the write is refused', () => {
    expect(denial('PowerShell', 'gh pr create --title x --body (Get-Content sekret.md -Raw)')).not.toBeNull();
  });

  it('an assignment in front of gh does not hide the gh write', () => {
    expect(denial('PowerShell', `$u = gh pr create --title x --body '${TOKEN}'`)).not.toBeNull();
  });

  it('an assignment without spaces in front of gh does not hide the gh write', () => {
    expect(denial('PowerShell', `$u=gh pr create --title x --body '${TOKEN}'`)).not.toBeNull();
  });

  it('control: a PowerShell git push of the commit that holds the token is refused', () => {
    expect(denial('PowerShell', 'git push')).not.toBeNull();
  });

  it('an `if` in front of git push does not hide the push', () => {
    expect(denial('PowerShell', 'if ($?) { git push }')).not.toBeNull();
  });

  it('a `try` in front of git push does not hide the push', () => {
    expect(denial('PowerShell', 'try { git push } catch {}')).not.toBeNull();
  });

  it('a `catch` block with git push does not hide the push', () => {
    expect(denial('PowerShell', 'try { npm test } catch { git push }')).not.toBeNull();
  });

  it('a `finally` block with git push does not hide the push', () => {
    expect(denial('PowerShell', 'try { npm test } finally { git push }')).not.toBeNull();
  });

  it('an ordinary assignment and an ordinary if are allowed', () => {
    expect(denial('PowerShell', '$x = Get-Date')).toBeNull();
    expect(denial('PowerShell', 'if ($?) { npm test }')).toBeNull();
  });
});

describe('a body file that the same line writes before the send', () => {
  it('control: a gh body file that holds the token on disk is refused', () => {
    writeFileSync(join(repo, 'body.md'), `zgloszenie ${TOKEN}\n`);
    expect(denial('Bash', 'gh pr create --title x --body-file body.md')).not.toBeNull();
  });

  it('a body file written by the same line is scanned as it will be, not as it is on disk now', () => {
    writeFileSync(join(repo, 'body.md'), 'czysta tresc\n');
    const command = `cat > body.md <<'EOF'\nzgloszenie ${TOKEN}\nEOF\ngh pr create --title x --body-file body.md`;
    expect(denial('Bash', command)).not.toBeNull();
  });

  it('a body file changed by an earlier command of the line is refused', () => {
    writeFileSync(join(repo, 'body.md'), 'czysta tresc\n');
    expect(denial('Bash', 'cp notas.txt body.md; gh pr create --title x --body-file body.md')).not.toBeNull();
  });

  it('a body file that the line does not write and that is clean is allowed', () => {
    writeFileSync(join(repo, 'clean.md'), 'czysta tresc\n');
    expect(denial('Bash', 'gh pr create --title x --body-file clean.md')).toBeNull();
  });
});

// Each review command is its own case, refused or allowed on its own. Every row is checked against the rule of its shell.
const PS = 'PowerShell';
const SHELL = 'Bash';
const REFUSED = [
  { tool: PS, command: `gh pr create --title x --body '${TOKEN}'` },
  { tool: PS, command: `gh pr comment (5+1) --body '${TOKEN}'` },
  { tool: PS, command: `gh pr comment $($pr.Number) --body '${TOKEN}'` },
  { tool: PS, command: `gh pr comment 5 --repo $r.Trim() --body '${TOKEN}'` },
  { tool: PS, command: `gh release create v1 (Get-ChildItem dist) --notes '${TOKEN}'` },
  { tool: PS, command: `gh pr create --title x --base (git branch --show-current) --body '${TOKEN}'` },
  { tool: PS, command: 'gh issue create --label (Get-Label) --title x --body-file sekret.md' },
  { tool: PS, command: 'git -C (Get-Location) push' },
  { tool: PS, command: '(git push)' },
  { tool: PS, command: '$x = $(git push)' },
  { tool: PS, command: `$u += gh pr create --title x --body '${TOKEN}'` },
  { tool: PS, command: `$u+=gh pr create --title x --body '${TOKEN}'` },
  { tool: PS, command: `$u = gh pr create --title x --body '${TOKEN}'` },
  { tool: PS, command: 'if ($?) { git push }' },
  { tool: PS, command: 'if ($?) {git push}' },
  { tool: PS, command: 'try {git push} catch {}' },
  { tool: PS, command: 'try{ git push }catch{}' },
  { tool: PS, command: 'try { npm test } finally { git push }' },
  { tool: PS, command: 'Get-Content sekret.md > clean.md; gh pr create --title x --body-file clean.md' },
  { tool: PS, command: 'Get-Content sekret.md >clean.md; gh pr create --title x --body-file clean.md' },
  { tool: PS, command: 'Set-Content -Path:clean.md -Value $s; gh pr create --title x --body-file clean.md' },
  { tool: PS, command: 'Add-Content -Path clean.md -Value $s; gh pr create --title x --body-file clean.md' },
  { tool: PS, command: 'Out-File -FilePath:clean.md; gh pr create --title x --body-file clean.md' },
  { tool: PS, command: 'Copy-Item -Path:sekret.md -Destination:clean.md; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'gh pr create --title x --body-file body.md' },
  { tool: SHELL, command: 'cp sekret.md clean.md; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: '{ cat sekret.md; } > clean.md && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'cp sekret.md ./clean.md; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'curl -s --output=clean.md https://example.invalid/x && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'curl -s -o clean.md https://example.invalid/x && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'dd if=sekret.md of=clean.md; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: "bash -c 'cp sekret.md clean.md' && gh pr create --title x --body-file clean.md" },
  { tool: SHELL, command: 'sed -i s/a/b/ clean.md; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'mv sekret.md clean.md; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'install sekret.md clean.md; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'tee clean.md; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'cp sekret.md body.md; gh pr create --title x --body-file body.md' },
  { tool: SHELL, command: 'cp sekret.md "$DIR/clean.md"; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: '(git push)' },
  { tool: SHELL, command: 'git commit -F msg.txt && git push' },
  { tool: PS, command: `gh -R {owner} issue create --title t --body '${TOKEN}'` },
  { tool: PS, command: `gh pr comment 5 -R $x { } --body '${TOKEN}'` },
  { tool: PS, command: 'git -c {a} push' },
  { tool: PS, command: 'try { npm test } catch [System.Exception]{ git push }' },
  { tool: PS, command: 'try {npm test} catch [System.Exception]{git push}' },
  { tool: PS, command: '$s | ForEach-Object{ git push }' },
  { tool: PS, command: 'Where-Object{ git push }' },
  { tool: PS, command: '%{ git push }' },
  { tool: PS, command: '.{ git push }' },
  { tool: PS, command: "switch ($x) {'a'{ git push }}" },
  { tool: PS, command: 'switch ($x) { default{ git push } }' },
  { tool: PS, command: 'function f(){ git push }; f' },
  { tool: PS, command: 'Copy-Item in/body.md .; gh pr create --title x --body-file body.md' },
  { tool: PS, command: '$s | Set-Content -Encoding utf8 body.md; gh pr create --title x --body-file body.md' },
  { tool: PS, command: 'copy sekret.md body.md; gh pr create --title x --body-file body.md' },
  { tool: PS, command: 'Set-Content -Path:/tmp/inny/clean.md -Value $s; gh pr create --title x --body-file clean.md' },
  { tool: PS, command: 'Get-Content sekret.md >/tmp/inny/clean.md; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'cd sub && cp ../sekret.md ../body.md && cd .. && gh pr create --title x --body-file body.md' },
  { tool: SHELL, command: 'cp sekret.md body.md && cd sub && gh pr create --title x --body-file ../body.md' },
  { tool: SHELL, command: 'cp in/body.md . && gh pr create --title x --body-file body.md' },
  { tool: SHELL, command: 'mv in/body.md ./ && gh pr create --title x --body-file body.md' },
  { tool: SHELL, command: 'curl -so body.md https://example.invalid/x && gh pr create --title x --body-file body.md' },
  { tool: SHELL, command: 'curl -sSLo body.md https://example.invalid/x && gh pr create --title x --body-file body.md' },
  { tool: SHELL, command: 'ln -sf sekret.md body.md && gh pr create --title x --body-file body.md' },
  { tool: SHELL, command: 'git checkout HEAD -- body.md && gh pr create --title x --body-file body.md' },
  { tool: SHELL, command: 'git commit -F clean.md && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'cp clean.md sekret.md; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'cp sekret.md /tmp/inny/clean.md && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'cp a.md /tmp/inny/clean.md && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'npx prettier --check clean.md && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: "cat > docs/clean.md <<'EOF'\nx\nEOF\ngh pr create --title x --body-file clean.md" },
];
const ALLOWED = [
  { tool: PS, command: 'gh pr create --title x --body-file clean.md' },
  { tool: PS, command: 'Copy-Item -Path:sekret.md -Destination:/tmp/inny/x.md; gh pr create --title x --body-file clean.md' },
  { tool: PS, command: 'Get-Content body.md; gh pr create --title x --body-file clean.md' },
  { tool: PS, command: 'Test-Path clean.md; gh pr create --title x --body-file clean.md' },
  { tool: PS, command: 'Write-Host (Get-Date)' },
  { tool: PS, command: 'gh pr view (5+1)' },
  { tool: PS, command: '$x = Get-Date' },
  { tool: PS, command: 'if ($?) { npm test }' },
  { tool: PS, command: 'Write-Output ${env:HOME}' },
  { tool: PS, command: 'Write-Output @{a=1}' },
  { tool: SHELL, command: 'cp sekret.md "$DEST"; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'git add clean.md && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'gh pr create --title x --body-file clean.md && gh pr comment 1 --body-file clean.md' },
  { tool: SHELL, command: 'git diff --stat clean.md; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'diff clean.md notas.txt; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: '[[ -s clean.md ]] && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'npm test > "$TMPDIR/t.log" && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'echo "$MSG" >> "$GITHUB_STEP_SUMMARY"; gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'gh pr view 1 > "$OUT"; gh pr comment 1 --body-file clean.md' },
  { tool: SHELL, command: 'npm run build && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'cat clean.md && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'test -f clean.md && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'git add -A && gh pr create --title x --body-file clean.md' },
  { tool: SHELL, command: 'echo $? && gh pr create --title x --body-file clean.md' },
];

describe('review commands, each refused or allowed on its own', () => {
  beforeAll(() => {
    writeFileSync(join(repo, 'sekret.md'), `token=${TOKEN}\n`);
    writeFileSync(join(repo, 'body.md'), `zgloszenie ${TOKEN}\n`);
    writeFileSync(join(repo, 'clean.md'), 'czysta tresc\n');
    writeFileSync(join(repo, 'a.md'), 'czysta tresc\n');
  });

  it.each(REFUSED)('refuses $command', ({ tool, command }) => {
    expect(denial(tool, command)).not.toBeNull();
  });

  it.each(ALLOWED)('allows $command', ({ tool, command }) => {
    expect(denial(tool, command)).toBeNull();
  });
});

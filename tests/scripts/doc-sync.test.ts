// Tests of skills/doc-sync/scripts/doc-sync-scan.mjs. The scan command reads git state and markdown files and prints JSON;
// the pr-section command splices one section between markers in a PR body. Each case builds a throwaway repository and
// runs the script in a child process, so no network and no GitHub CLI are needed.
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'skills', 'doc-sync', 'scripts', 'doc-sync-scan.mjs');
const START = '<!-- omc-doc-sync:start -->';
const END = '<!-- omc-doc-sync:end -->';

type ScanDoc = {
  path: string;
  dirty: boolean;
  risky_sections: string[];
  stale: Array<{ kind: string; old: string; new: string | null }>;
};
type ScanResult = { base: string; diff_stat: string; capped: boolean; docs: ScanDoc[] };

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'doc-sync-'));
  dirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { cwd, encoding: 'utf8' },
  );
}

function write(cwd: string, rel: string, text: string): void {
  mkdirSync(dirname(join(cwd, rel)), { recursive: true });
  writeFileSync(join(cwd, rel), text);
}

const README = [
  '# Demo',
  '',
  'Entry point: `src/old.ts`. Current version v1.2.3.',
  '',
  '## Security',
  '',
  'Report issues privately.',
  '',
].join('\n');

// main has the old layout at 1.2.3; the feature branch renames src/old.ts to src/new.ts and bumps the version to 1.3.0.
function makeRepo(): string {
  const cwd = tempDir();
  git(cwd, ['init', '-q', '-b', 'main']);
  write(cwd, 'README.md', README);
  write(cwd, 'package.json', `${JSON.stringify({ name: 'demo', version: '1.2.3' }, null, 2)}\n`);
  write(cwd, 'src/old.ts', 'export const value = 1;\n');
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-q', '-m', 'base']);
  git(cwd, ['checkout', '-q', '-b', 'feature']);
  git(cwd, ['mv', 'src/old.ts', 'src/new.ts']);
  write(cwd, 'package.json', `${JSON.stringify({ name: 'demo', version: '1.3.0' }, null, 2)}\n`);
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-q', '-m', 'ship']);
  return cwd;
}

function makeVersionFileRepo(before: string, after: string): string {
  const cwd = tempDir();
  git(cwd, ['init', '-q', '-b', 'main']);
  write(cwd, 'README.md', '# Demo\n\nCurrent version v1.2.3.\n');
  write(cwd, 'VERSION', before);
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-q', '-m', 'base']);
  git(cwd, ['checkout', '-q', '-b', 'feature']);
  write(cwd, 'VERSION', after);
  git(cwd, ['add', '-A']);
  git(cwd, ['commit', '-q', '-m', 'bump']);
  return cwd;
}

function run(cwd: string, args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function scan(cwd: string, extra: string[] = []): ScanResult {
  const r = run(cwd, ['scan', ...extra]);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as ScanResult;
}

describe('doc-sync scan', () => {
  it('reports the stale path and version, the risky Security heading, and a clean README on a feature branch', () => {
    const result = scan(makeRepo());
    const readme = result.docs.find((d) => d.path === 'README.md');
    expect(readme).toBeDefined();
    expect(readme!.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
    expect(readme!.stale).toContainEqual({ kind: 'version', old: '1.2.3', new: '1.3.0' });
    expect(readme!.risky_sections).toContain('Security');
    expect(readme!.dirty).toBe(false);
    expect(result.capped).toBe(false);
  });

  it('recognizes Setext risky headings alongside stale path and version findings', () => {
    const cwd = tempDir();
    git(cwd, ['init', '-q', '-b', 'main']);
    write(
      cwd,
      'README.md',
      [
        '# Demo',
        '',
        'Current version v1.2.3.',
        '',
        'Security',
        '--------',
        '',
        'Report issues in `src/old.ts` privately.',
        '',
        'Rationale',
        '=========',
        '',
      ].join('\n'),
    );
    write(cwd, 'package.json', `${JSON.stringify({ name: 'demo', version: '1.2.3' }, null, 2)}\n`);
    write(cwd, 'src/old.ts', 'export const value = 1;\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'base']);
    git(cwd, ['checkout', '-q', '-b', 'feature']);
    git(cwd, ['mv', 'src/old.ts', 'src/new.ts']);
    write(cwd, 'package.json', `${JSON.stringify({ name: 'demo', version: '1.2.4' }, null, 2)}\n`);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'ship']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toEqual(expect.arrayContaining(['Security', 'Rationale']));
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
    expect(readme?.stale).toContainEqual({ kind: 'version', old: '1.2.3', new: '1.2.4' });
  });

  it('collects a multiline Setext heading paragraph before checking risk', () => {
    const cwd = makeRepo();
    write(
      cwd,
      'README.md',
      '# Demo\n\nSecurity\nand privacy\n----------------\n\nEntry point: `src/old.ts`.\n',
    );
    git(cwd, ['add', 'README.md']);
    git(cwd, ['commit', '-q', '-m', 'multiline setext']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toContain('Security and privacy');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('matches Markdown link targets containing balanced parentheses', () => {
    const cwd = tempDir();
    git(cwd, ['init', '-q', '-b', 'main']);
    write(cwd, 'README.md', '# Demo\n');
    write(cwd, 'src/app/(auth)/old.ts', 'export const value = 1;\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'base']);
    git(cwd, ['checkout', '-q', '-b', 'feature']);
    git(cwd, ['mv', 'src/app/(auth)/old.ts', 'src/app/(auth)/new.ts']);
    write(cwd, 'README.md', '# Demo\n\nSee [Source](./src/app/(auth)/old.ts).\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'rename and link']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.stale).toContainEqual({
      kind: 'path',
      old: 'src/app/(auth)/old.ts',
      new: 'src/app/(auth)/new.ts',
    });
  });

  it('unescapes Markdown backslashes in link destinations before matching renamed paths', () => {
    const cwd = tempDir();
    git(cwd, ['init', '-q', '-b', 'main']);
    write(cwd, 'README.md', '# Demo\n');
    write(cwd, 'src/app/(auth)/old.ts', 'export const value = 1;\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'base']);
    git(cwd, ['checkout', '-q', '-b', 'feature']);
    git(cwd, ['mv', 'src/app/(auth)/old.ts', 'src/app/(auth)/new.ts']);
    write(cwd, 'README.md', '# Demo\n\nSee [Auth](./src/app/\\(auth\\)/old.ts).\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'rename and escaped link']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.stale).toContainEqual({
      kind: 'path',
      old: 'src/app/(auth)/old.ts',
      new: 'src/app/(auth)/new.ts',
    });
  });

  it('recognizes risky ATX headings indented by up to three spaces', () => {
    const cwd = makeRepo();
    write(cwd, 'README.md', '# Demo\n\n  ## Security\n\nEntry point: `src/old.ts`.\n');
    git(cwd, ['add', 'README.md']);
    git(cwd, ['commit', '-q', '-m', 'indented security heading']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toContain('Security');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it.each(['- ## Security', '* ## Security', '1. ## Security'])('recognizes risky ATX headings nested in list items (%s)', (heading) => {
    const cwd = makeRepo();
    write(cwd, 'README.md', `# Demo\n\n${heading}\n\nEntry point: \`src/old.ts\`.\n`);
    git(cwd, ['add', 'README.md']);
    git(cwd, ['commit', '-q', '-m', 'list-item security heading']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toContain('Security');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('recognizes a fenced example that begins on a list-item line', () => {
    const cwd = makeRepo();
    write(
      cwd,
      'README.md',
      ['# Demo', '', '- ```ts', '  const example = 1;', '  ```', '', '## Security', '', 'See `src/old.ts`.', ''].join('\n'),
    );
    git(cwd, ['add', 'README.md']);
    git(cwd, ['commit', '-q', '-m', 'list-item fence']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toContain('Security');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('honors ordered-list indentation when closing a fenced example', () => {
    const cwd = makeRepo();
    write(
      cwd,
      'README.md',
      ['# Demo', '', '10. ```ts', '    const example = 1;', '    ```', '', '## Security', '', 'See `src/old.ts`.', ''].join('\n'),
    );
    git(cwd, ['add', 'README.md']);
    git(cwd, ['commit', '-q', '-m', 'ordered-list fence']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toContain('Security');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('recognizes risky headings on ordered-list continuation lines', () => {
    const cwd = makeRepo();
    write(
      cwd,
      'README.md',
      ['# Demo', '', '10. Background', '', '    ## Security', '', '    See `src/old.ts`.', ''].join('\n'),
    );
    git(cwd, ['add', 'README.md']);
    git(cwd, ['commit', '-q', '-m', 'ordered-list continuation heading']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toContain('Security');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('recognizes a risky heading immediately after an ordered-list item line', () => {
    const cwd = makeRepo();
    write(
      cwd,
      'README.md',
      ['# Demo', '', '10. Background', '    ## Security', '', '    See `src/old.ts`.', ''].join('\n'),
    );
    git(cwd, ['add', 'README.md']);
    git(cwd, ['commit', '-q', '-m', 'ordered-list immediate heading']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toContain('Security');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('recognizes a Setext heading indented inside an ordered-list continuation', () => {
    const cwd = makeRepo();
    write(
      cwd,
      'README.md',
      ['# Demo', '', '10. Background', '', '    Security', '    --------', '', '    See `src/old.ts`.', ''].join('\n'),
    );
    git(cwd, ['add', 'README.md']);
    git(cwd, ['commit', '-q', '-m', 'ordered-list setext heading']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toContain('Security');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('recognizes risky ATX headings inside blockquotes', () => {
    const cwd = makeRepo();
    write(cwd, 'README.md', '# Demo\n\n> ## Security\n>\n> Entry point: `src/old.ts`.\n');
    git(cwd, ['add', 'README.md']);
    git(cwd, ['commit', '-q', '-m', 'quoted security heading']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toContain('Security');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('marks a README with an unstaged edit as dirty', () => {
    const cwd = makeRepo();
    appendFileSync(join(cwd, 'README.md'), '\nUnreviewed local note.\n');
    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.dirty).toBe(true);
  });

  it('caps the document list at 30 files and reports capped', () => {
    const cwd = makeRepo();
    for (let i = 0; i < 31; i++) write(cwd, `note-${String(i).padStart(2, '0')}.md`, '# Note\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-qm', 'notes']);
    const result = scan(cwd);
    expect(result.capped).toBe(true);
    expect(result.docs).toHaveLength(30);
  });

  it('reports a mapped page past the 30-file cap when it is passed with --doc', () => {
    const cwd = makeRepo();
    for (let i = 0; i < 31; i++) write(cwd, `note-${String(i).padStart(2, '0')}.md`, '# Note\n');
    write(cwd, 'zz/REFERENCE.md', '# Reference\n\nEntry point: `src/old.ts`.\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'docs']);
    appendFileSync(join(cwd, 'zz/REFERENCE.md'), '\nUnreviewed local note.\n');
    expect(scan(cwd).docs.map((d) => d.path)).not.toContain('zz/REFERENCE.md');
    const result = scan(cwd, ['--doc', 'zz/REFERENCE.md']);
    expect(result.capped).toBe(true);
    expect(result.docs).toHaveLength(31);
    expect(result.docs.find((d) => d.path === 'zz/REFERENCE.md')?.dirty).toBe(true);
    expect(run(cwd, ['scan', '--doc', 'missing.md']).status).toBe(1);
  });

  it('accepts a tracked page at any depth with --doc and still rejects an untracked or outside path', () => {
    const cwd = makeRepo();
    write(cwd, 'skills/map/SKILL.md', '# Map\n\nEntry point: `src/old.ts`.\n');
    write(cwd, 'skills/map/DRAFT.md', '# Draft\n');
    git(cwd, ['add', 'skills/map/SKILL.md']);
    const result = scan(cwd, ['--doc', 'skills/map/SKILL.md']);
    expect(result.docs.map((d) => d.path)).toContain('skills/map/SKILL.md');
    expect(scan(cwd).docs.map((d) => d.path)).not.toContain('skills/map/SKILL.md');
    expect(run(cwd, ['scan', '--doc', 'skills/map/DRAFT.md']).status).toBe(1);
    expect(run(cwd, ['scan', '--doc', '../outside.md']).status).toBe(1);
  });

  it('uses HEAD~1 as the comparison base when the current branch is main', () => {
    const cwd = makeRepo();
    git(cwd, ['checkout', '-q', 'main']);
    git(cwd, ['merge', '-q', '--ff-only', 'feature']);
    const result = scan(cwd);
    expect(result.base).toBe(git(cwd, ['rev-parse', 'HEAD~1']).trim());
    const readme = result.docs.find((d) => d.path === 'README.md');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('compares with the merge base when --base names a branch that moved on after the branch point', () => {
    const cwd = makeRepo();
    git(cwd, ['checkout', '-q', 'main']);
    write(cwd, 'src/added-on-main.ts', 'export const added = 1;\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'main moves on']);
    git(cwd, ['checkout', '-q', 'feature']);

    const result = scan(cwd, ['--base', 'main']);

    expect(result.base).toBe(git(cwd, ['merge-base', 'HEAD', 'main']).trim());
    expect(result.diff_stat).not.toContain('added-on-main');
  });

  it('exits 1 when there is no main, no master, and no remote to compare with', () => {
    const cwd = tempDir();
    git(cwd, ['init', '-q', '-b', 'trunk']);
    write(cwd, 'README.md', README);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'only']);
    const r = run(cwd, ['scan']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('no comparison base');
  });

  it('does not list an untracked markdown file, so an unfinished draft is never edited', () => {
    const cwd = makeRepo();
    write(cwd, 'NOTES.md', '# Draft\n\nMentions `src/old.ts`.\n');
    expect(scan(cwd).docs.map((d) => d.path)).not.toContain('NOTES.md');
  });

  it.each([
    {
      file: 'pyproject.toml',
      before: '[project]\n  version = \'1.2.3\'\n',
      after: '[project]\n  version = \'1.2.4\'\n',
    },
    {
      file: 'Cargo.toml',
      before: '[package]\nname = "demo"\n\tversion = \'1.2.3\'\n',
      after: '[package]\nname = "demo"\n\tversion = \'1.2.4\'\n',
    },
  ])('reads an indented or single-quoted TOML version from $file', ({ file, before, after }) => {
    const cwd = tempDir();
    git(cwd, ['init', '-q', '-b', 'main']);
    write(cwd, 'README.md', '# Demo\n\nCurrent version v1.2.3.\n');
    write(cwd, file, before);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'base']);
    git(cwd, ['checkout', '-q', '-b', 'feature']);
    write(cwd, file, after);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'bump']);

    const result = scan(cwd);
    const readme = result.docs.find((d) => d.path === 'README.md');
    expect(readme?.stale).toContainEqual({ kind: 'version', old: '1.2.3', new: '1.2.4' });
  });

  it('reads the Cargo package version even when a dependency table declares a version first', () => {
    const cwd = tempDir();
    git(cwd, ['init', '-q', '-b', 'main']);
    write(cwd, 'README.md', '# Demo\n\nCurrent version v1.2.3.\n');
    write(
      cwd,
      'Cargo.toml',
      '[dependencies.serde]\nversion = "1.0"\n\n[package]\nname = "demo"\nversion = "1.2.3"\n',
    );
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'base']);
    git(cwd, ['checkout', '-q', '-b', 'feature']);
    write(
      cwd,
      'Cargo.toml',
      '[dependencies.serde]\nversion = "1.0"\n\n[package]\nname = "demo"\nversion = "1.2.4"\n',
    );
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'bump']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.stale).toContainEqual({ kind: 'version', old: '1.2.3', new: '1.2.4' });
  });

  it('reports a deleted source file as a stale path with null replacement', () => {
    const cwd = tempDir();
    git(cwd, ['init', '-q', '-b', 'main']);
    write(cwd, 'README.md', '# Demo\n\nEntry point: `src/deleted.ts`.\n');
    write(cwd, 'src/deleted.ts', 'export const value = 1;\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'base']);
    git(cwd, ['checkout', '-q', '-b', 'feature']);
    unlinkSync(join(cwd, 'src/deleted.ts'));
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'delete source']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.dirty).toBe(false);
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/deleted.ts', new: null });
  });

  it('resolves relative Markdown links from each document before matching renamed paths', () => {
    const cwd = makeRepo();
    write(cwd, 'README.md', '# Demo\n\nSee [source](./src/old.ts).\n');
    write(cwd, 'docs/usage.md', '# Usage\n\nSee [source](../src/old.ts).\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'relative links']);

    const result = scan(cwd);
    const readme = result.docs.find((d) => d.path === 'README.md');
    const usage = result.docs.find((d) => d.path === 'docs/usage.md');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
    expect(usage?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('resolves reference-style link definitions from each document before matching renamed paths', () => {
    const cwd = makeRepo();
    write(cwd, 'README.md', '# Demo\n\nSee [source][impl].\n\n[impl]: ./src/old.ts\n');
    write(cwd, 'docs/usage.md', '# Usage\n\nSee [source][impl].\n\n[impl]: ../src/old.ts\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'reference links']);

    const result = scan(cwd);
    const readme = result.docs.find((d) => d.path === 'README.md');
    const usage = result.docs.find((d) => d.path === 'docs/usage.md');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
    expect(usage?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('ignores parentheses inside a quoted link title when extracting the destination', () => {
    for (const title of ['"parse("', "'parse('"] ) {
      const cwd = makeRepo();
      write(cwd, 'README.md', `# Demo\n\nSee [source](./src/old.ts ${title}).\n`);
      git(cwd, ['add', '-A']);
      git(cwd, ['commit', '-q', '-m', 'quoted link title']);

      const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
      expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
    }
  });

  it('ends a fenced code block inside a blockquote when the blockquote ends', () => {
    const cwd = makeRepo();
    write(cwd, 'README.md', '# Demo\n\n> ```\n> example\n\n## Security\n\nSee `src/old.ts`.\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'quoted fence']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toContain('Security');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it.each([
    '> [auth]: ./src/old.ts',
    '> [auth]:\n>   ./src/old.ts',
  ])('resolves a blockquoted reference-style link definition (%s)', (definition) => {
    const cwd = makeRepo();
    write(cwd, 'README.md', `# Demo\n\n> See [source][auth].\n>\n${definition}\n`);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'blockquoted reference link']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it.each(['`src/old.ts:1`', '`src/old.ts:10-20`'])('detects a line-qualified stale path mention %s', (mention) => {
    const cwd = makeRepo();
    write(cwd, 'README.md', `# Demo\n\nSee ${mention}.\n`);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'line-qualified reference']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.dirty).toBe(false);
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('resolves reference-style link destinations placed on the following line', () => {
    const cwd = makeRepo();
    write(cwd, 'README.md', '# Demo\n\nSee [source][impl].\n\n[impl]:\n  ./src/old.ts\n');
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'multiline reference link']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('skips symlinked Markdown documents instead of treating a dirty target as clean', () => {
    const cwd = makeRepo();
    unlinkSync(join(cwd, 'README.md'));
    write(cwd, 'docs/guide.md', '# Guide\n\nSee `src/old.ts`.\n');
    symlinkSync('docs/guide.md', join(cwd, 'README.md'));
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'symlink readme']);
    appendFileSync(join(cwd, 'docs', 'guide.md'), '\nunstaged edit\n');

    const result = scan(cwd);
    expect(result.docs.map((d) => d.path)).not.toContain('README.md');
    const guide = result.docs.find((d) => d.path === 'docs/guide.md');
    expect(guide?.dirty).toBe(true);
    expect(guide?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it('tracks the opening fence delimiter so inner tilde lines do not hide later risky headings', () => {
    const cwd = makeRepo();
    write(
      cwd,
      'README.md',
      [
        '# Demo',
        '',
        '```markdown',
        '~~~',
        '## Why',
        '```',
        '',
        '## Security',
        '',
        'Entry point: `src/old.ts`.',
        '',
      ].join('\n'),
    );
    git(cwd, ['add', 'README.md']);
    git(cwd, ['commit', '-q', '-m', 'fenced example']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.risky_sections).toContain('Security');
    expect(readme?.risky_sections).not.toContain('Why');
    expect(readme?.stale).toContainEqual({ kind: 'path', old: 'src/old.ts', new: 'src/new.ts' });
  });

  it.each([
    {
      name: 'Cargo workspace.package fallback',
      file: 'Cargo.toml',
      before: '[workspace.package]\nversion = "1.2.3"\n',
      after: '[workspace.package]\nversion = "1.2.4"\n',
    },
    {
      name: 'Poetry tool.poetry fallback',
      file: 'pyproject.toml',
      before: '[tool.poetry]\nversion = "1.2.3"\n',
      after: '[tool.poetry]\nversion = "1.2.4"\n',
    },
    {
      name: 'Cargo package over workspace.package',
      file: 'Cargo.toml',
      before: '[workspace.package]\nversion = "9.9.9"\n\n[package]\nname = "demo"\nversion = "1.2.3"\n',
      after: '[workspace.package]\nversion = "9.9.9"\n\n[package]\nname = "demo"\nversion = "1.2.4"\n',
    },
    {
      name: 'Poetry project over tool.poetry',
      file: 'pyproject.toml',
      before: '[tool.poetry]\nversion = "9.9.9"\n\n[project]\nname = "demo"\nversion = "1.2.3"\n',
      after: '[tool.poetry]\nversion = "9.9.9"\n\n[project]\nname = "demo"\nversion = "1.2.4"\n',
    },
  ])('reads the version from $name and honors precedence', ({ file, before, after }) => {
    const cwd = tempDir();
    git(cwd, ['init', '-q', '-b', 'main']);
    write(cwd, 'README.md', '# Demo\n\nCurrent version v1.2.3.\n');
    write(cwd, file, before);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'base']);
    git(cwd, ['checkout', '-q', '-b', 'feature']);
    write(cwd, file, after);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'bump']);

    const readme = scan(cwd).docs.find((d) => d.path === 'README.md');
    expect(readme?.stale).toContainEqual({ kind: 'version', old: '1.2.3', new: '1.2.4' });
  });

  it('reads a VERSION-file bump and treats a blank VERSION file as having no version finding', () => {
    const bumped = scan(makeVersionFileRepo('1.2.3\n', '1.2.4\n')).docs.find((d) => d.path === 'README.md');
    expect(bumped?.stale).toContainEqual({ kind: 'version', old: '1.2.3', new: '1.2.4' });

    const blank = scan(makeVersionFileRepo('1.2.3\n', '\n')).docs.find((d) => d.path === 'README.md');
    expect(blank?.stale.filter((finding) => finding.kind === 'version')).toEqual([]);
  });

  it('adds a warning when the diff against the base is empty, because the base is HEAD', () => {
    const cwd = makeRepo();
    git(cwd, ['checkout', '-q', 'main']);
    git(cwd, ['merge', '-q', '--ff-only', 'feature']);
    git(cwd, ['checkout', '-q', 'feature']);
    const result = scan(cwd) as ScanResult & { warning?: string };
    expect(result.diff_stat).toBe('');
    expect(result.warning).toContain('--base');
  });

  it('adds no warning when the diff against the base is not empty', () => {
    const result = scan(makeRepo()) as ScanResult & { warning?: string };
    expect(result.warning).toBeUndefined();
  });

  it('uses an explicit --base override and rejects an unresolved base without scan output', () => {
    const cwd = tempDir();
    git(cwd, ['init', '-q', '-b', 'main']);
    write(cwd, 'README.md', '# Demo\n\nCurrent version v1.0.0.\n');
    write(cwd, 'package.json', `${JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2)}\n`);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'old base']);
    const oldBase = git(cwd, ['rev-parse', 'HEAD']).trim();
    write(cwd, 'package.json', `${JSON.stringify({ name: 'demo', version: '1.2.0' }, null, 2)}\n`);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', 'bump']);
    git(cwd, ['checkout', '-q', '-b', 'feature']);

    const inferred = scan(cwd) as ScanResult & { warning?: string };
    expect(inferred.diff_stat).toBe('');
    expect(inferred.warning).toContain('--base');

    const overridden = scan(cwd, ['--base', oldBase]);
    expect(overridden.base).toBe(oldBase);
    expect(overridden.warning).toBeUndefined();
    const readme = overridden.docs.find((d) => d.path === 'README.md');
    expect(readme?.stale).toContainEqual({ kind: 'version', old: '1.0.0', new: '1.2.0' });

    const invalid = run(cwd, ['scan', '--base', 'no-such-ref']);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain('base ref does not resolve to a commit');
    expect(invalid.stdout).toBe('');
  });

  it('exits 1 on an unknown option', () => {
    const r = run(makeRepo(), ['scan', '--bogus']);
    expect(r.status).toBe(1);
  });
});

describe('doc-sync pr-section', () => {
  it('gives the same body when run twice and keeps a single marker pair', () => {
    const cwd = tempDir();
    write(cwd, 'body.md', '## Summary\n\nChanges the entry point.\n');
    write(cwd, 'section.md', '## Documentation sync\n\nREADME points to src/new.ts.\n');

    const first = run(cwd, ['pr-section', '--body-file', 'body.md', '--section-file', 'section.md']);
    expect(first.status, first.stderr).toBe(0);
    write(cwd, 'body-after-first.md', first.stdout);

    const second = run(cwd, ['pr-section', '--body-file', 'body-after-first.md', '--section-file', 'section.md']);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    expect(first.stdout.split(START)).toHaveLength(2);
    expect(first.stdout.split(END)).toHaveLength(2);
    expect(first.stdout).toContain('README points to src/new.ts.');
  });

  it('replaces the text between an existing marker pair', () => {
    const cwd = tempDir();
    write(cwd, 'body.md', `Intro\n\n${START}\nold text\n${END}\n\nOutro\n`);
    write(cwd, 'section.md', 'new text\n');
    const r = run(cwd, ['pr-section', '--body-file', 'body.md', '--section-file', 'section.md']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`Intro\n\n${START}\nnew text\n${END}\n\nOutro\n`);
  });

  it('exits 1 when the body has duplicated marker pairs', () => {
    const cwd = tempDir();
    write(cwd, 'body.md', `${START}\na\n${END}\n${START}\nb\n${END}\n`);
    write(cwd, 'section.md', 'text\n');
    const r = run(cwd, ['pr-section', '--body-file', 'body.md', '--section-file', 'section.md']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('incomplete or duplicated');
  });

  it('exits 1 when the section itself carries a marker', () => {
    const cwd = tempDir();
    write(cwd, 'body.md', '## Summary\n');
    write(cwd, 'section.md', `${START}\n`);
    const r = run(cwd, ['pr-section', '--body-file', 'body.md', '--section-file', 'section.md']);
    expect(r.status).toBe(1);
    expect(readFileSync(join(cwd, 'body.md'), 'utf8')).toBe('## Summary\n');
  });
});

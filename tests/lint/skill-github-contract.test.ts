import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');

// Stands in for gh: writes its argv NUL-separated and copies the --body-file.
const GH_STUB = [
  '#!/bin/sh',
  'printf \'%s\\0\' "$@" > "$GH_CAPTURE"',
  'while [ "$#" -gt 0 ]; do',
  '  if [ "$1" = --body-file ]; then cp "$2" "$GH_CAPTURE.body"; fi',
  '  shift',
  'done',
  '',
].join('\n');

function read(path: string): string {
  return readFileSync(join(REPO_ROOT, path), 'utf8');
}

// The one sh block of issue-create step 7, without the three-space list indent of the Markdown.
function issueCreateBlock(text: string): string {
  const match = /```sh\n([\s\S]*?)```/.exec(text);
  if (match === null) throw new Error('issue-create SKILL.md has no sh block');
  return match[1].replace(/^ {3}/gm, '');
}

describe('issue-create skill contract', () => {
  const text = read('skills/issue-create/SKILL.md');

  it('writes the body to a temporary file, passes it with --body-file, and removes it on error', () => {
    expect(issueCreateBlock(text)).toMatch(/mktemp[\s\S]*trap 'rm -f[^\n]*EXIT[\s\S]*gh issue create[^\n]*--body-file "\$body_file"/);
  });

  it('asks the user to agree to the draft before gh issue create runs', () => {
    const create = text.lastIndexOf('gh issue create --repo "<repo>" --title');
    const gate = text.indexOf('**Show and wait.**');
    expect(create).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(0);
    expect(text.slice(gate, create)).toMatch(/do not create it until the user agrees/);
    expect(text).toContain('Never create an issue without the agreement');
  });

  it.skipIf(process.platform === 'win32')('hands gh a title, body and label with shell syntax unchanged', () => {
    const title = "Bug $(touch PWNED) `touch PWNED2` it's\nsecond line";
    const body = 'Body $(touch PWNED) `touch PWNED2` $HOME';
    const script = issueCreateBlock(text)
      .replace('<agreed title>', () => title)
      .replace('<agreed body>', () => body)
      .replace("[--label '<label>']", () => "--label 'it'\\''s label'");
    const work = mkdtempSync(join(tmpdir(), 'issue-create-'));
    try {
      const stub = join(work, 'bin');
      mkdirSync(stub);
      writeFileSync(join(stub, 'gh'), GH_STUB, { mode: 0o755 });
      execFileSync('sh', ['-c', script], {
        cwd: work,
        env: { ...process.env, PATH: `${stub}:${process.env.PATH ?? ''}`, GH_CAPTURE: join(work, 'argv') },
      });
      const args = readFileSync(join(work, 'argv'), 'utf8').split('\0');
      expect(args.slice(0, 2)).toEqual(['issue', 'create']);
      expect(args[args.indexOf('--title') + 1]).toBe(title);
      expect(args[args.indexOf('--label') + 1]).toBe("it's label");
      expect(readFileSync(join(work, 'argv.body'), 'utf8')).toBe(`${body}\n`);
      expect(existsSync(join(work, 'PWNED'))).toBe(false);
      expect(existsSync(join(work, 'PWNED2'))).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('does not carry the gemini-cli maintainer-only label', () => {
    expect(text).not.toContain('maintainer only');
  });
});

describe('effort-estimate skill contract', () => {
  const text = read('skills/effort-estimate/SKILL.md');
  // The body after the closing '---' of the frontmatter, where the rules are (the description repeats one).
  const body = text.slice(text.indexOf('\n---', 3) + 4);

  it('returns the effort JSON with one of the three estimates', () => {
    expect(text).toContain('"effort_estimate"');
    expect(text).toContain('"effort_reasoning"');
    for (const level of ['SMALL', 'MEDIUM', 'LARGE']) {
      expect(text).toContain(level);
    }
  });

  it('never rates an intermittent, platform- or environment-bound bug SMALL', () => {
    expect(body).toMatch(/An intermittent, flaky, platform-specific or environment-specific bug \(tmux, Windows, IDE\) is never SMALL/);
  });

  it('reads the OMC level reference and the architecture doc, and asks explore when exploration output is missing', () => {
    expect(body).toContain('references/effort-levels.md');
    expect(body).toContain('docs/ARCHITECTURE.md');
    expect(body).toContain('If there is no exploration result, run `explore`');
    expect(existsSync(join(REPO_ROOT, 'skills/effort-estimate/references/effort-levels.md'))).toBe(true);
    expect(existsSync(join(REPO_ROOT, 'docs/ARCHITECTURE.md'))).toBe(true);
  });
});

describe('pr-reviewers domain step', () => {
  const text = read('skills/pr-reviewers/SKILL.md');

  it('builds the domain file list with mktemp', () => {
    expect(text).toContain('mktemp');
  });

  it('passes the domain file list to plan --domain-files inside the plan command block', () => {
    const plan = /```sh\n([\s\S]*?reviewer-plan\.mjs" plan[\s\S]*?)```/.exec(text);
    expect(plan).not.toBeNull();
    expect(plan![1]).toMatch(/--domain-files "\$domain_files"/);
  });

  it('gathers the domain without asking the user questions', () => {
    expect(text).toMatch(/do not ask/i);
  });
});

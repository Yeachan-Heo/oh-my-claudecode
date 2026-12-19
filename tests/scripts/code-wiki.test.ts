// Tests of skills/code-wiki/scripts/verify-wiki.mjs. Each case runs the script in a child process against a temporary
// git repository and a temporary wiki directory, so the verifier reads real files, the real HEAD and real exit codes.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'skills', 'code-wiki', 'scripts', 'verify-wiki.mjs');

type Problem = { file: string; line: number; kind: string };
type Report = { ok: boolean; problems: Problem[] };

let tmp: string;
let repo: string;
let wiki: string;
let head: string;

function git(args: string[]): string {
  const result = spawnSync('git', ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], {
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function writeFile(path: string, content: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

// A wiki whose every check passes: one module page citing a real line, a README linking that page, and a state file
// that names the repository's HEAD. Each case overrides the pieces it breaks.
function writeWiki(overrides: { auth?: string; readme?: string; state?: string } = {}): void {
  writeFile(join(wiki, 'README.md'), overrides.readme ?? '# Demo\n\n| Module | Purpose |\n|---|---|\n| [`auth`](modules/auth.md) | Login |\n');
  writeFile(join(wiki, 'modules', 'auth.md'), overrides.auth ?? '# Module: auth\n\nLogin lives in `src/auth/auth.ts:1`.\n');
  writeFile(join(wiki, '.codewiki-state.json'), overrides.state ?? JSON.stringify({ source_sha: head }));
}

function run(args: string[] = [wiki, '--root', repo]): { status: number | null; report: Report | null } {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  let report: Report | null = null;
  try {
    report = JSON.parse(result.stdout) as Report;
  } catch {
    report = null;
  }
  return { status: result.status, report };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'omc-code-wiki-'));
  repo = join(tmp, 'repo');
  wiki = join(tmp, 'wiki');
  mkdirSync(repo);
  mkdirSync(wiki);
  git(['init', '-q']);
  writeFile(join(repo, 'src', 'auth', 'auth.ts'), 'export const login = () => true;\n');
  git(['add', 'src/auth/auth.ts']);
  git(['commit', '-q', '-m', 'init']);
  head = git(['rev-parse', 'HEAD']);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('code-wiki verify-wiki.mjs', () => {
  it('passes a wiki whose links, citations, diagrams and state all check out', () => {
    writeWiki();
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('reports a backticked path that is missing and an unbalanced Mermaid bracket', () => {
    writeWiki({
      auth: '# Module: auth\n\nSee `src/auth/missing.ts`.\n\n```mermaid\nflowchart TD\n    A[Start --> B[End]\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(1);
    const kinds = report?.problems.map((problem) => problem.kind) ?? [];
    expect(kinds).toContain('path_missing');
    expect(kinds).toContain('mermaid_unbalanced');
    expect(report?.problems.find((problem) => problem.kind === 'mermaid_unbalanced')?.file).toBe('modules/auth.md');
  });

  it('reports a state file whose source SHA is not the repository HEAD', () => {
    writeWiki({ state: JSON.stringify({ source_sha: '0'.repeat(40) }) });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: '.codewiki-state.json', line: 0, kind: 'state_stale' }]);
  });

  it('reports a README link to a module page that does not exist', () => {
    writeWiki({ readme: '# Demo\n\n| Module | Purpose |\n|---|---|\n| [`billing`](modules/billing.md) | Invoices |\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'README.md', line: 5, kind: 'module_missing' }]);
  });

  it('reports a Mermaid block whose first line is not a known diagram type', () => {
    writeWiki({ auth: '# Module: auth\n\n```mermaid\nnotADiagram TD\n    A --> B\n```\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'modules/auth.md', line: 3, kind: 'mermaid_unknown_type' }]);
  });

  it('reports a Mermaid flowchart with more than 50 nodes', () => {
    const nodes = Array.from({ length: 51 }, (_, index) => `    N${index}[Node ${index}]`).join('\n');
    writeWiki({ auth: `# Module: auth\n\n\`\`\`mermaid\nflowchart LR\n${nodes}\n\`\`\`\n` });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems.map((problem) => problem.kind)).toEqual(['mermaid_too_many_nodes']);
  });

  it('reports a citation whose line is past the end of the cited file', () => {
    writeWiki({ auth: '# Module: auth\n\nSee `src/auth/auth.ts:999`.\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'modules/auth.md', line: 3, kind: 'line_out_of_range' }]);
  });

  it('reports a Mermaid fence that is never closed', () => {
    writeWiki({ auth: '# Module: auth\n\n```mermaid\nflowchart TD\n    A --> B\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'modules/auth.md', line: 3, kind: 'mermaid_unterminated' }]);
  });

  it('exits 2 without a wiki directory argument', () => {
    const { status, report } = run([]);
    expect(status).toBe(2);
    expect(report).toBeNull();
  });
});

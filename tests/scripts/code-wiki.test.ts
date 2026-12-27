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

// One valid diagram of each type the templates use: a flowchart, a sequence diagram and a class diagram.
const DIAGRAMS_OK = [
  '# Diagrams',
  '',
  '```mermaid',
  'flowchart TD',
  '    User([User]) --> Entry[Entry Point]',
  '    Entry --> Core[Core Engine]',
  '    Core --> Store[(Database)]',
  '    Core --> Ext{{External API}}',
  '```',
  '',
  '```mermaid',
  'sequenceDiagram',
  '    participant User',
  '    participant CLI',
  '    User->>CLI: submits a request',
  '    CLI-->>User: output',
  '```',
  '',
  '```mermaid',
  'classDiagram',
  '    class Agent {',
  '        +string name',
  '        +chat(message) string',
  '    }',
  '    class Tool {',
  '        <<interface>>',
  '        +execute(args) any',
  '    }',
  '    Agent --> Tool : uses',
  '```',
  '',
].join('\n');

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
// `state: null` writes no state file.
function writeWiki(overrides: { auth?: string; readme?: string; state?: string | null; diagrams?: string } = {}): void {
  writeFile(join(wiki, 'README.md'), overrides.readme ?? '# Demo\n\n| Module | Purpose |\n|---|---|\n| [`auth`](modules/auth.md) | Login |\n');
  writeFile(join(wiki, 'modules', 'auth.md'), overrides.auth ?? '# Module: auth\n\nLogin lives in `src/auth/auth.ts:1`.\n');
  writeFile(join(wiki, 'diagrams', 'overview.md'), overrides.diagrams ?? DIAGRAMS_OK);
  const state = overrides.state === undefined ? JSON.stringify({ source_sha: head }) : overrides.state;
  if (state !== null) writeFile(join(wiki, '.codewiki-state.json'), state);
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

  it('accepts an erDiagram and a sequence diagram with an async arrow and a numbered message', () => {
    writeWiki({
      auth: '# Module: auth\n\n```mermaid\nerDiagram\n    CUSTOMER ||--o{ ORDER : places\n```\n\n```mermaid\nsequenceDiagram\n    A->>B: 1) validate\n    B-)A: done\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('accepts an asymmetric flowchart shape', () => {
    writeWiki({ auth: '# Module: auth\n\n```mermaid\nflowchart TD\n    A>Async job] --> B[Done]\n```\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('accepts a flowchart of exactly 50 nodes', () => {
    const nodes = Array.from({ length: 50 }, (_, index) => `    N${index}[Node ${index}]`).join('\n');
    writeWiki({ auth: `# Module: auth\n\n\`\`\`mermaid\nflowchart LR\n${nodes}\n\`\`\`\n` });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('does not count edge labels of a flowchart as nodes', () => {
    const edges = Array.from({ length: 49 }, (_, index) => `    N${index} -- edge${index} --> N${index + 1}`).join('\n');
    writeWiki({ auth: `# Module: auth\n\n\`\`\`mermaid\nflowchart LR\n${edges}\n\`\`\`\n` });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('does not count class members of a class diagram as nodes', () => {
    const types = Array.from({ length: 10 }, (_, index) => {
      const members = Array.from({ length: 6 }, (__, member) => `        +field${index}_${member} string`).join('\n');
      return `    class Type${index} {\n${members}\n    }`;
    }).join('\n');
    writeWiki({ auth: `# Module: auth\n\n\`\`\`mermaid\nclassDiagram\n${types}\n\`\`\`\n` });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('does not check citations or Mermaid inside a fenced code block of a module page', () => {
    writeWiki({
      auth: '# Module: auth\n\n```ts\nconst path = "src/auth/missing.ts";\n// see src/auth/auth.ts:999\n```\n\n````md\nExample: `src/auth/missing.ts` and `src/auth/auth.ts:999`\n```mermaid\nnotadiagram\n```\n````\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('does not read host:port text as a citation of a missing file', () => {
    writeWiki({
      auth: '# Module: auth\n\nListens on `127.0.0.1:8080` and `0.0.0.0:8080`, talks to `cache.internal:6379` and `api.example.com:443`.\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('does not flag a backticked path whose first segment is not a directory of the repository', () => {
    writeWiki({ auth: '# Module: auth\n\nWritten at runtime to `dist/index.js` and `.omc/state/x.json`.\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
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

  it('reads a CRLF page line by line: an unterminated Mermaid fence is reported at its own line', () => {
    writeWiki({ auth: '# Module: auth\r\n\r\n```mermaid\r\nflowchart TD\r\n    A --> B\r\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'modules/auth.md', line: 3, kind: 'mermaid_unterminated' }]);
  });

  it('reads a CRLF page line by line: an unbalanced Mermaid bracket is reported', () => {
    writeWiki({ auth: '# Module: auth\r\n\r\n```mermaid\r\nflowchart TD\r\n    A[x --> B\r\n```\r\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'modules/auth.md', line: 5, kind: 'mermaid_unbalanced' }]);
  });

  it('does not check a CRLF code block as prose', () => {
    writeWiki({ auth: '# Module: auth\r\n\r\n```ts\r\nSee `src/auth/brak.ts:999`\r\n```\r\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('closes a tilde block only with a tilde line, so a backtick line inside it is code', () => {
    writeWiki({ auth: '# Module: auth\n\n~~~ts\n```\nSee `src/auth/brak.ts:999`\n~~~\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('reads a line that opens with an inline ``` code span as prose, not as a fence', () => {
    writeWiki({ auth: '# Module: auth\n\n```x``` is code, see `src/auth/brak.ts:999`.\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'modules/auth.md', line: 3, kind: 'path_missing' }]);
  });

  it('reports a backticked route path that does not exist, with [id] and [[...slug]] segments', () => {
    writeFile(join(repo, 'app', '[id]', 'page.tsx'), 'export {};\n');
    writeWiki({ auth: '# Module: auth\n\nGone: `app/[id]/brak.tsx` and `app/[[...slug]]/brak.tsx`.\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([
      { file: 'modules/auth.md', line: 3, kind: 'path_missing' },
      { file: 'modules/auth.md', line: 3, kind: 'path_missing' },
    ]);
  });

  it('reports a Mermaid fence that is never closed', () => {
    writeWiki({ auth: '# Module: auth\n\n```mermaid\nflowchart TD\n    A --> B\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'modules/auth.md', line: 3, kind: 'mermaid_unterminated' }]);
  });

  it('does not let a three-backtick line close a four-backtick block', () => {
    writeWiki({ auth: '# Module: auth\n\n````md\n```\nSee `src/auth/brak.ts:999`\n````\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('reports an open plain block and still checks the citations after it', () => {
    writeWiki({ auth: '# Module: auth\n\n```ts\nconst x = 1;\n\nSee `src/auth/brak.ts:999`.\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([
      { file: 'modules/auth.md', line: 3, kind: 'fence_unterminated' },
      { file: 'modules/auth.md', line: 6, kind: 'path_missing' },
    ]);
  });

  it('checks a README link with ./ or a #fragment against the module pages', () => {
    writeWiki({ readme: '# Demo\n\n- [Auth](./modules/auth.md#login)\n- [Billing](./modules/billing.md#api)\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'README.md', line: 4, kind: 'module_missing' }]);
  });

  it('accepts route segments such as [id], (group), @scope and +page in a citation', () => {
    writeFile(join(repo, 'app', '[id]', 'page.tsx'), 'export {};\n');
    writeFile(join(repo, 'app', '(group)', 'layout.tsx'), 'export {};\n');
    writeFile(join(repo, 'packages', '@scope', 'a.ts'), 'export {};\n');
    writeFile(join(repo, 'routes', '+page.svelte'), '<h1>x</h1>\n');
    writeWiki({
      auth: '# Module: auth\n\nRoutes: app/[id]/page.tsx:1, app/(group)/layout.tsx:1, packages/@scope/a.ts:1 and routes/+page.svelte:1.\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('reports a route-segment citation whose line is past the end of the file', () => {
    writeFile(join(repo, 'app', '[id]', 'page.tsx'), 'export {};\n');
    writeWiki({ auth: '# Module: auth\n\nSee app/[id]/page.tsx:99.\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'modules/auth.md', line: 3, kind: 'line_out_of_range' }]);
  });

  it('reports a citation that climbs out of the repository with ../../', () => {
    writeWiki({ auth: '# Module: auth\n\nSee ../../secret.ts:1.\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'modules/auth.md', line: 3, kind: 'path_missing' }]);
  });

  it('exits 2 without a wiki directory argument', () => {
    const { status, report } = run([]);
    expect(status).toBe(2);
    expect(report).toBeNull();
  });

  it('checks the Mermaid blocks of diagrams/ pages', () => {
    writeWiki({ diagrams: '# Broken\n\n```mermaid\nnotADiagram\n    A --> B\n```\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'diagrams/overview.md', line: 3, kind: 'mermaid_unknown_type' }]);
  });

  it('reports a missing state file', () => {
    writeWiki({ state: null });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: '.codewiki-state.json', line: 0, kind: 'state_missing' }]);
  });

  it('reports a state file that is not JSON', () => {
    writeWiki({ state: '{not json' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: '.codewiki-state.json', line: 0, kind: 'state_invalid' }]);
  });

  it('reports head_unavailable when the root is not a git repository', () => {
    const plain = join(tmp, 'plain');
    mkdirSync(plain);
    writeWiki({ auth: '# Module: auth\n\nLogin.\n' });
    const { status, report } = run([wiki, '--root', plain]);
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: '.codewiki-state.json', line: 0, kind: 'head_unavailable' }]);
  });

  it('checks module links only in the README', () => {
    writeWiki({ auth: '# Module: auth\n\nSee [`billing`](modules/nope.md).\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('reports a Key Files bullet whose path has an unknown top-level directory', () => {
    writeWiki({ auth: '# Module: auth\n\n## Key Files\n\n- [`libs/auth/login.ts`](libs/auth/login.ts) - login\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'modules/auth.md', line: 5, kind: 'path_missing' }]);
  });

  it('does not check a list item outside the Key Files section', () => {
    writeWiki({ auth: '# Module: auth\n\n## Public API\n\n- `libs/auth/login.ts` - login\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('reports a Key Files bullet that names a missing file at the repository root', () => {
    writeWiki({ auth: '# Module: auth\n\n## Key Files\n\n- [`missing.ts`](missing.ts) - entry\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'modules/auth.md', line: 5, kind: 'path_missing' }]);
  });

  it('accepts a Key Files bullet that names an existing file at the repository root', () => {
    writeFile(join(repo, 'index.ts'), 'export {};\n');
    writeWiki({ auth: '# Module: auth\n\n## Key Files\n\n- [`index.ts`](index.ts) - entry\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('does not check a bare root file name in prose outside the Key Files section', () => {
    writeWiki({ auth: '# Module: auth\n\n## Public API\n\n- `missing.ts` - entry\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('skips a README module link inside a closed fenced code block and reports one outside it', () => {
    writeWiki({ readme: '# Demo\n\n```md\n[Billing](modules/billing.md)\n```\n\n- [Invoices](modules/invoices.md)\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([{ file: 'README.md', line: 7, kind: 'module_missing' }]);
  });

  it('accepts a flowchart decision node whose label holds a comparison', () => {
    writeWiki({ auth: '# Module: auth\n\n```mermaid\nflowchart TD\n    B{is n>0?} -->|yes| C[Done]\n```\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('checks citations that start with . or ./ against the repository', () => {
    writeFile(join(repo, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
    writeWiki({
      auth: '# Module: auth\n\nCI `.github/workflows/ci.yml:1`, gone `.github/workflows/nope.yml:1`, entry `./src/auth/auth.ts:999`.\n',
    });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report?.problems).toEqual([
      { file: 'modules/auth.md', line: 3, kind: 'path_missing' },
      { file: 'modules/auth.md', line: 3, kind: 'line_out_of_range' },
    ]);
  });

  it('checks citations only on module pages, not on the README', () => {
    writeWiki({ readme: '# Demo\n\nSee `src/auth/missing.ts:3`.\n\n| Module | Purpose |\n|---|---|\n| [`auth`](modules/auth.md) | Login |\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });
});

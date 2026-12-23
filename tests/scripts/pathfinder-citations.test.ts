// Tests of skills/pathfinder/scripts/check-citations.mjs. Each case runs the script in a child process against
// a temporary repository and a temporary artifact directory, so the checker reads real files and real exit codes.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const SCRIPT = join(REPO_ROOT, 'skills', 'pathfinder', 'scripts', 'check-citations.mjs');

type Problem = { file: string; line: number; kind: string };
type Report = { ok: boolean; problems: Problem[] };

interface Artifacts {
  features: string;
  flowchart: string;
  duplication: string;
  proposal: string;
}

const VALID: Artifacts = {
  features: '# Features\n\n- Start: `src/a.ts:3`\n',
  flowchart: [
    '# Start flow',
    '',
    '```mermaid',
    'flowchart TD',
    '  A["Start<br/>src/a.ts:3"] --> B["Next<br/>src/a.ts:10-10"]',
    '```',
    '',
  ].join('\n'),
  duplication: [
    '# Duplication',
    '',
    '### Config readers',
    '',
    '- `src/a.ts:3` reads the config',
    '- `src/a.ts:10-10` reads the config again',
    '',
  ].join('\n'),
  proposal: '# Proposal\n\nNew module: `src/new.ts:1`\n',
};

let tmp: string;
let repo: string;
let art: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'pathfinder-citations-'));
  repo = join(tmp, 'repo');
  art = join(tmp, 'artifacts');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(join(art, '01-flowcharts'), { recursive: true });
  // Ten lines, so `src/a.ts:10` is the last valid line and `src/a.ts:11` is out of range.
  writeFileSync(
    join(repo, 'src', 'a.ts'),
    Array.from({ length: 10 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n',
  );
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function writeArtifacts(overrides: Partial<Artifacts>): void {
  const files = { ...VALID, ...overrides };
  writeFileSync(join(art, '00-features.md'), files.features);
  writeFileSync(join(art, '01-flowcharts', 'main.md'), files.flowchart);
  writeFileSync(join(art, '02-duplication-report.md'), files.duplication);
  writeFileSync(join(art, '03-unified-proposal.md'), files.proposal);
}

function run(): { status: number | null; report: Report } {
  const r = spawnSync(process.execPath, [SCRIPT, art, '--root', repo], { encoding: 'utf8' });
  return { status: r.status, report: JSON.parse(r.stdout) as Report };
}

describe('pathfinder check-citations.mjs', () => {
  it('reports a citation that leaves the root through .. as missing-file, even when that file exists', () => {
    writeFileSync(join(tmp, 'outside.ts'), 'a\nb\nc\n');
    writeArtifacts({ features: '# Features\n\n- Out: `src/../../outside.ts:1`\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.problems).toContainEqual(expect.objectContaining({ kind: 'missing-file' }));
  });

  it('reports an absolute citation to an existing file as missing-file', () => {
    writeFileSync(join(tmp, 'outside.ts'), 'a\nb\nc\n');
    writeArtifacts({ features: `# Features\n\n- Abs: \`${join(tmp, 'outside.ts')}:1\`\n` });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.problems).toContainEqual(expect.objectContaining({ kind: 'missing-file' }));
  });

  it('accepts a point citation, a range, node labels and a proposal citing a new file', () => {
    writeArtifacts({});
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('accepts an EOF-terminated final flowchart block when every node is cited', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] --> B["Next<br/>src/a.ts:10-10"]\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('accepts semicolon-separated Mermaid statements when every node is cited', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD; A["Start<br/>src/a.ts:3"] --> B["Next<br/>src/a.ts:10-10"]\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('ignores semicolons inside Mermaid comment lines', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  %% Main entry; TODO\n  A["Start<br/>src/a.ts:3"] --> B["Next<br/>src/a.ts:10-10"]\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('ignores code-like text inside Mermaid edge labels', () => {
    writeArtifacts({
      flowchart: [
        '```mermaid',
        'flowchart TD',
        '  A["Start<br/>src/a.ts:3"] -->|"parse(input)"| B["Next<br/>src/a.ts:10-10"]',
        '  B -- transform(input) --> C["Done<br/>src/a.ts:10-10"]',
        '```',
        '',
      ].join('\n'),
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('accepts numeric Mermaid node identifiers when every node is cited', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  1["Start<br/>src/a.ts:3"] --> 2["Next<br/>src/a.ts:10-10"]\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('accepts whitespace-free edges after ids ending in x or o and cited asymmetric nodes', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  box["Start<br/>src/a.ts:3"]-->B>Next<br/>src/a.ts:10-10]\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('accepts a cited Mermaid node whose quoted label spans physical lines', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A["Line one<br/>src/a.ts:1\nline two"] --> B["Next<br/>src/a.ts:2"]\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('accepts a cited property-style Mermaid node declaration', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] --> B@{ shape: rect, label: "Next<br/>src/a.ts:10-10" }\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('accepts cited Mermaid flowcharts with edge IDs and edge animation metadata', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] e1@--> B["Next<br/>src/a.ts:10-10"]\n  e1@{ animate: true }\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('does not treat quoted node labels containing comparison text as asymmetric nodes', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A["x>items[i]<br/>src/a.ts:1"]\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('accepts cited Mermaid flowcharts with subgraph declarations and group edges', () => {
    writeArtifacts({
      flowchart: [
        '```mermaid',
        'flowchart TD',
        '  subgraph SG["Group<br/>src/a.ts:1"]',
        '    A["Start<br/>src/a.ts:3"]',
        '  end',
        '  SG --> B["Next<br/>src/a.ts:10-10"]',
        '```',
        '',
      ].join('\n'),
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it('accepts a cited property-style Mermaid node whose quoted label contains braces', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A@{ shape: rect, label: "parse {}<br/>src/a.ts:1" }\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it.each(['-- on-error -->', '== on-error ==>', '-. on-error .->'])(
    'strips hyphenated inline Mermaid edge labels (%s) before collecting node references',
    (label) => {
      writeArtifacts({
        flowchart: `\`\`\`mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] ${label} B["Next<br/>src/a.ts:10-10"]\n\`\`\`\n`,
      });
      const { status, report } = run();
      expect(status).toBe(0);
      expect(report).toEqual({ ok: true, problems: [] });
    },
  );

  it.each(['-- calls ---', '== calls ===', '-. calls .-'])(
    'strips inline labels on open Mermaid links (%s) before collecting node references',
    (label) => {
      writeArtifacts({
        flowchart: `\`\`\`mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] ${label} B["Next<br/>src/a.ts:10-10"]\n\`\`\`\n`,
      });
      const { status, report } = run();
      expect(status).toBe(0);
      expect(report).toEqual({ ok: true, problems: [] });
    },
  );

  it.each([
    ['-- calls --->', '-->'],
    ['== calls ===>', '==>'],
    ['-- calls ---', '-->'],
    ['== calls ===', '==>'],
    ['-- calls --x', '-->'],
    ['-- calls --o', '-->'],
  ])('does not let inline-label stripping cross a lengthened arrow %s', (firstEdge, secondEdge) => {
    writeArtifacts({
      flowchart: [
        '```mermaid',
        'flowchart TD',
        '  A["Start<br/>src/a.ts:1"]',
        '  C["Done<br/>src/a.ts:3"]',
        `  A ${firstEdge} B ${secondEdge} C`,
        '```',
        '',
      ].join('\n'),
    });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.problems).toContainEqual(
      expect.objectContaining({ file: join('01-flowcharts', 'main.md'), kind: 'node-no-citation' }),
    );
  });

  it.each([
    ['~~~', '~~~'],
    ['````', '````'],
  ])('recognizes %s Mermaid fences and validates or accepts their flowcharts', (open, close) => {
    writeArtifacts({
      flowchart: [
        '```mermaid',
        'flowchart TD',
        '  A["Start<br/>src/a.ts:1"]',
        '```',
        '',
        `${open}mermaid`,
        'flowchart TD',
        '  Uncited --> B["Done<br/>src/a.ts:3"]',
        close,
        '',
      ].join('\n'),
    });
    const uncited = run();
    expect(uncited.status).toBe(1);
    expect(uncited.report.problems).toContainEqual(
      expect.objectContaining({ file: join('01-flowcharts', 'main.md'), kind: 'node-no-citation' }),
    );

    writeArtifacts({
      flowchart: [
        `${open}mermaid`,
        'flowchart TD',
        '  A["Start<br/>src/a.ts:1"]',
        close,
        '',
      ].join('\n'),
    });
    const accepted = run();
    expect(accepted.status).toBe(0);
    expect(accepted.report).toEqual({ ok: true, problems: [] });
  });

  it('accepts Mermaid YAML frontmatter before the flowchart', () => {
    writeArtifacts({
      flowchart: [
        '```mermaid',
        '---',
        'title: Overview',
        '---',
        'flowchart TD',
        '  A["Start<br/>src/a.ts:3"] --> B["Next<br/>src/a.ts:10-10"]',
        '```',
        '',
      ].join('\n'),
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it.each(['A --- B --> C', 'A === B ==> C', 'A -.- B -.-> C'])(
    'does not strip chained open edges as inline labels: %s',
    (chain) => {
      writeArtifacts({
        flowchart: [
          '```mermaid',
          'flowchart TD',
          '  A["Start<br/>src/a.ts:1"]',
          '  C["Done<br/>src/a.ts:3"]',
          `  ${chain}`,
          '```',
          '',
        ].join('\n'),
      });
      const { status, report } = run();
      expect(status).toBe(1);
      expect(report.problems).toContainEqual(
        expect.objectContaining({ file: join('01-flowcharts', 'main.md'), line: 5, kind: 'node-no-citation' }),
      );
    },
  );

  it('does not strip inline-edge-like text inside quoted node labels', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A["Run -- flag"] --> B["Done<br/>src/a.ts:1"]\n```\n',
    });
    const uncited = run();
    expect(uncited.status).toBe(1);
    expect(uncited.report.problems).toContainEqual(
      expect.objectContaining({ file: join('01-flowcharts', 'main.md'), kind: 'node-no-citation' }),
    );

    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A["Run -- flag<br/>src/a.ts:1"] --> B["Done<br/>src/a.ts:3"]\n```\n',
    });
    const cited = run();
    expect(cited.status).toBe(0);
    expect(cited.report).toEqual({ ok: true, problems: [] });
  });

  it.each(['-..->', '-...->'])(
    'reports an uncited node reachable only across the variable-length dotted arrow %s',
    (arrow) => {
      writeArtifacts({
        flowchart: `\`\`\`mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:1"]${arrow}B\n\`\`\`\n`,
      });
      const uncited = run();
      expect(uncited.status).toBe(1);
      expect(uncited.report.problems).toContainEqual(
        expect.objectContaining({ file: join('01-flowcharts', 'main.md'), kind: 'node-no-citation' }),
      );

      writeArtifacts({
        flowchart: `\`\`\`mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:1"]${arrow}B["Next<br/>src/a.ts:3"]\n\`\`\`\n`,
      });
      const cited = run();
      expect(cited.status).toBe(0);
      expect(cited.report).toEqual({ ok: true, problems: [] });
    },
  );

  it('preserves a cited node across a label-free property update', () => {
    writeArtifacts({
      flowchart: [
        '```mermaid',
        'flowchart TD',
        '  A["Start<br/>src/a.ts:1"]',
        '  A@{ shape: rect }',
        '```',
        '',
      ].join('\n'),
    });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });

    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A@{ shape: rect }\n```\n',
    });
    const missing = run();
    expect(missing.status).toBe(1);
    expect(missing.report.problems).toContainEqual(
      expect.objectContaining({ file: join('01-flowcharts', 'main.md'), kind: 'node-no-citation' }),
    );
  });

  it.each([
    ['subroutine', 'A[["Evaluate items[i]<br/>src/a.ts:1"]]'],
    ['double-circle', 'A(("call(items[i])<br/>src/a.ts:1"))'],
  ])('accepts a cited %s Mermaid node whose quoted label contains delimiters', (_name, node) => {
    writeArtifacts({ flowchart: `\`\`\`mermaid\nflowchart TD\n  ${node}\n\`\`\`\n` });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report).toEqual({ ok: true, problems: [] });
  });

  it("keeps an apostrophe in an unquoted subgraph label from swallowing following nodes", () => {
    writeArtifacts({
      flowchart: [
        '```mermaid',
        'flowchart TD',
        "  subgraph SG[User's area]",
        '    A["Uncited"]',
        '  end',
        '  B["Cited<br/>src/a.ts:1"]',
        '```',
        '',
      ].join('\n'),
    });
    const bad = run();
    expect(bad.status).toBe(1);
    expect(bad.report.problems).toContainEqual(
      expect.objectContaining({ file: join('01-flowcharts', 'main.md'), kind: 'node-no-citation' }),
    );

    writeArtifacts({
      flowchart: [
        '```mermaid',
        'flowchart TD',
        "  subgraph SG[User's area]",
        '    A["Cited<br/>src/a.ts:1"]',
        '  end',
        '  B["Cited<br/>src/a.ts:3"]',
        '```',
        '',
      ].join('\n'),
    });
    const good = run();
    expect(good.status).toBe(0);
    expect(good.report).toEqual({ ok: true, problems: [] });
  });

  it('accepts extensionless repository paths as citations and validates their line ranges', () => {
    mkdirSync(join(repo, 'bin'), { recursive: true });
    writeFileSync(join(repo, 'bin', 'omc'), '#!/usr/bin/env node\nconsole.log(1);\n');
    writeArtifacts({
      features: '# Features\n\n- CLI: `bin/omc:2`\n',
      flowchart: '```mermaid\nflowchart TD\n  A["CLI<br/>bin/omc:2"]\n```\n',
    });
    const accepted = run();
    expect(accepted.status).toBe(0);
    expect(accepted.report).toEqual({ ok: true, problems: [] });

    writeArtifacts({ features: '# Features\n\n- CLI: `bin/omc:5`\n' });
    const outOfRange = run();
    expect(outOfRange.status).toBe(1);
    expect(outOfRange.report.problems).toContainEqual(expect.objectContaining({ kind: 'line-out-of-range' }));
  });

  it('reports an uncited node referenced with a dotted Mermaid identifier', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:1"] --> auth.check\n```\n',
    });
    const uncited = run();
    expect(uncited.status).toBe(1);
    expect(uncited.report.problems).toContainEqual(
      expect.objectContaining({ file: join('01-flowcharts', 'main.md'), kind: 'node-no-citation' }),
    );

    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:1"] --> auth.check["Check<br/>src/a.ts:3"]\n```\n',
    });
    const cited = run();
    expect(cited.status).toBe(0);
    expect(cited.report).toEqual({ ok: true, problems: [] });
  });

  it('reports the uncited source node in a compact open edge', () => {
    writeArtifacts({
      flowchart: '```mermaid\nflowchart TD\n  A---B["End<br/>src/a.ts:1"]\n```\n',
    });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.problems).toContainEqual(
      expect.objectContaining({ file: join('01-flowcharts', 'main.md'), kind: 'node-no-citation' }),
    );
  });

  it('validates Mermaid diagrams opened on list-item lines', () => {
    writeArtifacts({
      flowchart: [
        '```mermaid',
        'flowchart TD',
        '  A["Start<br/>src/a.ts:1"]',
        '```',
        '',
        '- ```mermaid',
        '  flowchart TD',
        '    Uncited --> B["Done<br/>src/a.ts:3"]',
        '  ```',
        '',
      ].join('\n'),
    });
    const uncited = run();
    expect(uncited.status).toBe(1);
    expect(uncited.report.problems).toContainEqual(
      expect.objectContaining({ file: join('01-flowcharts', 'main.md'), kind: 'node-no-citation' }),
    );

    writeArtifacts({
      flowchart: [
        '- ```mermaid',
        '  flowchart TD',
        '    A["Start<br/>src/a.ts:1"]',
        '  ```',
        '',
      ].join('\n'),
    });
    const accepted = run();
    expect(accepted.status).toBe(0);
    expect(accepted.report).toEqual({ ok: true, problems: [] });
  });

  it('validates Mermaid diagrams inside Markdown blockquotes', () => {
    writeArtifacts({
      flowchart: [
        '```mermaid',
        'flowchart TD',
        '  A["Start<br/>src/a.ts:1"]',
        '```',
        '',
        '> ```mermaid',
        '> flowchart TD',
        '>   Uncited --> B["Done<br/>src/a.ts:3"]',
        '> ```',
        '',
      ].join('\n'),
    });
    const uncited = run();
    expect(uncited.status).toBe(1);
    expect(uncited.report.problems).toContainEqual(
      expect.objectContaining({ file: join('01-flowcharts', 'main.md'), kind: 'node-no-citation' }),
    );

    writeArtifacts({
      flowchart: [
        '> ```mermaid',
        '> flowchart TD',
        '>   A["Start<br/>src/a.ts:1"]',
        '> ```',
        '',
      ].join('\n'),
    });
    const accepted = run();
    expect(accepted.status).toBe(0);
    expect(accepted.report).toEqual({ ok: true, problems: [] });
  });

  it('tracks non-Mermaid fences so Mermaid code samples are not parsed as diagrams', () => {
    writeArtifacts({
      flowchart: [
        '````markdown',
        '```mermaid',
        'flowchart TD',
        '  A["Code sample"]',
        '```',
        '````',
        '',
        '```mermaid',
        'flowchart TD',
        '  A["Start<br/>src/a.ts:1"]',
        '```',
        '',
      ].join('\n'),
    });
    const accepted = run();
    expect(accepted.status).toBe(0);
    expect(accepted.report).toEqual({ ok: true, problems: [] });

    writeArtifacts({
      flowchart: [
        '````markdown',
        '```mermaid',
        'flowchart TD',
        '  A["Code sample<br/>src/a.ts:1"]',
        '```',
        '````',
        '',
      ].join('\n'),
    });
    const noChart = run();
    expect(noChart.status).toBe(1);
    expect(noChart.report.problems).toContainEqual(
      expect.objectContaining({ file: join('01-flowcharts', 'main.md'), kind: 'no-flowchart' }),
    );
    expect(noChart.report.problems).not.toContainEqual(expect.objectContaining({ kind: 'node-no-citation' }));
  });

  it('normalizes line numbers before deduplicating duplication citations', () => {
    writeArtifacts({
      duplication: '# Duplication\n\n### Same source line\n\n- `src/a.ts:1` reads the config\n- `src/a.ts:01` reads it again\n',
    });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.problems).toContainEqual(
      expect.objectContaining({ file: '02-duplication-report.md', kind: 'duplication-needs-two' }),
    );
  });

  it('validates a duplication section whose heading is indented by up to three spaces', () => {
    writeArtifacts({
      duplication: '# Duplication\n\n   ### Duplicate concern\n\n- `src/a.ts:1` reads the config\n',
    });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.problems).toContainEqual(
      expect.objectContaining({ file: '02-duplication-report.md', kind: 'duplication-needs-two' }),
    );
  });

  it('tracks the opening fence delimiter and length in duplication reports', () => {
    writeArtifacts({
      duplication: [
        '# Duplication',
        '',
        '````markdown',
        '```ts',
        'example()',
        '```',
        '````',
        '',
        '### Duplicate concern',
        '',
        '- `src/a.ts:1` reads the config',
        '',
      ].join('\n'),
    });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.problems).toContainEqual(
      expect.objectContaining({ file: '02-duplication-report.md', kind: 'duplication-needs-two' }),
    );
  });

  it('counts differently spelled paths to the same line as one duplication location', () => {
    writeArtifacts({
      duplication: '# Duplication\n\n### Config readers\n\n- `src/a.ts:1` reads the config\n- `./src/a.ts:1` reads the config again\n',
    });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.problems).toContainEqual(
      expect.objectContaining({ file: '02-duplication-report.md', kind: 'duplication-needs-two' }),
    );
  });

  it.each(['src/app/[slug]/page.tsx', 'src/app/@modal/page.tsx', 'src/routes/+page.svelte', 'src/app/(auth)/page.tsx', '.github/workflows/ci.yml', './src/a.ts', 'src/routes/$postId.tsx', '$postId.tsx', 'app/[[...slug]]/page.tsx', 'app/[[lang]]/page.tsx'])(
    'accepts a citation containing route or leading-dot path segments: %s',
    (routePath) => {
      const fullPath = join(repo, routePath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, Array.from({ length: 10 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n');
      writeArtifacts({ features: `# Features\n\n- Route: \`${routePath}:1\`\n` });
      const { status, report } = run();
      expect(status).toBe(0);
      expect(report).toEqual({ ok: true, problems: [] });
    },
  );

  it.each([
    {
      name: 'a line past the end of the file',
      overrides: { features: '# Features\n\n- Start: `src/a.ts:11`\n' },
      file: '00-features.md',
      kind: 'line-out-of-range',
    },
    {
      name: 'a range whose end is past the end of the file',
      overrides: { features: '# Features\n\n- Span: `src/a.ts:8-12`\n' },
      file: '00-features.md',
      kind: 'line-out-of-range',
    },
    {
      name: 'a citation to a file that does not exist',
      overrides: { features: '# Features\n\n- Gone: `src/missing.ts:1`\n' },
      file: '00-features.md',
      kind: 'missing-file',
    },
    {
      name: 'a flowchart node without a file:line label',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] --> B["Bez cytatu"]\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'a flowchart edge to a node that is never labelled',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] --> C\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'an EOF-terminated final flowchart node without a citation',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] --> B["Bez cytatu"]\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'a Mermaid header sharing a line with an uncited node definition',
      overrides: {
        flowchart: '```mermaid\nflowchart TD; A["Start<br/>src/a.ts:3"] --> B["Uncited"]\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'numeric Mermaid node identifiers with an uncited node',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  1["Start<br/>src/a.ts:3"] --> 2["Uncited"]\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'a cross-ended Mermaid edge to an uncited node',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] --o B\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'a bidirectional Mermaid edge to an uncited node',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] <--> B\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'a labeled dotted Mermaid edge to an uncited node',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] -. parse(input) .-> B\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'an asymmetric Mermaid node without a citation',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  A["Start<br/>src/a.ts:3"] --> B>Uncited]\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'a whitespace-free edge whose target definition hides an uncited source node',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  A-->B["Target<br/>src/a.ts:1"]\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'an uncited Mermaid node whose quoted label spans physical lines',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  A["Uncited\nlabel"] --> B["Cited<br/>src/a.ts:1"]\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'an uncited property-style Mermaid node declaration',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  A["Cited<br/>src/a.ts:1"] --> B@{ shape: rect, label: "Uncited" }\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'a hyphenated Mermaid node id sharing a directive prefix',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  graph-worker["Uncited"] --> B["Cited<br/>src/a.ts:1"]\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'an uncited Mermaid node inside a cited subgraph',
      overrides: {
        flowchart: '```mermaid\nflowchart TD\n  subgraph SG["Group<br/>src/a.ts:1"]\n    A["Uncited"]\n  end\n  SG --> B["Cited<br/>src/a.ts:10-10"]\n```\n',
      },
      file: join('01-flowcharts', 'main.md'),
      kind: 'node-no-citation',
    },
    {
      name: 'a duplication section with a single citation',
      overrides: {
        duplication: '# Duplication\n\n### Config readers\n\n- `src/a.ts:3` reads the config\n',
      },
      file: '02-duplication-report.md',
      kind: 'duplication-needs-two',
    },
    {
      name: 'a features report with prose and no citation',
      overrides: { features: '# Features\n\n- Start: the entry point of the app\n' },
      file: '00-features.md',
      kind: 'no-citation',
    },
    {
      name: 'a duplication report with no citation at all',
      overrides: { duplication: '# Duplication\n\nNothing duplicated here.\n' },
      file: '02-duplication-report.md',
      kind: 'no-citation',
    },
    {
      name: 'a flowchart file with no Mermaid block',
      overrides: { flowchart: '# Start flow\n\nSee `src/a.ts:3`.\n' },
      file: join('01-flowcharts', 'main.md'),
      kind: 'no-flowchart',
    },
  ])('reports $kind for $name with exit 1', ({ overrides, file, kind }) => {
    writeArtifacts(overrides);
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.problems).toContainEqual(expect.objectContaining({ file, kind }));
  });

  it('additional pathfinder coverage: checks a citation that starts with . or ./ against the repository', () => {
    mkdirSync(join(repo, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(repo, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
    writeArtifacts({ features: '# Features\n\n- CI: `.github/workflows/ci.yml:1`\n- Entry: `./src/a.ts:11`\n' });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.problems).toEqual([{ file: '00-features.md', line: 4, kind: 'line-out-of-range' }]);
  });

  it('additional pathfinder coverage: reports the uncited nodes of a Mermaid block still open at the end of the file', () => {
    writeArtifacts({
      flowchart: '# Start flow\n\nEntry `src/a.ts:3`.\n\n```mermaid\nflowchart TD\n  A[Uncited Start] --> B[Uncited End]\n',
    });
    const { report } = run();
    expect(report.problems).toEqual([
      { file: join('01-flowcharts', 'main.md'), line: 7, kind: 'node-no-citation' },
      { file: join('01-flowcharts', 'main.md'), line: 7, kind: 'node-no-citation' },
    ]);
  });

  it('points at the artifact file and the line where the bad citation is', () => {
    writeArtifacts({ features: '# Features\n\n- Start: `src/a.ts:3`\n- Bad: `src/a.ts:11`\n' });
    const { report } = run();
    expect(report.problems).toEqual([{ file: '00-features.md', line: 4, kind: 'line-out-of-range' }]);
  });

  it('does not check that files cited in 03-unified-proposal.md exist', () => {
    writeArtifacts({ proposal: '# Proposal\n\nNew module: `src/brand-new.ts:1`\n' });
    const { status, report } = run();
    expect(status).toBe(0);
    expect(report.problems).toEqual([]);
  });

  it('reports a mermaid block that is never closed, so its node without a file:line is not passed', () => {
    writeArtifacts({
      flowchart: ['```mermaid', 'flowchart TD', '  A["Start"] --> B["Next<br/>src/a.ts:10-10"]', ''].join('\n'),
    });
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.problems).toContainEqual(expect.objectContaining({ kind: 'node-no-citation' }));
  });

  it('does not read a host and port, or an IP address and port, as a file, and reads a path with brackets as one path', () => {
    mkdirSync(join(repo, 'app', '[id]'), { recursive: true });
    writeFileSync(join(repo, 'app', '[id]', 'page.tsx'), 'a\nb\nc\n');
    writeArtifacts({ features: '# Features\n\n- Serve on 0.0.0.0:3000 and 127.0.0.1:8080\n- Route: `app/[id]/page.tsx:3`\n' });
    const { status, report } = run();
    expect(report.problems).toEqual([]);
    expect(status).toBe(0);
  });

  it('reports no-artifacts with exit 1 when the directory holds no checked artifact', () => {
    // A wrong date directory: it exists and holds only the unchecked proposal.
    writeFileSync(join(art, '03-unified-proposal.md'), VALID.proposal);
    const { status, report } = run();
    expect(status).toBe(1);
    expect(report.ok).toBe(false);
    expect(report.problems).toContainEqual({ file: '.', line: 0, kind: 'no-artifacts' });
  });

  it('rejects a missing artifact directory with exit 2', () => {
    const r = spawnSync(process.execPath, [SCRIPT, join(tmp, 'absent'), '--root', repo], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stdout).toBe('');
  });
});

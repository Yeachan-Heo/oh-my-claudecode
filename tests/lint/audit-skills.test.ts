/**
 * Acceptance checks for the repo-audit skills: tech-debt-audit, find-simplifications,
 * repo-hygiene. Each skill is manual-only (disable-model-invocation: true), names only
 * tools that exist in the standalone tool registry, and keeps its evidence rule.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { allTools } from '../../src/mcp/tool-registry.js';

const requireFromHere = createRequire(import.meta.url);
const yaml = requireFromHere('js-yaml') as { load: (source: string) => unknown };
const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));

const AUDIT_SKILLS = ['tech-debt-audit', 'find-simplifications', 'repo-hygiene'] as const;

type WorkflowStep = {
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type WorkflowShape = {
  jobs: Record<string, { needs?: string | string[]; permissions?: Record<string, string>; steps: WorkflowStep[] }>;
};

function read(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), 'utf8');
}

function splitFrontmatter(source: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error('Skill has no frontmatter block');
  return {
    frontmatter: yaml.load(match[1]) as Record<string, unknown>,
    body: source.slice(match[0].length),
  };
}

describe('tech-debt-audit dimensions', () => {
  const dimensions = read('skills/tech-debt-audit/references/dimensions.md');
  const sections = dimensions.split(/^## \d+\. /m).slice(1);

  it('has exactly nine numbered dimension headings', () => {
    expect(dimensions.match(/^## \d+\. .+$/gm)).toHaveLength(9);
    expect(sections).toHaveLength(9);
  });

  it.each(sections.map((section, index) => [index + 1, section] as const))(
    'dimension %i requires file:line:col evidence',
    (_index, section) => {
      expect(section).toContain('file:line:col');
    },
  );
});

describe.each(AUDIT_SKILLS)('%s skill', (name) => {
  const source = read(`skills/${name}/SKILL.md`);
  const { frontmatter, body } = splitFrontmatter(source);

  it('is manual-only and named after its directory', () => {
    expect(frontmatter['disable-model-invocation']).toBe(true);
    expect(frontmatter.name).toBe(name);
  });

  it('avoids the retired tool and runtime names', () => {
    expect(body).not.toMatch(/\bsg\b/);
    expect(body).not.toMatch(/\bbun\b/);
    expect(body).not.toContain('task(');
  });

  it('names only tools that exist in the standalone registry', () => {
    const toolNames = new Set(allTools.map((tool) => tool.name));
    const referenced = source.match(/\b(?:lsp_[a-z_]+|ast_grep_[a-z_]+|python_repl)\b/g) ?? [];
    for (const tool of referenced) {
      expect(toolNames.has(tool), `${tool} is not a registered tool`).toBe(true);
    }
  });
});

describe('tech-debt-audit tool names', () => {
  it('registers the three tools the dimensions rely on', () => {
    const toolNames = new Set(allTools.map((tool) => tool.name));
    for (const tool of ['ast_grep_search', 'lsp_find_references', 'lsp_diagnostics_directory']) {
      expect(toolNames.has(tool), tool).toBe(true);
    }
  });
});

describe('repo-hygiene example workflow', () => {
  it('is a two-job workflow where the fix job needs the scan job', () => {
    const workflow = yaml.load(read('skills/repo-hygiene/example-workflow.yml')) as {
      jobs: Record<string, { needs?: string | string[] }>;
    };
    const [scan, fix, ...rest] = Object.keys(workflow.jobs);
    expect(rest).toEqual([]);
    expect(scan).toBeDefined();
    expect(fix).toBeDefined();
    const needs = workflow.jobs[fix].needs ?? [];
    expect([needs].flat()).toContain(scan);
  });

  it('uploads the hidden findings directory and fails the upload when nothing is written', () => {
    const workflow = yaml.load(read('skills/repo-hygiene/example-workflow.yml')) as WorkflowShape;
    const upload = workflow.jobs.scan.steps.find((step) => step.uses?.startsWith('actions/upload-artifact'));
    expect(upload?.with?.['include-hidden-files']).toBe(true);
    expect(upload?.with?.['if-no-files-found']).toBe('error');
  });

  it('sets up Node and installs dependencies before the fix phase runs', () => {
    const workflow = yaml.load(read('skills/repo-hygiene/example-workflow.yml')) as WorkflowShape;
    const steps = workflow.jobs.fix.steps;
    const setup = steps.findIndex((step) => step.uses?.startsWith('actions/setup-node'));
    const install = steps.findIndex((step) => step.run?.includes('npm ci'));
    const fix = steps.findIndex((step) => step.run?.includes('/oh-my-claudecode:repo-hygiene fix'));
    expect(setup).toBeGreaterThanOrEqual(0);
    expect(install).toBeGreaterThan(setup);
    expect(fix).toBeGreaterThan(install);
  });

  it('lets the fix phase run the npm lint gate and commits with a git identity set before it', () => {
    const steps = (yaml.load(read('skills/repo-hygiene/example-workflow.yml')) as WorkflowShape).jobs.fix.steps;
    const fixRun = steps.find((step) => step.run?.includes('repo-hygiene fix'))?.run ?? '';
    const branchRun = steps.find((step) => step.id === 'branch')?.run ?? '';
    expect(fixRun).toContain('"Bash(npm run lint:*)"');
    expect(branchRun).toContain('git config user.name');
    expect(branchRun).toContain('git config user.email');
  });

  it('keeps the write token out of the checkout and out of the fix phase, and pushes in a later step', () => {
    const steps = (yaml.load(read('skills/repo-hygiene/example-workflow.yml')) as WorkflowShape).jobs.fix.steps;
    const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout'));
    expect(checkout?.with?.['persist-credentials']).toBe(false);
    const fix = steps.find((step) => step.run?.includes('repo-hygiene fix'));
    expect(fix?.env).not.toHaveProperty('GITHUB_TOKEN');
    const push = steps.find((step) => step.env !== undefined && 'GITHUB_TOKEN' in step.env);
    expect(push?.run).toContain('git push');
    expect(steps.indexOf(push as WorkflowStep)).toBeGreaterThan(steps.indexOf(fix as WorkflowStep));
  });

  it('gives the scan job read-only contents access and no write scope', () => {
    const scan = (yaml.load(read('skills/repo-hygiene/example-workflow.yml')) as WorkflowShape).jobs.scan;
    expect(scan.permissions?.contents).toBe('read');
    expect(Object.values(scan.permissions ?? {})).not.toContain('write');
  });
});

describe('find-simplifications base branch', () => {
  it.each(['references/survey.md', 'references/land.md'])('%s reads origin/dev, not origin/main', (rel) => {
    const text = read(`skills/find-simplifications/${rel}`);
    expect(text).not.toContain('origin/main');
    expect(text).toContain('origin/dev');
  });

  it('opens the PR against dev', () => {
    expect(read('skills/find-simplifications/references/land.md')).toContain('against `dev`');
  });
});

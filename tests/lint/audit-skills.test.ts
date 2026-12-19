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
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type WorkflowJob = {
  needs?: string | string[];
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  steps: WorkflowStep[];
};
type WorkflowShape = {
  jobs: Record<string, WorkflowJob>;
};

function read(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), 'utf8');
}

function hygieneWorkflow(): WorkflowShape {
  return yaml.load(read('skills/repo-hygiene/example-workflow.yml')) as WorkflowShape;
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
  it('runs scan, then fix, then publish, each needing the one before', () => {
    const workflow = hygieneWorkflow();
    expect(Object.keys(workflow.jobs)).toEqual(['scan', 'fix', 'publish']);
    expect([workflow.jobs.fix.needs].flat()).toEqual(['scan']);
    expect([workflow.jobs.publish.needs].flat()).toEqual(['fix']);
  });

  it('gives a write scope to publish only; scan and fix are read-only', () => {
    const { jobs } = hygieneWorkflow();
    expect(jobs.publish.permissions?.contents).toBe('write');
    for (const name of ['scan', 'fix'] as const) {
      expect(jobs[name].permissions?.contents).toBe('read');
      expect(Object.values(jobs[name].permissions ?? {})).not.toContain('write');
    }
  });

  it('keeps the GitHub token out of the scan and fix jobs', () => {
    const { jobs } = hygieneWorkflow();
    for (const name of ['scan', 'fix'] as const) {
      const text = JSON.stringify(jobs[name]);
      expect(text, `${name} job`).not.toContain('GITHUB_TOKEN');
      expect(text, `${name} job`).not.toContain('github.token');
    }
  });

  it('turns off credential persistence in every checkout', () => {
    for (const job of Object.values(hygieneWorkflow().jobs)) {
      const checkouts = job.steps.filter((step) => step.uses?.startsWith('actions/checkout'));
      expect(checkouts.length).toBeGreaterThan(0);
      for (const checkout of checkouts) {
        expect(checkout.with?.['persist-credentials']).toBe(false);
      }
    }
  });

  it('pushes only from publish', () => {
    const { jobs } = hygieneWorkflow();
    const pushing = Object.entries(jobs).flatMap(([name, job]) =>
      job.steps.some((step) => step.run?.includes('git push')) ? [name] : [],
    );
    expect(pushing).toEqual(['publish']);
  });

  it('runs the model with a fixed command list that has no broad git or npx grant', () => {
    const steps = hygieneWorkflow().jobs.fix.steps;
    const fixRun = steps.find((step) => step.run?.includes('repo-hygiene fix'))?.run ?? '';
    expect(fixRun).toContain('"Bash(npm run lint:*)"');
    expect(fixRun).toContain('"Bash(git commit:*)"');
    expect(fixRun).toContain('"Bash(npx tsc:*)"');
    expect(fixRun).not.toContain('"Bash(git:*)"');
    expect(fixRun).not.toContain('"Bash(npx:*)"');
  });

  it('exports the fix commits as patches after the model runs and uploads them to publish', () => {
    const steps = hygieneWorkflow().jobs.fix.steps;
    const model = steps.findIndex((step) => step.run?.includes('repo-hygiene fix'));
    const exported = steps.findIndex((step) => step.run?.includes('git format-patch'));
    const uploaded = steps.findIndex((step) => step.uses?.startsWith('actions/upload-artifact'));
    expect(model).toBeGreaterThanOrEqual(0);
    expect(exported).toBeGreaterThan(model);
    expect(uploaded).toBeGreaterThan(exported);
    expect(steps[uploaded].with?.name).toBe('hygiene-fix');
    expect(hygieneWorkflow().jobs.publish.steps.find((step) => step.uses?.startsWith('actions/download-artifact'))?.with?.name).toBe(
      'hygiene-fix',
    );
  });

  it('refuses patches that touch .github/ before it applies any patch, with hooks off', () => {
    const steps = hygieneWorkflow().jobs.publish.steps;
    const refuse = steps.findIndex((step) => step.name === 'Refuse patches that touch .github/');
    const apply = steps.findIndex((step) => step.run?.includes('git -c core.hooksPath=/dev/null am'));
    expect(refuse).toBeGreaterThanOrEqual(0);
    expect(steps[refuse].run).toContain('\\.github/');
    expect(apply).toBeGreaterThan(refuse);
  });

  it('never runs the model in publish', () => {
    const steps = hygieneWorkflow().jobs.publish.steps;
    expect(steps.some((step) => step.run?.includes('claude') || step.run?.includes('/oh-my-claudecode:'))).toBe(false);
  });

  it('keeps the work directory outside the checkout', () => {
    const { jobs } = hygieneWorkflow();
    for (const name of ['scan', 'fix', 'publish'] as const) {
      expect(jobs[name].env?.WORKDIR, `${name} job`).toContain('runner.temp');
    }
  });

  it('uploads the hidden findings directory and fails the upload when nothing is written', () => {
    const upload = hygieneWorkflow().jobs.scan.steps.find((step) => step.uses?.startsWith('actions/upload-artifact'));
    expect(upload?.with?.['include-hidden-files']).toBe(true);
    expect(upload?.with?.['if-no-files-found']).toBe('error');
  });

  it('sets up Node and installs dependencies before the fix phase runs', () => {
    const steps = hygieneWorkflow().jobs.fix.steps;
    const setup = steps.findIndex((step) => step.uses?.startsWith('actions/setup-node'));
    const install = steps.findIndex((step) => step.run?.includes('npm ci'));
    const fix = steps.findIndex((step) => step.run?.includes('/oh-my-claudecode:repo-hygiene fix'));
    expect(setup).toBeGreaterThanOrEqual(0);
    expect(install).toBeGreaterThan(setup);
    expect(fix).toBeGreaterThan(install);
  });

  it('sets the git identity before the fix branch is used', () => {
    const steps = hygieneWorkflow().jobs.fix.steps;
    const branchRun = steps.find((step) => step.id === 'branch')?.run ?? '';
    expect(branchRun).toContain('git config user.name');
    expect(branchRun).toContain('git config user.email');
  });
});

describe('repo-hygiene documents match the workflow', () => {
  it('scans with Grep and Glob, the tools the scan job allows, and names no search tool', () => {
    const scan = read('skills/repo-hygiene/references/scan.md');
    expect(scan).toContain('`Grep` and `Glob`');
    expect(scan).not.toMatch(/`search` tool/);
  });

  it('says its partitions are oh-my-claudecode layout and what to do elsewhere', () => {
    const scan = read('skills/repo-hygiene/references/scan.md');
    expect(scan).toContain("oh-my-claudecode's own layout");
    expect(scan).toContain('write `failure.md`');
  });

  it('does not ask the fix model to create the branch, which the workflow creates', () => {
    const fix = read('skills/repo-hygiene/references/fix.md');
    expect(fix).not.toMatch(/create the branch `repo-hygiene/);
    expect(fix).toContain('The workflow creates the fix branch');
  });

  it('does not claim the workflow matches commits or opens the PR', () => {
    const fix = read('skills/repo-hygiene/references/fix.md');
    const skill = read('skills/repo-hygiene/SKILL.md');
    expect(fix).not.toContain('The workflow matches commits');
    expect(skill).not.toContain('The workflow does network writes');
    expect(skill).toContain('a maintainer opens the pull request');
  });

  it('keeps the work directory outside the checkout in the docs too', () => {
    expect(read('skills/repo-hygiene/SKILL.md')).toContain('The work directory is outside the checkout');
    expect(read('skills/repo-hygiene/references/fix.md')).toContain('outside the checkout');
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

  it('declares itself maintainer-only, because it is wired to this repository', () => {
    expect(read('skills/find-simplifications/SKILL.md')).toContain("Maintainer-only: targets this repo's `dev` branch");
  });
});

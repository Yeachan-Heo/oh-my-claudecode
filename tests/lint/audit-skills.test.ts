/**
 * Acceptance checks for the repo-audit skills: tech-debt-audit, find-simplifications,
 * repo-hygiene. Each skill is manual-only (disable-model-invocation: true), names only
 * tools that exist in the standalone tool registry, and keeps its evidence rule.
 */

import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { allTools } from '../../src/mcp/tool-registry.js';

const requireFromHere = createRequire(import.meta.url);
const yaml = requireFromHere('js-yaml') as { load: (source: string) => unknown };
const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));

const AUDIT_SKILLS = ['tech-debt-audit', 'find-simplifications', 'repo-hygiene'] as const;

type WorkflowStep = {
  name?: string;
  id?: string;
  if?: string;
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

// SKILL.md and every references/*.md of one skill: the text a model reads when it runs the skill.
function skillTexts(name: string): string[] {
  const refs = join(REPO_ROOT, 'skills', name, 'references');
  const files = existsSync(refs)
    ? readdirSync(refs).filter((file) => file.endsWith('.md')).map((file) => read(`skills/${name}/references/${file}`))
    : [];
  return [read(`skills/${name}/SKILL.md`), ...files];
}

// The values after --allowedTools on the claude command line of a workflow step.
function allowedToolsOf(run: string): string[] {
  const line = run.slice(run.indexOf('--allowedTools')).split('\n')[0] ?? '';
  return (line.match(/"[^"]*"/g) ?? []).map((value) => value.slice(1, -1));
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

  it('names only tools that exist in the standalone registry, in SKILL.md and every references file', () => {
    const toolNames = new Set(allTools.map((tool) => tool.name));
    for (const text of skillTexts(name)) {
      const referenced = text.match(/\b(?:lsp_[a-z_]+|ast_grep_[a-z_]+|python_repl)\b/g) ?? [];
      for (const tool of referenced) {
        expect(toolNames.has(tool), `${tool} is not a registered tool`).toBe(true);
      }
    }
  });

  it('names no search tool: Claude Code has Grep and Glob, not search', () => {
    for (const text of skillTexts(name)) {
      expect(text).not.toMatch(/`search`|name: 'search'/);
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

  it('runs the fix model with exactly the tools its instructions allow, and no broad shell grant', () => {
    const fixRun = hygieneWorkflow().jobs.fix.steps.find((step) => step.run?.includes('repo-hygiene fix'))?.run ?? '';
    expect(allowedToolsOf(fixRun)).toEqual([
      'Read',
      'Edit',
      'Write',
      'Grep',
      'Glob',
      'Bash(git add:*)',
      'Bash(git commit:*)',
      'Bash(git status:*)',
      'Bash(git diff:*)',
      'Bash(git log:*)',
      'Bash(npx tsc:*)',
      'Bash(npx vitest run:*)',
      'Bash(npm run lint:*)',
    ]);
  });

  it('runs the scan model with read tools and Write only', () => {
    const scanRun = hygieneWorkflow().jobs.scan.steps.find((step) => step.run?.includes('repo-hygiene scan'))?.run ?? '';
    expect(allowedToolsOf(scanRun)).toEqual(['Read', 'Grep', 'Glob', 'Write']);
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

  it('runs no package manager, interpreter or script in publish, the job that holds contents: write', () => {
    for (const step of hygieneWorkflow().jobs.publish.steps) {
      expect(step.run ?? '', step.name ?? step.uses ?? '').not.toMatch(/\b(npm|npx|node|make|python3?|bash|sh|claude|yarn|pnpm)\b|\.\//);
    }
  });

  it('sets job-level env only to contexts GitHub allows there, and WORKDIR in each step that uses it', () => {
    const { jobs } = hygieneWorkflow();
    for (const [name, job] of Object.entries(jobs)) {
      // jobs.<job_id>.env is evaluated without the runner context (github, needs, strategy, matrix, vars, secrets, inputs only).
      for (const [key, value] of Object.entries(job.env ?? {})) {
        expect(value, `${name} job env ${key}`).not.toMatch(/\$\{\{\s*(runner|env|steps|job)\./);
      }
      const users = job.steps.filter((step) => step.run?.includes('$WORKDIR'));
      expect(users.length, `${name} steps that use WORKDIR`).toBeGreaterThan(0);
      for (const step of users) {
        expect(step.env?.WORKDIR, `${name}: ${step.name ?? 'unnamed step'}`).toContain('runner.temp');
      }
    }
  });

  it('refuses, before git am, a patch whose header names a .github/ path, and passes a clean patch', () => {
    const steps = hygieneWorkflow().jobs.publish.steps;
    const refuse = steps.find((step) => step.name === 'Refuse patches that touch .github/')?.run ?? '';
    const refuses = (patchText: string): number | null => {
      const dir = mkdtempSync(join(tmpdir(), 'hygiene-refuse-'));
      try {
        mkdirSync(join(dir, 'patches'));
        writeFileSync(join(dir, 'patches', '0001-x.patch'), patchText);
        return spawnSync('bash', ['-c', refuse], { encoding: 'utf8', env: { ...process.env, WORKDIR: dir } }).status;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    expect(refuses('diff --git a/.github/CODEOWNERS b/.github/CODEOWNERS\n')).not.toBe(0);
    expect(refuses('diff --git a/src/a.ts b/src/a.ts\n')).toBe(0);
  });

  it('checks the applied commits for .github/ after git am and before the push, and catches a quoted header', () => {
    const steps = hygieneWorkflow().jobs.publish.steps;
    const checkStep = steps.find((step) => step.name === 'Check the applied commits do not touch .github/');
    expect(checkStep?.run, 'post-apply check step').toBeDefined();
    const checkIndex = steps.indexOf(checkStep as WorkflowStep);
    expect(checkIndex).toBeGreaterThan(steps.findIndex((step) => step.run?.includes('git -c core.hooksPath=/dev/null am')));
    expect(checkIndex).toBeLessThan(steps.findIndex((step) => step.run?.includes('git push')));

    // Applies one patch with git am in a fresh repository, then runs the workflow's check step there.
    const applyAndCheck = (patch: string, baseFiles: Record<string, string> = { 'README.md': 'base\n' }): number | null => {
      const repo = mkdtempSync(join(tmpdir(), 'hygiene-check-'));
      try {
        const git = (args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
        for (const args of [['init', '-q'], ['config', 'user.name', 'test'], ['config', 'user.email', 'test@example.com']]) {
          expect(git(args).status).toBe(0);
        }
        for (const [file, content] of Object.entries(baseFiles)) {
          mkdirSync(dirname(join(repo, file)), { recursive: true });
          writeFileSync(join(repo, file), content);
          expect(git(['add', file]).status).toBe(0);
        }
        expect(git(['commit', '-q', '-m', 'base']).status).toBe(0);
        const base = git(['rev-parse', 'HEAD']).stdout.trim();
        const patchPath = join(tmpdir(), `hygiene-check-${base}.patch`);
        writeFileSync(patchPath, patch);
        const am = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'am', patchPath], { cwd: repo, encoding: 'utf8' });
        expect(am.status, am.stderr).toBe(0);
        rmSync(patchPath, { force: true });
        const result = spawnSync('bash', ['-c', checkStep?.run ?? 'false'], {
          cwd: repo,
          encoding: 'utf8',
          env: { ...process.env, BASE: base },
        });
        return result.status;
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    };
    const patch = (a: string, b: string) =>
      [
        'From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001',
        'From: Test <test@example.com>',
        'Date: Mon, 1 Jan 2024 00:00:00 +0000',
        'Subject: [PATCH] add a file',
        '',
        `diff --git ${a} ${b}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ ${b}`,
        '@@ -0,0 +1 @@',
        '+hi',
        '',
      ].join('\n');
    // git apply reads a C-style quoted name, so \056 is a dot: this patch writes .github/x.txt and has no literal '.github/' in its text.
    expect(applyAndCheck(patch('"a/\\056github/x.txt"', '"b/\\056github/x.txt"'))).not.toBe(0);
    expect(applyAndCheck(patch('a/src/x.txt', 'b/src/x.txt'))).toBe(0);
    // A rename out of .github/: git diff --name-only lists only the destination unless renames are off, so the check must see both sides.
    const renameOut = [
      'From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001',
      'From: Test <test@example.com>',
      'Date: Mon, 1 Jan 2024 00:00:00 +0000',
      'Subject: [PATCH] move a file out of .github',
      '',
      'diff --git a/.github/x.txt b/docs/x.txt',
      'similarity index 100%',
      'rename from .github/x.txt',
      'rename to docs/x.txt',
      '',
    ].join('\n');
    expect(applyAndCheck(renameOut, { '.github/x.txt': 'x\n' })).not.toBe(0);
  });

  it('stops the scan and fix jobs when the phase writes failure.md, and prints report-only.md', () => {
    const { jobs } = hygieneWorkflow();
    for (const name of ['scan', 'fix'] as const) {
      const stop = jobs[name].steps.find((step) => step.run?.includes('failure.md'));
      expect(stop?.run, `${name} failure.md step`).toContain('GITHUB_STEP_SUMMARY');
      expect(stop?.run, `${name} failure.md step`).toContain('exit 1');
    }
    expect(jobs.scan.steps.find((step) => step.run?.includes('report-only.md'))?.run).toContain('GITHUB_STEP_SUMMARY');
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

  it('says it runs only as the CI example, because its phases need the workflow work directory and branch', () => {
    expect(read('skills/repo-hygiene/SKILL.md')).toContain('It runs only as the example workflow');
    expect(read('skills/repo-hygiene/SKILL.md')).toContain('`Work dir: <existing absolute path>`');
    const map = read('skills/map/SKILL.md');
    expect(map).not.toMatch(/`repo-hygiene scan` manually/);
    expect(map).toMatch(/`repo-hygiene`[^\n]*CI example/);
  });

  it('keeps the work directory outside the checkout in the docs too', () => {
    expect(read('skills/repo-hygiene/SKILL.md')).toContain('The work directory is outside the checkout');
    expect(read('skills/repo-hygiene/references/fix.md')).toContain('outside the checkout');
  });

  it('grants the fix model exactly the git subcommands its instructions name, and asks no undo that the grant lacks', () => {
    const fixRun = hygieneWorkflow().jobs.fix.steps.find((step) => step.run?.includes('repo-hygiene fix'))?.run ?? '';
    const granted = new Set([...fixRun.matchAll(/Bash\(git (\w+):\*\)/g)].map((match) => match[1]));
    const fix = read('skills/repo-hygiene/references/fix.md');
    for (const match of fix.matchAll(/\bgit (\w+)/g)) {
      expect(granted.has(match[1]), `fix.md names git ${match[1]}, which the fix job does not grant`).toBe(true);
    }
    for (const sub of granted) {
      expect(fix, `granted git ${sub} is named in fix.md`).toContain(`git ${sub}`);
    }
    expect(fix).not.toMatch(/delete files you created/);
  });

  it('says in the header how the plugin is installed, and no longer that the workflow leaves it out', () => {
    const header = read('skills/repo-hygiene/example-workflow.yml').split('\n').slice(0, 6).join('\n');
    expect(header).toContain('claude plugin install');
    expect(header).not.toContain('does not install');
  });

  it('uploads the fix findings.json even when no patch was exported, and prints it in the job summary', () => {
    const steps = hygieneWorkflow().jobs.fix.steps;
    const upload = steps.find((step) => step.uses?.startsWith('actions/upload-artifact') && step.with?.name === 'hygiene-fix-findings');
    expect(upload, 'findings upload step').toBeDefined();
    expect(upload?.if).toBe('always()');
    expect(String(upload?.with?.path)).toContain('findings.json');
    const summary = steps.find((step) => step.run?.includes('findings.json') && step.run.includes('GITHUB_STEP_SUMMARY'));
    expect(summary?.if).toBe('always()');
  });

  it('fails closed in the scan and fix jobs when the installed plugin has no repo-hygiene skill', () => {
    const { jobs } = hygieneWorkflow();
    for (const name of ['scan', 'fix'] as const) {
      const steps = jobs[name].steps;
      const install = steps.findIndex((step) => step.run?.includes('claude plugin install oh-my-claudecode@omc'));
      expect(steps[install].run, `${name} checks for the skill`).toContain('skills/repo-hygiene/SKILL.md');
      expect(steps[install].run, `${name} exits 1 when the skill is absent`).toMatch(/exit 1/);
    }
  });

  it('pins the scan and fix jobs to the same release tag', () => {
    const { jobs } = hygieneWorkflow();
    const tags = (['scan', 'fix'] as const).map((name) => {
      const install = jobs[name].steps.findIndex((step) => step.run?.includes('claude plugin install oh-my-claudecode@omc'));
      return jobs[name].steps[install].env?.OMC_RELEASE_TAG;
    });
    expect(tags[0]).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(tags[1]).toBe(tags[0]);
  });

  it.each(['scan', 'fix'] as const)('the %s install step stops when the plugin has no repo-hygiene skill, and goes on when it has one', (name) => {
    const run = hygieneWorkflow().jobs[name].steps.find((step) => step.run?.includes('claude plugin install oh-my-claudecode@omc'))?.run ?? '';
    const home = mkdtempSync(join(tmpdir(), 'audit-skills-home-'));
    const bin = mkdtempSync(join(tmpdir(), 'audit-skills-bin-'));
    try {
      // Stands in for the claude CLI: the marketplace and install commands succeed and install nothing.
      writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n');
      chmodSync(join(bin, 'claude'), 0o755);
      const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ''}`, OMC_RELEASE_TAG: 'v5.22.0' };
      const absent = spawnSync('bash', ['-c', run], { encoding: 'utf8', env });
      expect(absent.status, name).toBe(1);
      expect(absent.stderr).toContain('has no repo-hygiene skill');
      const pluginSkill = join(home, '.claude', 'plugins', 'omc', 'skills', 'repo-hygiene');
      mkdirSync(pluginSkill, { recursive: true });
      writeFileSync(join(pluginSkill, 'SKILL.md'), '---\nname: repo-hygiene\n---\n');
      const present = spawnSync('bash', ['-c', run], { encoding: 'utf8', env });
      expect(present.status, present.stderr).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('installs the plugin in the scan and fix jobs before the model runs, at a pinned release tag', () => {
    const { jobs } = hygieneWorkflow();
    for (const name of ['scan', 'fix'] as const) {
      const steps = jobs[name].steps;
      const install = steps.findIndex((step) => step.run?.includes('claude plugin install oh-my-claudecode@omc'));
      const model = steps.findIndex((step) => step.run?.includes('claude -p'));
      expect(install, `${name} installs the plugin`).toBeGreaterThanOrEqual(0);
      expect(install, `${name} installs before the model`).toBeLessThan(model);
      expect(steps[install].env?.OMC_RELEASE_TAG, `${name} tag`).toMatch(/^v\d+\.\d+\.\d+$/);
      expect(steps[install].run).toContain('claude plugin marketplace add https://github.com/Yeachan-Heo/oh-my-claudecode#${OMC_RELEASE_TAG}');
    }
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

  it('removes a land worktree only when this run created it, and forces that removal', () => {
    const land = read('skills/find-simplifications/references/land.md');
    expect(land).toContain('after a successful `git worktree add` in this run');
    expect(land).toContain('git -C "$root" worktree remove --force "$root/.omc/audit/land-<id>"');
  });

  it('writes the absolute path of $root into each land command, not a shell variable', () => {
    const land = read('skills/find-simplifications/references/land.md');
    expect(land).toContain('Write the absolute path of `$root` into each command');
    expect(land).not.toContain('Set `root=$(dirname');
  });

  it('declares itself maintainer-only, because it is wired to this repository', () => {
    expect(read('skills/find-simplifications/SKILL.md')).toContain("Maintainer-only: targets this repo's `dev` branch");
  });

  it('marks its map row maintainer-only, since the map sends any user to it', () => {
    expect(read('skills/map/SKILL.md')).toMatch(/`find-simplifications`[^\n]*maintainer-only/);
  });

  it('resolves the ledger against the main checkout, not the survey worktree it deletes', () => {
    const survey = read('skills/find-simplifications/references/survey.md');
    expect(survey).toContain('git rev-parse --path-format=absolute --git-common-dir');
    expect(survey).not.toContain('--show-toplevel');
    expect(survey).toContain('$root/.omc/audit/ledger.md');
  });

  it('lists the statuses the ledger needs: approved, and a dropped status for each killing step', () => {
    const skill = read('skills/find-simplifications/SKILL.md');
    for (const status of ['approved', 'dropped-recency', 'dropped-own-file', 'dropped-wiring', 'dropped-design-doc', 'dropped-hidden-consumers']) {
      expect(skill, status).toContain(`\`${status}\``);
    }
  });

  it('keeps one ledger, the local file, in every phase, and drops the tracking-issue variant', () => {
    const skill = read('skills/find-simplifications/SKILL.md');
    expect(skill).not.toContain('tracking issue');
    expect(skill).toContain('$root/.omc/audit/ledger.md');
    expect(read('skills/find-simplifications/references/land.md')).toContain('$root/.omc/audit/ledger.md');
  });

  it('creates a missing ledger as an empty one, and stops only when an existing ledger cannot be read', () => {
    const survey = read('skills/find-simplifications/references/survey.md');
    expect(survey).toContain('a missing file counts as an empty ledger');
    expect(survey).not.toContain('If the ledger cannot be read, stop');
  });

  it('records an empty run as surveyed-clean, so the rotation rule can see the slice it searched', () => {
    expect(read('skills/find-simplifications/SKILL.md')).toContain('`surveyed-clean`');
    const survey = read('skills/find-simplifications/references/survey.md');
    expect(survey).toContain('surveyed-clean');
    expect(survey).not.toMatch(/Post nothing/);
  });

  it('writes ledger lines in the four-field form id, territory, status, date, in survey and land', () => {
    for (const rel of ['references/survey.md', 'references/land.md']) {
      expect(read(`skills/find-simplifications/${rel}`), rel).not.toMatch(/`<id> — (approved|landed|filed) — <date>`/);
    }
    expect(read('skills/find-simplifications/references/land.md')).toContain('`<id> — <territory> — approved — <date>`');
    expect(read('skills/find-simplifications/references/land.md')).toContain('`<id> — <territory> — landed — <date>`');
  });

  it('records every recency drop, both for a young symbol and for an empty git log', () => {
    const survey = read('skills/find-simplifications/references/survey.md');
    const step = survey.split('\n').find((line) => line.startsWith('3. Recency')) ?? '';
    expect(step, 'recency step in survey.md').not.toBe('');
    expect(step.match(/record `dropped-recency`/g)?.length ?? 0, 'both cases write the ledger').toBe(2);
    expect(read('skills/find-simplifications/SKILL.md')).not.toMatch(/silently/);
  });
});

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

type Env = Record<string, string | boolean | number>;
type Step = { run?: string; env?: Env };
const yaml = createRequire(import.meta.url)('js-yaml') as {
  load(source: string): { env?: Env; jobs: Record<string, { env?: Env; steps: Step[] }> };
};

function packJob(file: string, jobName: string) {
  const path = new URL(`../../.github/workflows/${file}.yml`, import.meta.url);
  const workflow = yaml.load(readFileSync(path, 'utf8'));
  const job = workflow.jobs[jobName];
  const steps = job.steps.map(({ run = '', env }) => ({
    run,
    env: { ...workflow.env, ...job.env, ...env },
  }));
  for (const { run, env } of steps) {
    if (!run.includes('npm ')) continue;
    for (const [name, value] of Object.entries(env)) {
      if (name.toLowerCase() === 'npm_config_ignore_scripts') {
        expect(['', 'false'], `${jobName} ${name}`).toContain(String(value));
      }
    }
  }
  const commands = steps.map(step => step.run).join('\n');
  const packs = commands.match(/^ *npm pack\b.*/gm)?.map(line => line.trim());
  return { steps, commands, packs };
}

describe('npm package builds in CI', () => {
  it('lets prepack do the only build for the install test', () => {
    const { commands, packs } = packJob('ci', 'npm-pack-test');
    expect(commands).not.toContain('npm run build');
    expect(packs).toEqual(['npm pack']);
    expect(commands).not.toContain('--ignore-scripts');
  });

  it('builds once before the upgrade step that receives the GitHub token', () => {
    const { steps, commands, packs } = packJob('upgrade-test', 'upgrade-test');
    const packCommand = 'npm pack --ignore-scripts --pack-destination "$RUNNER_TEMP" --silent > "$PACK_OUTPUT"';
    expect(commands.match(/npm run build\b/g)).toHaveLength(1);
    expect(packs).toEqual([packCommand]);
    expect(commands.match(/--ignore-scripts/g)).toHaveLength(1);

    const build = steps.findIndex(step => step.run === 'npm run build');
    const pack = steps.findIndex(step => step.run.includes(packCommand));
    expect(build).toBeGreaterThanOrEqual(0);
    expect(steps[build].env.GITHUB_TOKEN).toBeUndefined();
    expect(pack).toBeGreaterThan(build);
    expect(steps[pack].env.GITHUB_TOKEN).toBe('${{ github.token }}');
  });
});

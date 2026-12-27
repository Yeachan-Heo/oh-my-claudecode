import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Built-in tools outside the read-only set that `claude plugin eval` removes from a run unless the run grants them.
const NEEDS_GRANT = ['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch'];

const root = process.cwd();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
const granted = (pkg.scripts['eval:plugin'].match(/--allow-tools\s+(.*)$/)?.[1] ?? '').split(/\s+/);

// Cases written as prompt.md with an allowed_tools line; case.yaml cases are not read here.
const requests = readdirSync(join(root, 'evals')).flatMap((dir) => {
  const prompt = join(root, 'evals', dir, 'prompt.md');
  if (!existsSync(prompt)) return [];
  const listed = (readFileSync(prompt, 'utf8').match(/^allowed_tools: \[(.*)\]$/m)?.[1] ?? '').split(',').map((tool) => tool.trim());
  return listed.filter((tool) => NEEDS_GRANT.includes(tool)).map((tool) => ({ dir, tool }));
});

describe('eval:plugin grants the built-in tools that the eval cases list', () => {
  it('lists at least one case that needs a grant, so the check below is not empty', () => {
    expect(requests.length).toBeGreaterThan(0);
  });

  it.each(requests)('grants $tool for evals/$dir', ({ tool }) => {
    expect(granted, `eval:plugin grants ${granted.join(' ')}`).toContain(tool);
  });
});

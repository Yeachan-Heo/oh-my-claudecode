/**
 * Runs skills/project-session-manager/tests/test-psm-review-precheck.sh, the bash checks of `psm review` with the PR precheck,
 * so the vitest run in CI includes them. The script puts stubs for gh and node on PATH and uses temporary directories only.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { describe, expect, it, vi } from 'vitest';

// The bash block of SKILL.md that runs the precheck: the fence after the sentence that introduces it, with the placeholders filled in.
function precheckBlock(skill: string): string {
  const open = skill.indexOf('```bash\n', skill.indexOf('run this block before the clone'));
  const body = skill.slice(open + '```bash\n'.length);
  return body.slice(0, body.search(/\n\s*```/)).split('<pr_number>').join('7').split('<repo>').join('o/r');
}

function findOnPath(name: string): string {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`${name} is not on PATH`);
}

vi.unmock('child_process');
vi.unmock('node:child_process');

describe('psm review skill, PR precheck block', () => {
  it('prints the precheck result, stops on any exit code but 0 or an acknowledged 3, and checks the fetched head before the worktree', () => {
    const skill = readFileSync(join(process.cwd(), 'skills', 'project-session-manager', 'SKILL.md'), 'utf8');
    expect(skill).toContain('echo "precheck_rc=$precheck_rc"');
    expect(skill).toContain('echo "$precheck_json"');
    expect(skill).toContain('Any other exit code stops the review');
    expect(skill).toContain('if [[ "$OMC_PSM_PR_PRECHECK" == 1 ]]; then assessed_sha="<head_sha>"; fi');
    expect(skill).toContain('psm_create_pr_worktree "$local_path" "$project_alias" "$pr_number" "$head_branch" "$assessed_sha" 1 "$repo" || return 1');
    const lib = readFileSync(join(process.cwd(), 'skills', 'project-session-manager', 'lib', 'worktree.sh'), 'utf8');
    const create = lib.slice(lib.indexOf('psm_create_pr_worktree() {'));
    const fetch = create.indexOf('git fetch "$pr_remote" "pull/${pr_number}/head:psm-pr-${pr_number}-review"');
    const worktree = create.indexOf('git -c core.hooksPath=/dev/null worktree add "$worktree_path" "psm-pr-${pr_number}-review"');
    expect(fetch).toBeGreaterThan(-1);
    expect(worktree).toBeGreaterThan(fetch);
    const check = create.slice(fetch, worktree);
    const condition = check.indexOf('if [[ "$fetched_sha" != "$assessed_sha" ]]; then');
    expect(condition).toBeGreaterThan(-1);
    expect(check.indexOf('return 1', condition)).toBeGreaterThan(-1);
  });
});

describe.skipIf(process.platform === 'win32')('psm review with the PR precheck (bash checks)', () => {
  it('passes every check of test-psm-review-precheck.sh', () => {
    const script = join(process.cwd(), 'skills', 'project-session-manager', 'tests', 'test-psm-review-precheck.sh');
    const result = spawnSync('bash', [script], { encoding: 'utf8', timeout: 120000 });
    const output = `${result.stdout}${result.stderr}`;
    expect(output, output).toContain('Results:');
    expect(result.status, output).toBe(0);
  }, 150000);
});

describe.skipIf(process.platform === 'win32')('psm review, the precheck block of SKILL.md', () => {
  const skill = readFileSync(join(process.cwd(), 'skills', 'project-session-manager', 'SKILL.md'), 'utf8');

  // Runs the block with PATH holding only stubs (node, omc as the case needs) and jq. The stubs log their arguments and print the JSON
  // a real precheck prints; the plugin root is a temp dir that holds the script or not.
  // host: the host replaces the exact tokens ${CLAUDE_SKILL_DIR} and ${CLAUDE_PLUGIN_ROOT} in the skill text; omcPluginRoot: OMC_PLUGIN_ROOT is set.
  function runBlock(options: { pluginScript: boolean; stubs: Array<'node' | 'omc'>; json: object; rc: number; host?: boolean; omcPluginRoot?: boolean }) {
    const dir = mkdtempSync(join(tmpdir(), 'psm-precheck-'));
    try {
      const bin = join(dir, 'bin');
      const plugin = join(dir, 'plugin');
      mkdirSync(bin);
      mkdirSync(join(plugin, 'scripts'), { recursive: true });
      if (options.pluginScript) writeFileSync(join(plugin, 'scripts', 'pr-safety-precheck.mjs'), '');
      symlinkSync(findOnPath('jq'), join(bin, 'jq'));
      for (const name of options.stubs) {
        writeFileSync(
          join(bin, name),
          `#!/bin/bash\necho "$*" >> "${dir}/${name}.log"\nprintf '%s\\n' '${JSON.stringify(options.json)}'\nexit ${options.rc}\n`,
        );
        chmodSync(join(bin, name), 0o755);
      }
      const text = options.host
        ? precheckBlock(skill)
            .split('${CLAUDE_SKILL_DIR}').join(join(plugin, 'skills', 'project-session-manager'))
            .split('${CLAUDE_PLUGIN_ROOT}').join(plugin)
        : precheckBlock(skill);
      // The shell gets no CLAUDE_* variable: the host does not export them.
      const env: Record<string, string> = { PATH: bin, OMC_PSM_PR_PRECHECK: '1' };
      if (options.omcPluginRoot) env.OMC_PLUGIN_ROOT = plugin;
      const result = spawnSync('/bin/bash', ['-c', text], { encoding: 'utf8', env, timeout: 30000 });
      const log = (name: string) => (existsSync(join(dir, `${name}.log`)) ? readFileSync(join(dir, `${name}.log`), 'utf8').trim() : null);
      return { output: result.stdout, stderr: result.stderr, node: log('node'), omc: log('omc') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const ALLOW = { decision: 'allow_triage', head_sha: 'abc123', reason_codes: [] };
  const MANUAL = { decision: 'manual_required', head_sha: 'abc123', reason_codes: ['protected_path:authority_surface'] };

  it('runs the plugin script after the host substitutes the plugin root in the skill text, even with omc on PATH', () => {
    const run = runBlock({ pluginScript: true, stubs: ['node', 'omc'], json: ALLOW, rc: 0, host: true });
    expect(run.node).toMatch(/scripts\/pr-safety-precheck\.mjs 7 --repo o\/r --json$/);
    expect(run.omc).toBeNull();
    expect(run.output).toContain('precheck_rc=0');
    expect(run.output).toContain('head_sha=abc123');
  });

  it('finds the plugin script through OMC_PLUGIN_ROOT when the skill text is not substituted', () => {
    const run = runBlock({ pluginScript: true, stubs: ['node', 'omc'], json: ALLOW, rc: 0, omcPluginRoot: true });
    expect(run.node).toMatch(/scripts\/pr-safety-precheck\.mjs 7 --repo o\/r --json$/);
    expect(run.omc).toBeNull();
    expect(run.output).toContain('precheck_rc=0');
  });

  it('does not read the plugin script without a plugin variable, and falls back to omc', () => {
    const run = runBlock({ pluginScript: true, stubs: ['node', 'omc'], json: ALLOW, rc: 0 });
    expect(run.node).toBeNull();
    expect(run.omc).toBe('pr-precheck 7 --repo o/r --json');
    expect(run.output).toContain('precheck_rc=0');
  });

  it('falls back to omc pr-precheck when the plugin has no script, and keeps its exit code', () => {
    const run = runBlock({ pluginScript: false, stubs: ['node', 'omc'], json: MANUAL, rc: 3 });
    expect(run.omc).toBe('pr-precheck 7 --repo o/r --json');
    expect(run.node).toBeNull();
    expect(run.output).toContain('precheck_rc=3');
    expect(run.output).toContain('protected_path:authority_surface');
  });

  it('stops with exit code 2 when neither the plugin script nor omc is there', () => {
    const run = runBlock({ pluginScript: false, stubs: ['node'], json: ALLOW, rc: 0 });
    expect(run.node).toBeNull();
    expect(run.output).toContain('precheck_rc=2');
    expect(run.stderr).toContain('neither was found');
  });
});

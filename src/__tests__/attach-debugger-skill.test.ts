import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL = readFileSync(join(REPO_ROOT, 'skills', 'attach-debugger', 'SKILL.md'), 'utf8');
const FORENSICS = readFileSync(join(REPO_ROOT, 'skills', 'map', 'playbooks', 'runtime-forensics.md'), 'utf8');
const NODE_REFERENCE = readFileSync(join(REPO_ROOT, 'skills', 'attach-debugger', 'references', 'node-inspect.md'), 'utf8');

describe('attach-debugger skill text', () => {
  it('binds debugger ports to loopback and names the Node and tmux paths', () => {
    expect(SKILL).toContain('127.0.0.1');
    expect(SKILL).toContain('Inspector ports must bind to `127.0.0.1` only');
    expect(SKILL).toContain('Do not pass `--inspect=0.0.0.0');
    expect(SKILL).toContain('--inspect-brk');
    expect(SKILL).toContain('cdp-break.mjs');
    expect(SKILL).toContain('tmux');
  });

  it('is linked from the runtime forensics playbook', () => {
    expect(FORENSICS).toContain('attach-debugger');
  });

  it('routes Node probes to the script, not to the DAP debug tool, and uses the skill directory variable', () => {
    expect(SKILL).not.toContain('| Node, DAP client |');
    expect(SKILL).toContain('"${CLAUDE_SKILL_DIR}/scripts/cdp-break.mjs"');
    expect(SKILL).not.toContain('{skill_dir}');
  });

  it('keeps --inspect-brk out of NODE_OPTIONS and gives the runner flags for Vitest and Jest', () => {
    expect(NODE_REFERENCE).not.toContain("NODE_OPTIONS='--inspect-brk");
    expect(NODE_REFERENCE).toContain('vitest run --inspect-brk --no-file-parallelism --pool=forks');
    expect(SKILL).toContain('--runInBand');
  });
});

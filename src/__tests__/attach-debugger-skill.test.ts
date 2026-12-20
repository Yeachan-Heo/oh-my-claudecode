import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL = readFileSync(join(REPO_ROOT, 'skills', 'attach-debugger', 'SKILL.md'), 'utf8');
const FORENSICS = readFileSync(join(REPO_ROOT, 'skills', 'map', 'playbooks', 'runtime-forensics.md'), 'utf8');

describe('attach-debugger skill text', () => {
  it('binds debugger ports to loopback and names the Node and tmux paths', () => {
    expect(SKILL).toContain('127.0.0.1');
    expect(SKILL).toContain('--inspect-brk');
    expect(SKILL).toContain('cdp-break.mjs');
    expect(SKILL).toContain('tmux');
  });

  it('is linked from the runtime forensics playbook', () => {
    expect(FORENSICS).toContain('attach-debugger');
  });
});

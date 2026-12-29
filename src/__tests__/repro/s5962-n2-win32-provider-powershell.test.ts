import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const REPO_ROOT = resolve(__dirname, '..', '..', '..');

describe.runIf(process.platform === 'win32')('[D01163] Windows: provider guards see PowerShell calls', () => {
  it('the account guard matcher lists PowerShell next to Bash', () => {
    const src = readFileSync(resolve(REPO_ROOT, 'scripts', 'provider', 'lib', 'settings.cjs'), 'utf8');
    const match = /const GUARD_MATCHER = '([^']*)'/.exec(src);
    expect(match?.[1].split('|')).toContain('PowerShell');
  });

  it('the Bash command rules of the provider guard also judge PowerShell calls', () => {
    const src = readFileSync(resolve(REPO_ROOT, 'scripts', 'provider', 'provider-bash-guard.cjs'), 'utf8');
    const match = /const COMMAND_TOOLS = new Set\(\[([^\]]*)\]\)/.exec(src);
    expect(match?.[1]).toMatch(/'PowerShell'/);
  });
});

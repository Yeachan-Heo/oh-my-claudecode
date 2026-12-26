// The Node entry point of the autonomous memory starts `claude` (through claude-child.cjs), so on Windows it must harden the
// executable search like the other entry points that start it (scripts/session-audit-bundle.mjs). The hardening runs only on
// Windows, so this checks the source: the entry point imports it and calls it before it starts any child.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { condense } from '../../scripts/auto-memory.mjs';
import { secretMaskLiterals } from '../../scripts/lib/secret-mask.mjs';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');

describe('auto memory entry point hardening', () => {
  it('imports hardenWindowsExeSearch and calls it before the first child starts', () => {
    const source = readFileSync(join(SCRIPTS, 'auto-memory.mjs'), 'utf8');
    expect(source).toMatch(/import \{ hardenWindowsExeSearch \} from '\.\/lib\/windows-search\.mjs';/);
    const call = source.indexOf('hardenWindowsExeSearch();');
    expect(call).toBeGreaterThan(-1);
    // The child is started by the shared background call, which the entry makes from its own ask().
    expect(call).toBeLessThan(source.indexOf('completeInBackground('));
  });
});

describe('auto memory transcript condensing', () => {
  it('masks stored secret values before it cuts a tool result', () => {
    const value = 'stored-secret-value-0123456789';
    const literals = secretMaskLiterals([{ value }]);
    // The value straddles the 300 character cut of a tool result.
    const condensed = condense([{ kind: 'tool_result', text: `${'x'.repeat(290)}${value}` }], literals);
    expect(condensed).not.toContain(value.slice(0, 6));
    expect(condense([{ kind: 'tool_use', tool: 'Bash', target: `curl ${value}` }], literals)).not.toContain(value);
  });
});

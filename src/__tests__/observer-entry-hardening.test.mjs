// The observer entry point starts `claude` (through claude-child.cjs, in observer.mjs), so on Windows it must harden the
// executable search like the other entry points that start it (scripts/auto-memory.mjs). The hardening runs only on Windows,
// so this checks the source: the entry point imports it and calls it before it runs the observer.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');

describe('observer entry point hardening', () => {
  it('imports hardenWindowsExeSearch and calls it before the observer runs', () => {
    const source = readFileSync(join(SCRIPTS, 'observer.mjs'), 'utf8');
    expect(source).toMatch(/import \{ hardenWindowsExeSearch \} from '\.\/lib\/windows-search\.mjs';/);
    const call = source.indexOf('hardenWindowsExeSearch();');
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeLessThan(source.indexOf('runObserver({'));
  });
});

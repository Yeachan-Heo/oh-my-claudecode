import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

describe('editor setup for omc-acp (06.5)', () => {
  it('every JSON block in docs/ACP.md parses', () => {
    const doc = readFileSync(join(ROOT, 'docs', 'ACP.md'), 'utf8');
    const blocks = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1]);

    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(() => JSON.parse(block)).not.toThrow();
    }
  });

  it('package.json exposes omc-acp, and the shim routes to the acp agent command', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { bin: Record<string, string> };
    expect(pkg.bin['omc-acp']).toBe('bin/omc-acp.js');

    // The shim is not executed here: it imports the tracked bridge/cli.cjs bundle, which can lag behind src
    // and cannot be rebuilt inside a pull request. Without the `acp agent` prefix, the root command would start Claude Code.
    const shim = readFileSync(join(ROOT, 'bin', 'omc-acp.js'), 'utf8');
    expect(shim).toContain("process.argv.splice(2, 0, 'acp', 'agent');");
  });
});

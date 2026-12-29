import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executeClaudeMdTransaction } from '../claude-md-transaction.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function canonical(lines: string[]): string {
  return `<!-- OMC:START -->\n${lines.join('\n')}\n<!-- OMC:END -->\n`;
}

describe('OMC block hand-edit warning order', () => {
  it('shows the removed user edit before the added lines when the canonical block changes by more than 40 lines', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-block-order-'));
    roots.push(root);
    const plugin = join(root, 'plugin');
    mkdirSync(plugin);
    const source = join(plugin, 'CLAUDE.md');
    const oldRules = Array.from({ length: 50 }, (_, i) => `old rule ${i}`);
    const newRules = Array.from({ length: 50 }, (_, i) => `new rule ${i}`);

    writeFileSync(source, canonical(['# OMC rules', ...oldRules]));
    const first = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: plugin, version: '1.0.0' });
    expect(first.ok).toBe(true);

    const claudeMd = join(root, 'CLAUDE.md');
    writeFileSync(claudeMd, readFileSync(claudeMd, 'utf8').replace('# OMC rules\n', '# OMC rules, edited by me\n'));
    writeFileSync(source, canonical(['# OMC rules', ...newRules]));
    const result = executeClaudeMdTransaction({ mode: 'local', root, source, sourceRoot: plugin, version: '1.0.1' });

    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(1);
    const lines = result.warnings[0].split('\n');
    const userEdit = lines.indexOf('- # OMC rules, edited by me');
    const firstAdded = lines.findIndex(line => line.startsWith('+ '));
    expect(userEdit).toBeGreaterThan(-1);
    expect(userEdit).toBeLessThan(firstAdded);
    expect(result.warnings[0]).toContain('- old rule 49');
    expect(result.warnings[0]).toMatch(/\.\.\. \d+ more added lines/);
    expect(result.warnings[0]).toContain('+ new rule 0');
  });
});

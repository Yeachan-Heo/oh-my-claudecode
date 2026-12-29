import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeClaudeMdTransaction } from '../claude-md-transaction.js';

const CANONICAL = '<!-- OMC:START -->\n# OMC rules\nKeep tests green.\n<!-- OMC:END -->\n';

describe('OMC block hand-edit detection on update', () => {
  let root: string;
  let claudeMd: string;

  const update = () => executeClaudeMdTransaction({ mode: 'local', root, source: join(root, 'canonical.md') });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-block-digest-'));
    claudeMd = join(root, 'CLAUDE.md');
    writeFileSync(join(root, 'canonical.md'), CANONICAL);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('records a digest when the block is written and leaves an unchanged block alone', () => {
    expect(update().ok).toBe(true);
    expect(readFileSync(claudeMd, 'utf8')).toMatch(/<!-- OMC:START -->\n<!-- OMC:DIGEST:[0-9a-f]{64} -->\n# OMC rules\n/);

    const again = update();
    expect(again.ok).toBe(true);
    expect(again.operations).toEqual([]);
    expect(again.warnings).toEqual([]);
  });

  it('warns with the changed line and the backup path when the block was edited by hand', () => {
    update();
    writeFileSync(claudeMd, readFileSync(claudeMd, 'utf8').replace('Keep tests green.', 'Keep tests green. Ask before deploy.'));

    const result = update();
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('CLAUDE.md: the OMC block was edited by hand');
    expect(result.warnings[0]).toContain('- Keep tests green. Ask before deploy.');
    expect(result.backups).toHaveLength(1);
    expect(result.warnings[0]).toContain(result.backups[0]);
    expect(readFileSync(result.backups[0], 'utf8')).toContain('Ask before deploy.');
    expect(readFileSync(claudeMd, 'utf8')).not.toContain('Ask before deploy.');
  });

  it('does not warn when only the line endings of the block changed', () => {
    update();
    writeFileSync(claudeMd, readFileSync(claudeMd, 'utf8').replace(/\n/g, '\r\n'));

    const result = update();
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([]);
  });
});

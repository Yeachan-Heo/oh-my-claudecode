import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyTools } from '../../scripts/lib/toolprune.mjs';

describe('applyTools writes the record of its rules before the settings', () => {
  it('leaves the settings as they were when the record cannot be written', () => {
    const project = mkdtempSync(join(tmpdir(), 'toolprune-order-'));
    try {
      mkdirSync(join(project, '.claude'), { recursive: true });
      const settings = join(project, '.claude', 'settings.local.json');
      const before = '{\n  "permissions": {\n    "deny": []\n  }\n}\n';
      writeFileSync(settings, before);
      // The state directory cannot be created: a file sits where .omc must be.
      writeFileSync(join(project, '.omc'), 'not a directory');
      const result = applyTools(project, ['NotebookEdit']);
      expect(result.ok).toBe(false);
      expect(readFileSync(settings, 'utf8')).toBe(before);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

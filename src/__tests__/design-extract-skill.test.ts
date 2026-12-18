import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_DIR = join(ROOT, 'skills', 'design-extract');
const SKILL = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf-8');
const PLUGIN = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf-8')) as { skills: string[] };
const FRAGMENTS = ['tokens.md', 'components.md', 'product.md', 'output-layout.md'];

describe('design-extract skill contract', () => {
  it('is named design-extract and is user-invoked only', () => {
    expect(SKILL).toMatch(/^name: design-extract$/m);
    expect(SKILL).toMatch(/^disable-model-invocation: true$/m);
  });

  it('keeps the core SKILL.md under 3500 bytes', () => {
    expect(Buffer.byteLength(SKILL)).toBeLessThan(3500);
  });

  it('ships the four fragments the core points at', () => {
    for (const fragment of FRAGMENTS) {
      expect(existsSync(join(SKILL_DIR, 'references', fragment)), fragment).toBe(true);
      expect(SKILL).toContain(`references/${fragment}`);
    }
  });

  it('runs the two deterministic scripts from the plugin root', () => {
    for (const script of ['extract-tokens.mjs', 'cluster-colors.mjs']) {
      expect(existsSync(join(ROOT, 'scripts', script)), script).toBe(true);
      expect(SKILL).toContain(`\${CLAUDE_PLUGIN_ROOT}/scripts/${script}`);
    }
  });

  it('states the four confidence levels of the token scheme', () => {
    for (const level of ['0.95', '0.90', '0.60', '0.40']) {
      expect(SKILL).toContain(level);
    }
  });

  it('names the MIT source of the confidence scheme in a comment', () => {
    expect(SKILL).toContain('<!-- ');
    expect(SKILL).toContain('claude-octopus');
    expect(SKILL).toContain('MIT');
  });

  it('is registered in the plugin manifest', () => {
    expect(PLUGIN.skills).toContain('./skills/design-extract/');
  });
});

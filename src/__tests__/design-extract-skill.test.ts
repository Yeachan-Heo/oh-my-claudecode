import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILL_DIR = join(ROOT, 'skills', 'design-extract');
const SKILL = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf-8');
const PLUGIN = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf-8')) as { skills: string[] };
const FRAGMENTS = ['tokens.md', 'components.md', 'product.md', 'output-layout.md'];
const TOKENS = readFileSync(join(SKILL_DIR, 'references', 'tokens.md'), 'utf-8');
const LAYOUT = readFileSync(join(SKILL_DIR, 'references', 'output-layout.md'), 'utf-8');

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

  it('gives a plugin-root fallback for the skill directory when the host did not fill in CLAUDE_SKILL_DIR', () => {
    expect(SKILL).toContain('$CLAUDE_PLUGIN_ROOT/skills/design-extract/');
  });

  it('keeps the colour files in one place: input under 90_evidence, clusters under 10_design', () => {
    expect(SKILL).toContain('design-extract/90_evidence/colors.json');
    expect(SKILL).toContain('--out design-extract/10_design/clusters.json');
    expect(TOKENS).toContain('--in <out>/90_evidence/colors.json --out <out>/10_design/clusters.json');
    expect(TOKENS).not.toContain('Keep them in `90_evidence/`');
    expect(TOKENS).not.toContain('--out clusters.json');
    expect(LAYOUT).toMatch(/Scripts write only .*clusters\.json/);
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

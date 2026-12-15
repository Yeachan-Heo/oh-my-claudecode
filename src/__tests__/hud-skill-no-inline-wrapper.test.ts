import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const root = join(__dirname, '..', '..');

const SKILL_PATH = join(root, 'skills', 'hud', 'SKILL.md');

describe('HUD skill — no inline wrapper', () => {
  const content = readFileSync(SKILL_PATH, 'utf8');

  it('does not embed an inline HUD wrapper script', () => {
    // The canonical wrapper lives in scripts/lib/hud-wrapper-template.txt.
    // The skill must copy from there, not embed its own version.
    // Match signatures unique to the wrapper body that should never appear inline.
    expect(content).not.toMatch(/async function main\(\)\s*\{/);
    expect(content).not.toMatch(/OMC_DEV.*===.*"1"/);
    expect(content).not.toMatch(/import.*from\s*["']node:fs["']/);
  });

  it('installs through the setup script, which copies the canonical template', () => {
    expect(content).toMatch(/hud-setup\.mjs/);
    const setupScript = readFileSync(join(root, 'scripts', 'hud-setup.mjs'), 'utf8');
    expect(setupScript).toMatch(/hud-wrapper-template\.txt/);
    expect(setupScript).toMatch(/config-dir\.mjs/);
  });
});

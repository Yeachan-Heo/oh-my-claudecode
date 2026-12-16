import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const root = join(__dirname, '..', '..');

const TS_PATH = join(root, 'src', 'lib', 'hud-wrapper-template.ts');

describe('HUD wrapper template — TS reader', () => {
  it('TS module reads scripts/lib/hud-wrapper-template.txt', () => {
    const src = readFileSync(TS_PATH, 'utf8');
    expect(src).toMatch(/readFileSync\(/);
    expect(src).toMatch(
      /['"]scripts['"],\s*['"]lib['"],\s*['"]hud-wrapper-template\.txt['"]/,
    );
  });
});

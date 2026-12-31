// Vision check of the model the client asks for: the context-window suffix ("[1m]") is ignored on both sides of the comparison.
// Pure function of the profile object: no HOME, no network.
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { mainHasVision } = require(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'provider', 'lib', 'vision.cjs'));

function profileWith(tierId: string, extraModels: Record<string, { id: string; vision: boolean }> = {}) {
  return {
    models: {
      opus: { id: tierId, vision: true },
      sonnet: { id: 'acme-small', vision: false },
      haiku: { id: 'acme-mini', vision: false },
    },
    extraModels,
  };
}

describe('mainHasVision with a context-window suffix', () => {
  it('matches the model the client asks for, with or without the suffix on the profile id', () => {
    // Claude Code sends the id without "[1m]"; the profile tier carries it.
    expect(mainHasVision(profileWith('acme-large[1m]'), 'acme-large')).toBe(true);
    expect(mainHasVision(profileWith('acme-large[1m]'), 'acme-large[1m]')).toBe(true);
    expect(mainHasVision(profileWith('acme-large'), 'acme-large[1m]')).toBe(true);
    expect(mainHasVision(profileWith('acme-large[1m]'), 'acme-small')).toBe(false);

    // The same comparison for a vision extra model.
    const extra = profileWith('acme-large', { bridge: { id: 'acme-vision[1m]', vision: true } });
    expect(mainHasVision(extra, 'acme-vision')).toBe(true);
  });
});

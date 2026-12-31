import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { createRouter } = require('../../scripts/provider/lib/router.cjs') as {
  createRouter: (options: object) => unknown;
};

const DAY = 24 * 3600_000;
const NOW = Date.UTC(2026, 11, 31);

describe('router state prune at gateway start', () => {
  it('keeps vision-settings.json and removes an old session state of the same directory', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'omc-route-prune-'));
    try {
      const route = join(stateDir, 'route');
      mkdirSync(route, { recursive: true });
      const settings = join(route, 'vision-settings.json');
      const oldState = join(route, 'session-old.json');
      writeFileSync(settings, JSON.stringify({ timeoutMs: 5000, models: {} }));
      writeFileSync(oldState, JSON.stringify({ model: 'b', digest: 'x', at: 0, state: null }));
      const old = new Date(NOW - 8 * DAY);
      utimesSync(settings, old, old);
      utimesSync(oldState, old, old);

      createRouter({
        stateDir,
        mod: { route: async () => null },
        virtualModels: ['v'],
        timeoutMs: 1000,
        models: { opus: { id: 'a' }, sonnet: { id: 'b' }, haiku: { id: 'c' } },
        logger: { line() {} },
        now: () => NOW,
      });

      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ timeoutMs: 5000, models: {} });
      expect(existsSync(oldState)).toBe(false);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

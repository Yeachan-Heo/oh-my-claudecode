import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isHudDebugOn } from '../debug.js';
import { executeCustomProvider } from '../custom-rate-provider.js';

const ENV_KEYS = ['OMC_DEBUG', 'CLAUDE_CONFIG_DIR', 'OMC_CLAUDE_CONFIG_DIR'] as const;
const OFF_VALUES = ['', '0', 'false', ' ', 'False', ' 0 '];
const ON_VALUES = ['1', 'true', 'yes', 'on', 'hud'];

describe('isHudDebugOn', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('is off when OMC_DEBUG is unset', () => {
    delete process.env.OMC_DEBUG;
    expect(isHudDebugOn()).toBe(false);
  });

  it.each(OFF_VALUES)('is off for OMC_DEBUG=%j', (value) => {
    process.env.OMC_DEBUG = value;
    expect(isHudDebugOn()).toBe(false);
  });

  it.each(ON_VALUES)('is on for OMC_DEBUG=%j', (value) => {
    process.env.OMC_DEBUG = value;
    expect(isHudDebugOn()).toBe(true);
  });
});

describe('HUD OMC_DEBUG stderr output', () => {
  const saved: Record<string, string | undefined> = {};
  let configDir: string;

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    configDir = mkdtempSync(join(tmpdir(), 'omc-hud-debug-'));
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.OMC_CLAUDE_CONFIG_DIR;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(configDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // Both commands fail without writing a cache, so each call reaches the debug branch.
  async function runFailingProvider(): Promise<void> {
    await executeCustomProvider({ type: 'custom', command: 'exit 3' });
    await executeCustomProvider({ type: 'custom', command: 'printf not-json' });
  }

  it.each(OFF_VALUES)('writes nothing to stderr for OMC_DEBUG=%j', async (value) => {
    if (process.platform === 'win32') return;
    process.env.OMC_DEBUG = value;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runFailingProvider();
    expect(spy).not.toHaveBeenCalled();
  }, 5_000);

  it.each(ON_VALUES)('writes to stderr for OMC_DEBUG=%j', async (value) => {
    if (process.platform === 'win32') return;
    process.env.OMC_DEBUG = value;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runFailingProvider();
    expect(spy).toHaveBeenCalledTimes(2);
  }, 5_000);
});

describe('HUD modules read OMC_DEBUG only through isHudDebugOn', () => {
  const hudDir = fileURLToPath(new URL('..', import.meta.url));

  it.each(['index.ts', 'custom-rate-provider.ts', 'usage-api.ts'])(
    '%s imports and calls isHudDebugOn',
    (file) => {
      const source = readFileSync(join(hudDir, file), 'utf8');
      expect(source).not.toContain('process.env.OMC_DEBUG');
      expect(source).toMatch(/import \{ isHudDebugOn \} from ["']\.\/debug\.js["'];/);
      expect(source).toContain('isHudDebugOn()');
    },
  );
});

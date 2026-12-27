import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { addUnifiedMcpRegistryEntry, getUnifiedMcpRegistryPath } from '../mcp-registry.js';

// Only this file refuses chmod: the registry tests above need chmod to work.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    chmodSync: vi.fn(() => {
      throw Object.assign(new Error('EPERM: operation not permitted, chmod'), { code: 'EPERM' });
    }),
  };
});

describe('unified MCP registry write when chmod is refused', () => {
  let testRoot: string;
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    testRoot = mkdtempSync(join(tmpdir(), 'omc-mcp-chmod-'));
    mkdirSync(join(testRoot, 'omc'), { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = join(testRoot, '.claude');
    process.env.CLAUDE_MCP_CONFIG_PATH = join(testRoot, '.claude.json');
    process.env.CODEX_HOME = join(testRoot, '.codex');
    process.env.OMC_MCP_REGISTRY_PATH = join(testRoot, 'omc', 'mcp-registry.json');
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(testRoot, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('writes the registry when chmod is refused, and does not fail the sync', () => {
    const registryPath = getUnifiedMcpRegistryPath();
    writeFileSync(registryPath, JSON.stringify({ keep: { command: 'keep-cmd' } }));

    addUnifiedMcpRegistryEntry('acme-plain', { command: 'acme-cmd' });

    expect(vi.mocked(chmodSync)).toHaveBeenCalledWith(registryPath, 0o600);
    expect(JSON.parse(readFileSync(registryPath, 'utf-8'))).toEqual({
      keep: { command: 'keep-cmd' },
      'acme-plain': { command: 'acme-cmd' },
    });
  });
});

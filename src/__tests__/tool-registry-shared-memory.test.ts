/**
 * agents.sharedMemory.enabled decides at registration whether the shared_memory_* tools
 * are part of the standalone registry; the default (key absent) keeps them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const SAVED_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
const SAVED_TASK_LIST = process.env.OMC_TASK_LIST;
let configDir: string;

async function loadRegistry(config?: unknown) {
  if (config !== undefined) {
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify(config));
  }
  process.env.CLAUDE_CONFIG_DIR = configDir;
  vi.resetModules();
  return import('../mcp/tool-registry.js');
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'tool-registry-shared-memory-'));
  delete process.env.OMC_TASK_LIST;
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
  if (SAVED_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = SAVED_CONFIG_DIR;
  if (SAVED_TASK_LIST === undefined) delete process.env.OMC_TASK_LIST;
  else process.env.OMC_TASK_LIST = SAVED_TASK_LIST;
  vi.resetModules();
});

const sharedMemoryNames = (names: string[]) => names.filter((n) => n.startsWith('shared_memory_'));

describe('shared memory registration', () => {
  it('registers the five shared_memory_* tools with no config file (default enabled)', async () => {
    const registry = await loadRegistry();
    expect(registry.allTools).toHaveLength(50);
    expect(sharedMemoryNames(registry.allTools.map((t) => t.name))).toHaveLength(5);
  });

  it('registers them when the config key is absent', async () => {
    const registry = await loadRegistry({});
    expect(registry.allTools).toHaveLength(50);
  });

  it('leaves them out of the registry and the ListTools response when agents.sharedMemory.enabled is false', async () => {
    const registry = await loadRegistry({ agents: { sharedMemory: { enabled: false } } });
    expect(registry.allTools).toHaveLength(45);
    expect(sharedMemoryNames(registry.allTools.map((t) => t.name))).toEqual([]);
    expect(registry.buildListToolsResponse().tools.map((t) => t.name)).not.toContain('shared_memory_write');
  });

  it('registers them again when the key is true', async () => {
    const registry = await loadRegistry({ agents: { sharedMemory: { enabled: true } } });
    expect(registry.allTools).toHaveLength(50);
  });
});

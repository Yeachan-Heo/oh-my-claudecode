import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ARGS = ['costs $$5', 'pid=$$', 'use $& here', "it's $' x", 'a $` b', 'keep $1 and $<x>'];

describe('$ARGUMENTS is substituted literally', () => {
  const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
  let configDir: string;

  beforeEach(() => {
    vi.resetModules();
    configDir = join(tmpdir(), `omc-args-literal-${process.pid}-${Date.now()}`);
    mkdirSync(join(configDir, 'commands'), { recursive: true });
    writeFileSync(
      join(configDir, 'commands', 'argsfixture.md'),
      '---\ndescription: fixture\n---\nBEFORE <$ARGUMENTS> AFTER\n',
    );
    process.env.CLAUDE_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    rmSync(configDir, { recursive: true, force: true });
  });

  it.each(ARGS)('expandCommand keeps %j', async (args) => {
    const { expandCommand } = await import('../commands/index.js');
    expect(expandCommand('argsfixture', args)?.prompt).toBe(`BEFORE <${args}> AFTER`);
  });
});

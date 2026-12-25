/* global process */
// Reproduces the hook matcher gap of scripts/provider/lib/settings.cjs (GUARD_MATCHER): the guard entry of the launcher copy
// and of the accounts copy names neither the PowerShell tool nor the mcp__ tools (D04743, D04759).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile } from '../provider/_helpers.mjs';

const require = createRequire(import.meta.url);
const settings = require(fileURLToPath(new URL('../../../scripts/provider/lib/settings.cjs', import.meta.url)));
const { loadProfile } = require(fileURLToPath(new URL('../../../scripts/provider/lib/profile.cjs', import.meta.url)));

describe('provider guard hook matcher covers PowerShell and MCP tools', () => {
  let tmp;
  beforeAll(() => { tmp = makeTmp('s5968-matcher-'); });
  afterAll(() => tmp.cleanup());

  it('[D04743] [D04759] the guard entry of the launcher copy and of the accounts copy matches PowerShell and mcp__ tools', () => {
    const dir = join(tmp.dir, 'matcher');
    mkdirSync(dir, { recursive: true });
    const target = join(dir, 'worker-target');
    writeFileSync(target, '#!/bin/sh\n', { mode: 0o755 });
    const { env } = writeProfile(join(dir, 'profile'), { shimNames: [] });
    const { profile } = loadProfile(env);
    const launcherEnv = { PATH: '/fixture/bin', HOME: tmp.home, CLAUDE_CONFIG_DIR: join(tmp.dir, 'claude-config'), OMC_PROVIDER_SHIM_DIR: join(dir, 'shims') };

    const launcher = settings.addProvider({}, {
      profile,
      env: launcherEnv,
      file: join(dir, 'copy.json'),
      target,
      guardPath: join(dir, 'guard'),
      executor: true,
    });
    const launcherMatcher = launcher.hooks.PreToolUse.at(-1).matcher;
    expect(launcherMatcher, 'launcher copy matcher').toMatch(/PowerShell/);
    expect(launcherMatcher, 'launcher copy matcher').toMatch(/mcp__/);

    const accounts = settings.accountWorkerSettings({}, {
      guardPath: join(dir, 'guard'),
      profile,
      accountsDir: join(dir, 'accounts'),
      proxyDir: join(dir, 'proxy'),
    });
    const accountsMatcher = accounts.hooks.PreToolUse.at(-1).matcher;
    expect(accountsMatcher, 'accounts copy matcher').toMatch(/PowerShell/);
    expect(accountsMatcher, 'accounts copy matcher').toMatch(/mcp__/);
  });
});

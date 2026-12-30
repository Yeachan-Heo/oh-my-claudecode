/**
 * Tests for OMC session factories and the eager MCP singleton
 *
 * Verifies that the first synchronous session has a usable MCP server and that
 * synchronous and asynchronous callers share the same server.
 *
 * Issue #5055: A cold Node process prevents warmed module caches from hiding
 * regressions in the synchronous initialization contract.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
import { createOmcSessionAsync, createOmcSession } from '../src/index.js';

it('loads the external ESM session from the bundled CommonJS CLI for info and test-prompt', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const cwd = mkdtempSync(join(tmpdir(), 'omc-cli-session-'));
  try {
    for (const dir of ['src', 'scripts', 'agents', 'node_modules']) {
      symlinkSync(join(root, dir), join(cwd, dir), 'junction');
    }
    // Principles must resolve inside the installed package, not through a symlink.
    cpSync(join(root, 'skills/principles'), join(cwd, 'skills/principles'), { recursive: true });
    copyFileSync(join(root, 'package.json'), join(cwd, 'package.json'));
    // Native guidance resolves real paths and requires package-contained resources.
    cpSync(join(root, 'skills'), join(cwd, 'skills'), { recursive: true });
    const run = (...args: string[]) => execFileSync(process.execPath, args, {
      // Compiling all of src takes over 30 seconds on a busy CI runner.
      cwd, encoding: 'utf8', timeout: 120000,
    });
    run(join(root, 'scripts/build-cli.mjs'));
    const cli = join(cwd, 'bridge/cli.cjs');
    // Newer Node can require ESM, so successful execution alone isn't enough.
    const bundle = readFileSync(cli, 'utf8');
    expect(bundle).toMatch(/import\(["']\.\.\/dist\/index\.js["']\)/);
    expect(bundle).not.toMatch(/require\(["']@anthropic-ai\/claude-agent-sdk["']\)/);

    // Preserve the published module layout for import.meta.url asset lookups.
    run(join(root, 'node_modules/typescript/bin/tsc'), 'src/index.ts', '--noCheck',
      '--target', 'ES2022', '--module', 'NodeNext', '--rootDir', 'src', '--outDir', 'dist');
    expect(run(cli, 'info')).toContain('MCP Servers:');
    expect(run(cli, 'test-prompt', 'analyze this code')).toContain('Enhanced prompt:');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 240000);

describe('OMC session factories and eager MCP initialization', () => {
  it('provides a usable SDK server in the first synchronous session in a cold Node process', () => {
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', '--input-type=module', '--eval', `
        import assert from 'node:assert/strict';
        import { createOmcSession, createOmcSessionAsync } from './src/index.ts';

        // No await or asynchronous factory call may precede these assertions.
        const syncSession = createOmcSession();
        const server = syncSession.queryOptions.options.mcpServers['t'];
        assert.ok(server);
        assert.equal(server.type, 'sdk');
        assert.equal(server.name, 't');
        assert.ok(server.instance);
        assert.equal(typeof server.instance.connect, 'function');
        assert.equal(typeof server.instance.close, 'function');

        const asyncSession = await createOmcSessionAsync();
        assert.strictEqual(asyncSession.queryOptions.options.mcpServers['t'], server);
        assert.strictEqual(createOmcSession().queryOptions.options.mcpServers['t'], server);
      `,
    ], {
      cwd: new URL('../', import.meta.url),
      encoding: 'utf8',
      timeout: 30000,
    });

    expect(result.error).toBeUndefined();
    expect(result.signal, result.stderr).toBeNull();
    expect(result.status, result.stderr).toBe(0);
  }, 35000);

  it('shares the same singleton across concurrent getOmcToolsServer calls', async () => {
    vi.resetModules();
    const tools = await import('../src/mcp/omc-tools-server.js');
    const [first, second] = await Promise.all([
      tools.getOmcToolsServer(),
      tools.getOmcToolsServer(),
    ]);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
    expect(tools.omcToolsServer).toBe(first);
  });

  describe('createOmcSessionAsync()', () => {
    it('should return a session with initialized MCP server', async () => {
      const session = await createOmcSessionAsync();

      // Verify session structure
      expect(session).toBeDefined();
      expect(session.queryOptions).toBeDefined();
      expect(session.queryOptions.options).toBeDefined();

      // Verify MCP server is initialized (not null)
      expect(session.queryOptions.options.mcpServers).toBeDefined();
      expect(session.queryOptions.options.mcpServers['t']).toBeDefined();
      expect(session.queryOptions.options.mcpServers['t']).not.toBeNull();
    });

    it('should include cwd in the returned session options', async () => {
      const session = await createOmcSessionAsync();

      expect(session.queryOptions.options.cwd).toBeDefined();
      expect(typeof session.queryOptions.options.cwd).toBe('string');
      expect(session.queryOptions.options.cwd.length).toBeGreaterThan(0);
    });

    it('should include systemPrompt, agents, and tools in session', async () => {
      const session = await createOmcSessionAsync();

      expect(session.queryOptions.options.systemPrompt).toBeDefined();
      expect(typeof session.queryOptions.options.systemPrompt).toBe('string');
      expect(session.queryOptions.options.systemPrompt.length).toBeGreaterThan(0);

      expect(session.queryOptions.options.agents).toBeDefined();
      expect(typeof session.queryOptions.options.agents).toBe('object');

      expect(session.queryOptions.options.allowedTools).toBeDefined();
      expect(Array.isArray(session.queryOptions.options.allowedTools)).toBe(true);
    });

    it('should properly initialize state and config', async () => {
      const session = await createOmcSessionAsync();

      expect(session.state).toBeDefined();
      expect(session.state.activeAgents).toBeDefined();
      expect(session.state.backgroundTasks).toBeDefined();

      expect(session.config).toBeDefined();
      expect(session.processPrompt).toBeDefined();
      expect(session.detectKeywords).toBeDefined();
    });

    it('should respect workingDirectory option when provided', async () => {
      const testDir = process.cwd();
      const session = await createOmcSessionAsync({ workingDirectory: testDir });

      expect(session.queryOptions.options.cwd).toBeDefined();
      expect(session.queryOptions.options.cwd).toBe(testDir);
    });
  });

  describe('createOmcSession() synchronous factory', () => {
    it('should return a session synchronously', () => {
      // This should not be async or throw
      const session = createOmcSession();

      expect(session).toBeDefined();
      expect(session.queryOptions).toBeDefined();
      expect(session.queryOptions.options).toBeDefined();
    });

    it('should include cwd in synchronous session options', () => {
      const session = createOmcSession();

      expect(session.queryOptions.options.cwd).toBeDefined();
      expect(typeof session.queryOptions.options.cwd).toBe('string');
    });

    it('should properly initialize synchronous state', () => {
      const session = createOmcSession();

      expect(session.state).toBeDefined();
      expect(session.state.activeAgents).toBeDefined();
      expect(session.state.backgroundTasks).toBeDefined();

      expect(session.config).toBeDefined();
    });
  });

  describe('async vs sync session initialization contract', () => {
    it('should both have matching system structure', async () => {
      const syncSession = createOmcSession();
      const asyncSession = await createOmcSessionAsync();

      // Both should have the same top-level keys
      expect(Object.keys(syncSession)).toEqual(expect.arrayContaining(Object.keys(asyncSession)));

      // Both should have queryOptions structure
      expect(syncSession.queryOptions).toBeDefined();
      expect(asyncSession.queryOptions).toBeDefined();

      // Both should have options with cwd
      expect(syncSession.queryOptions.options.cwd).toBeDefined();
      expect(asyncSession.queryOptions.options.cwd).toBeDefined();
    });

    it('sync and async sessions should share the initialized MCP server', async () => {
      const syncSession = createOmcSession();
      const syncServer = syncSession.queryOptions.options.mcpServers['t'];
      expect(syncServer).toBeDefined();
      expect(syncServer).not.toBeNull();
      expect(syncServer).toMatchObject({ type: 'sdk', name: 't' });
      const asyncSession = await createOmcSessionAsync();

      // Both factories must expose the same ready singleton.
      expect(asyncSession.queryOptions.options.mcpServers['t']).toBeDefined();
      expect(asyncSession.queryOptions.options.mcpServers['t']).not.toBeNull();
      expect(asyncSession.queryOptions.options.mcpServers['t']).toBe(syncServer);

      expect(syncSession.queryOptions.options.cwd).toBe(asyncSession.queryOptions.options.cwd);
      expect(createOmcSession().queryOptions.options.mcpServers['t'])
        .toBe(asyncSession.queryOptions.options.mcpServers['t']);
    });
  });
});

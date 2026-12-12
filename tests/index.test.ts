/**
 * Tests for OMC session factory and deferred MCP initialization
 *
 * Verifies that createOmcSessionAsync() properly waits for MCP server initialization
 * before returning the session, and that getOmcToolsServer() returns a usable server.
 *
 * Issue #5055: These tests ensure async initialization does not break existing
 * synchronous consumers and that async consumers get properly initialized servers.
 */

import { describe, it, expect, vi } from 'vitest';
import { createOmcSessionAsync, createOmcSession } from '../src/index.js';

describe('OMC session factory and deferred initialization', () => {
  it('shares the same server across concurrent cold starts and synchronous callers', async () => {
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

    it('async should have initialized MCP server while sync may not', async () => {
      const syncSession = createOmcSession();
      const asyncSession = await createOmcSessionAsync();

      // Async session MUST have initialized MCP server
      expect(asyncSession.queryOptions.options.mcpServers['t']).toBeDefined();
      expect(asyncSession.queryOptions.options.mcpServers['t']).not.toBeNull();

      expect(syncSession.queryOptions.options.cwd).toBe(asyncSession.queryOptions.options.cwd);
      expect(createOmcSession().queryOptions.options.mcpServers['t'])
        .toBe(asyncSession.queryOptions.options.mcpServers['t']);
    });
  });
});

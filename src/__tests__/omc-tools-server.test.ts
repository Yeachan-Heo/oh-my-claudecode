import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { omcToolsServer, omcToolNames, getOmcToolNames, _getAllToolNamesForTests } from '../mcp/omc-tools-server.js';
import { createOmcSession } from '../index.js';
import { allTools as registryTools, buildListToolsResponse } from '../mcp/tool-registry.js';

const interopEnabled = process.env.OMC_INTEROP_TOOLS_ENABLED === '1';
const totalTools = interopEnabled ? 58 : 50;
const withoutLsp = interopEnabled ? 46 : 38;
const withoutAst = interopEnabled ? 56 : 48;
const withoutPython = interopEnabled ? 57 : 49;
const withoutSkills = interopEnabled ? 55 : 47;

describe('omc-tools-server', () => {
  describe('omcToolNames', () => {
    it('should export expected tools total', () => {
      expect(omcToolNames).toHaveLength(totalTools);
    });

    it('should have 12 LSP tools', () => {
      const lspTools = omcToolNames.filter(n => n.includes('lsp_'));
      expect(lspTools).toHaveLength(12);
    });

    it('should have 2 AST tools', () => {
      const astTools = omcToolNames.filter(n => n.includes('ast_'));
      expect(astTools).toHaveLength(2);
    });

    it('should have python_repl tool', () => {
      expect(omcToolNames).toContain('mcp__t__python_repl');
    });

    it('should have session_search tool', () => {
      expect(omcToolNames).toContain('mcp__t__session_search');
    });

    it('should use correct MCP naming format', () => {
      omcToolNames.forEach(name => {
        expect(name).toMatch(/^mcp__t__/);
      });
    });
  });

  describe('getOmcToolNames', () => {
    it('should return all tools by default', () => {
      const tools = getOmcToolNames();
      expect(tools).toHaveLength(totalTools);
    });

    it('should filter out LSP tools when includeLsp is false', () => {
      const tools = getOmcToolNames({ includeLsp: false });
      expect(tools.some(t => t.includes('lsp_'))).toBe(false);
      expect(tools).toHaveLength(withoutLsp);
    });

    it('should filter out AST tools when includeAst is false', () => {
      const tools = getOmcToolNames({ includeAst: false });
      expect(tools.some(t => t.includes('ast_'))).toBe(false);
      expect(tools).toHaveLength(withoutAst);
    });

    it('should filter out python_repl when includePython is false', () => {
      const tools = getOmcToolNames({ includePython: false });
      expect(tools.some(t => t.includes('python_repl'))).toBe(false);
      expect(tools).toHaveLength(withoutPython);
    });

    it('should filter out skills tools', () => {
      const names = getOmcToolNames({ includeSkills: false });
      expect(names).toHaveLength(withoutSkills);
      expect(names.every(n => !n.includes('load_omc_skills') && !n.includes('list_omc_skills'))).toBe(true);
    });

    it('should have 3 skills tools', () => {
      const skillsTools = omcToolNames.filter(n => n.includes('load_omc_skills') || n.includes('list_omc_skills'));
      expect(skillsTools).toHaveLength(3);
    });

    it('supports includeInterop filter option', () => {
      const withInterop = getOmcToolNames({ includeInterop: true });
      const withoutInterop = getOmcToolNames({ includeInterop: false });

      if (interopEnabled) {
        expect(withInterop.some(n => n.includes('interop_'))).toBe(true);
      }
      expect(withoutInterop.some(n => n.includes('interop_'))).toBe(false);
    });
  });

  describe('omcToolsServer', () => {
    it('should be defined', () => {
      expect(omcToolsServer).toBeDefined();
    });

    it('gives a session with its own working directory a session-scoped tool server', () => {
      const dir = mkdtempSync(join(tmpdir(), 'omc-session-cwd-'));
      try {
        const session = createOmcSession({ workingDirectory: dir, skipConfigLoad: true, skipContextInjection: true });
        expect((session.queryOptions.options.mcpServers as Record<string, unknown>).t).not.toBe(omcToolsServer);
        const sameDir = createOmcSession({
          workingDirectory: process.cwd(),
          skipConfigLoad: true,
          skipContextInjection: true,
        });
        expect((sameDir.queryOptions.options.mcpServers as Record<string, unknown>).t).toBe(omcToolsServer);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('standalone registry', () => {
    it('serves the standalone tools first, in the same order; interop tools come after them', () => {
      const standalone = buildListToolsResponse().tools.map(t => `mcp__t__${t.name}`);
      expect(_getAllToolNamesForTests().slice(0, standalone.length)).toEqual(standalone);
    });

    it('python_repl answers with MCP content, not a bare string', async () => {
      const python = registryTools.find(t => t.name === 'python_repl');
      const result = await python!.handler({});
      expect(result.content[0].text).toContain('Validation Error');
    });
  });
});

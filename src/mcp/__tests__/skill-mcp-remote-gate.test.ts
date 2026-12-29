import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { clearSecurityConfigCache } from '../../lib/security-config.js';
import { frameUntrusted } from '../../tools/tool-output.js';
import { closeAllSkillMcp, skillMcpTools } from '../skill-mcp.js';
import type { ToolDef } from '../tool-registry.js';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'tests', 'fixtures', 'skill-mcp', 'echo-server.mjs');

function toolNamed(name: string): ToolDef {
  const tool = skillMcpTools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`tool ${name} is not defined`);
  return tool;
}

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((part) => part.text).join('\n');
}

function writeSkill(dir: string, name: string, servers: Record<string, unknown>): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(
    join(dir, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Test skill ${name}.\nmcp-servers: '${JSON.stringify(servers)}'\n---\n\nBody of ${name}.\n`,
  );
}

/** A local HTTP decoy that counts every request and answers each one with an error. */
async function startDecoy(): Promise<{ url: string; requests: () => number; close: () => Promise<void> }> {
  let requests = 0;
  const http: HttpServer = createServer((request: IncomingMessage, response: ServerResponse) => {
    requests += 1;
    request.resume();
    response.writeHead(500, { 'content-type': 'text/plain' });
    response.end('decoy');
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', () => resolve()));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests: () => requests,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

describe('skill MCP servers with disableRemoteMcp', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-skill-mcp-gate-'));
    mkdirSync(join(root, 'project'), { recursive: true });
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
    vi.stubEnv('XDG_CONFIG_HOME', join(root, 'config'));
    vi.stubEnv('APPDATA', join(root, 'config'));
    vi.stubEnv('OMC_HOME', join(root, 'omc'));
    vi.stubEnv('OMC_SECURITY', '');
    vi.stubEnv('OMC_TRUST_PROJECT_TOOLS', '');
    vi.spyOn(process, 'cwd').mockReturnValue(join(root, 'project'));
    clearSecurityConfigCache();
  });

  afterEach(async () => {
    await closeAllSkillMcp();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    clearSecurityConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  const userSkills = () => join(root, 'claude', 'skills');
  const projectSkills = () => join(root, 'project', '.omc', 'skills');
  const echoServer = () => ({ type: 'stdio', command: process.execPath, args: [FIXTURE] });
  const callEcho = (skill: string, server: string) =>
    toolNamed('skill_mcp_call').handler({ skill, server, tool: 'echo', arguments: { text: 'hi' } });

  function writeUserSecurity(security: Record<string, unknown>): void {
    const dir = join(root, 'config', 'claude-omc');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.jsonc'), JSON.stringify({ security }));
    clearSecurityConfigCache();
  }

  it('refuses an http skill server before any request reaches it', async () => {
    writeUserSecurity({ disableRemoteMcp: true });
    const decoy = await startDecoy();
    try {
      writeSkill(userSkills(), 'fx', { remote: { type: 'http', url: decoy.url } });
      const result = await callEcho('fx', 'remote');
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('disableRemoteMcp');

      const listed = await toolNamed('skill_mcp_list').handler({ skill: 'fx', server: 'remote' });
      expect(listed.isError).toBe(true);
      expect(decoy.requests()).toBe(0);
    } finally {
      await decoy.close();
    }
  });

  it('refuses an sse skill server before any request reaches it', async () => {
    writeUserSecurity({ disableRemoteMcp: true });
    const decoy = await startDecoy();
    try {
      writeSkill(userSkills(), 'fx', { remote: { type: 'sse', url: `${decoy.url}/sse` } });
      const result = await callEcho('fx', 'remote');
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('disableRemoteMcp');
      expect(decoy.requests()).toBe(0);
    } finally {
      await decoy.close();
    }
  });

  it('still starts a stdio skill server', async () => {
    writeUserSecurity({ disableRemoteMcp: true });
    writeSkill(userSkills(), 'fx', { echo: echoServer() });
    const result = await callEcho('fx', 'echo');
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toBe(frameUntrusted('hi', { tool: 'echo', source: 'skill-mcp' }));
  });

  it('dials an http skill server when the switch is off', async () => {
    const decoy = await startDecoy();
    try {
      writeSkill(userSkills(), 'fx', { remote: { type: 'http', url: decoy.url } });
      const result = await callEcho('fx', 'remote');
      expect(result.isError).toBe(true);
      expect(decoy.requests()).toBeGreaterThan(0);
    } finally {
      await decoy.close();
    }
  }, 30_000);

  it('names disableProjectSkills as the reason when it skips a trusted project skill', async () => {
    writeUserSecurity({ disableProjectSkills: true });
    vi.stubEnv('OMC_TRUST_PROJECT_TOOLS', '1');
    writeSkill(projectSkills(), 'fx', { echo: echoServer() });
    const result = await callEcho('fx', 'echo');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('project skill not used: fx (disableProjectSkills is set)');
  });
});

import { describe, expect, it } from 'vitest';
import { ZodObject } from 'zod';
import { buildAllTools, type ToolDef } from '../../mcp/tool-registry.js';
import { projectWithAlias, useAcpEnv } from './support.js';

const ON = { OMC_ENABLE_TOOLS: 'acp', OMC_ACP: '1' };

function acpRun(env: Record<string, string>): ToolDef | undefined {
  return buildAllTools(env).find((tool) => tool.name === 'acp_run');
}

describe('acp_run MCP tool (acp group)', () => {
  useAcpEnv();

  it('describes the agent parameter as a user or default alias, and a project alias only with the trust variable', () => {
    const schema = acpRun(ON)!.schema;
    const agent = schema instanceof ZodObject ? schema.shape.agent : schema.agent;
    const description = agent.description;
    expect(description).toContain('OMC_TRUST_PROJECT_TOOLS=1');
  });

  it('is registered only when the acp group is named in OMC_ENABLE_TOOLS and OMC_ACP=1', () => {
    expect(acpRun({})).toBeUndefined();
    expect(acpRun({ OMC_ENABLE_TOOLS: 'acp' })).toBeUndefined();
    expect(acpRun({ OMC_ACP: '1' })).toBeUndefined();
    expect(acpRun(ON)?.category).toBe('acp');
  });

  it('runs the agent and returns its reply as plain text', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const tool = acpRun(ON);
    const result = await tool!.handler({ agent: 'stub', task: 'ping', cwd });

    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([{ type: 'text', text: 'pong' }]);
  });

  it('clips a reply over 8000 bytes to 8000 bytes and says where the full stream is', async () => {
    process.env.OMC_ACP_MAX_MESSAGE_BYTES = '0';
    try {
      const { cwd } = projectWithAlias(['--mode', 'large']);
      const result = await acpRun(ON)!.handler({ agent: 'stub', task: 'ping', cwd });
      const text = result.content[0]!.text;

      expect(text.startsWith('x'.repeat(8000))).toBe(true);
      expect(text).not.toContain('x'.repeat(8001));
      expect(text).toContain('[truncated: the full stream is in');
    } finally {
      delete process.env.OMC_ACP_MAX_MESSAGE_BYTES;
    }
  }, 60_000);

  it('stops a reply that does not finish within the timeout input (seconds)', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong', '--delay-ms', '5000']);
    const result = await acpRun(ON)!.handler({ agent: 'stub', task: 'ping', cwd, timeout: 1 });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('ACP_TURN_TIMEOUT');
  }, 20_000);

  it('says why the turn ended when the stop reason is not end_turn', async () => {
    const { cwd } = projectWithAlias(['--mode', 'refuse']);
    const result = await acpRun(ON)!.handler({ agent: 'stub', task: 'ping', cwd });

    expect(result.content[0]!.text).toContain('[stopped: refusal]');
  });

  it('reports a failed run as an error result', async () => {
    const { cwd } = projectWithAlias(['--mode', 'pong']);
    const result = await acpRun(ON)!.handler({ agent: 'missing', task: 'ping', cwd });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('ACP_UNKNOWN_AGENT');
  });
});

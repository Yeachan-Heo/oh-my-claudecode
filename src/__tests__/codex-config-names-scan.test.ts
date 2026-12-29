import { describe, expect, it } from 'vitest';
import { scanCodexMcpServers } from '../../scripts/lib/codex-config-names.mjs';

describe('scanCodexMcpServers and multiline strings', () => {
  it('skips a header-like line inside a multiline string and reads the tables around it', () => {
    const content = [
      '[mcp_servers.a]',
      'command = "x"',
      'developer_instructions = """',
      '[mcp_servers.hidden]',
      '"""',
      '[mcp_servers.b]',
      'command = "y"',
    ].join('\n');

    expect([...scanCodexMcpServers(content).names]).toEqual(['a', 'b']);
  });

  it('does not open a multiline string on a delimiter in a comment before the real table', () => {
    const content = ['model = "x" # przykład: a = """', '[mcp_servers.real]', 'command = "y"'].join('\n');

    const scan = scanCodexMcpServers(content);

    expect([...scan.names]).toEqual(['real']);
    expect(scan.skipped).toEqual([]);
  });

  it('does not open a multiline string on a delimiter inside a single-line string', () => {
    const content = ["developer_instructions = \"docstringi: x='''\"", '[mcp_servers.real]', 'command = "y"'].join('\n');

    expect([...scanCodexMcpServers(content).names]).toEqual(['real']);
  });

  it('still opens a multiline string after = and skips its body up to the closing delimiter', () => {
    const content = [
      '[mcp_servers.a]',
      'command = "x"',
      "developer_instructions = '''",
      '[mcp_servers.hidden]',
      "'''",
      '[mcp_servers.b]',
    ].join('\n');

    expect([...scanCodexMcpServers(content).names]).toEqual(['a', 'b']);
  });
});

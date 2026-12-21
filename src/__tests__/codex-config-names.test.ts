import { describe, expect, it } from 'vitest';
import { parseCodexMcpServerNames, scanCodexMcpServers } from '../../scripts/lib/codex-config-names.mjs';

describe('parseCodexMcpServerNames', () => {
  it('collects the server tables and ignores their sub-tables, comments and top-level keys', () => {
    const content = [
      'approval_policy = "never"',
      '# [mcp_servers.commented]',
      '[mcp_servers.github]',
      'command = "npx"',
      '[mcp_servers.github.env]',
      'TOKEN = "value"',
      '[mcp_servers.omc]  # trailing comment',
      '[profiles.review]',
      '[[mcp_servers.listed]]',
      '',
    ].join('\n');

    expect([...parseCodexMcpServerNames(content)]).toEqual(['github', 'omc']);
  });

  it('reads a quoted server name and keeps only names of letters, digits, dashes and underscores', () => {
    const content = '[mcp_servers."svc-1"]\n[mcp_servers."a.b"]\n[mcp_servers.ok_name]\n';

    expect([...parseCodexMcpServerNames(content)]).toEqual(['svc-1', 'ok_name']);
  });

  it('returns an empty set for an empty config', () => {
    expect(parseCodexMcpServerNames('').size).toBe(0);
  });
});

describe('scanCodexMcpServers', () => {
  it('reports a server name outside the simple form as skipped, with the name', () => {
    const scan = scanCodexMcpServers('[mcp_servers."a.b"]\n[mcp_servers.ok]\n');

    expect([...scan.names]).toEqual(['ok']);
    expect(scan.skipped).toEqual(['server "a.b" is not switched off (name outside letters, digits, _ and -)']);
  });

  it('reports an mcp_servers header that cannot be parsed, by line number, without its text', () => {
    const scan = scanCodexMcpServers('model = "x"\n[mcp_servers.broken\n[mcp_servers.ok]\n');

    expect([...scan.names]).toEqual(['ok']);
    expect(scan.skipped).toEqual(['line 2 is an mcp_servers header that cannot be parsed']);
  });

  it('does not report array tables or other sections, but reports a bare mcp_servers table by line number', () => {
    const scan = scanCodexMcpServers('[[mcp_servers.listed]]\n[profiles.review]\n[mcp_servers]\n');

    expect(scan.names.size).toBe(0);
    expect(scan.skipped).toEqual(['line 3 sets mcp_servers in a form that is not switched off']);
  });

  it('reports mcp_servers set as a dotted key, an inline table or in a profile table, by line number', () => {
    const scan = scanCodexMcpServers(
      'mcp_servers.github.command = "npx"\n[profiles.review]\nmcp_servers = {}\n[profiles.review.mcp_servers.x]\ncommand = "a"\n',
    );

    expect(scan.names.size).toBe(0);
    expect(scan.skipped).toEqual([
      'line 1 sets mcp_servers in a form that is not switched off',
      'line 3 sets mcp_servers in a form that is not switched off',
      'line 4 sets mcp_servers in a form that is not switched off',
    ]);
  });

  it('does not read a header-like line inside a multiline string as a table', () => {
    const scan = scanCodexMcpServers('notes = """\n[mcp_servers.fake]\n"""\n[mcp_servers.real]\ncommand = "a"\n');

    expect([...scan.names]).toEqual(['real']);
    expect(scan.skipped).toEqual([]);
  });
});

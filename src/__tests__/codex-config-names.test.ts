import { describe, expect, it } from 'vitest';
import { parseCodexMcpServerNames } from '../../scripts/lib/codex-config-names.mjs';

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

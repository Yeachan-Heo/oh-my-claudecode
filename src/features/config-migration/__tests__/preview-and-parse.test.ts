import { describe, expect, it } from 'vitest';
import { parseCodexMcpRegistryEntries } from '../../../installer/mcp-registry.js';
import { maskEntry } from '../plan.js';

// The preview is printed and handed to the model, so it must not carry secrets in args or url. A Codex table with a
// key the import does not carry must not look like a clean import.

describe('maskEntry (preview)', () => {
  it('masks the value that follows a secret-looking flag, and a key=value secret in args', () => {
    const masked = maskEntry({
      command: 'npx',
      args: ['-y', '@supabase/mcp-server-supabase', '--access-token', 'sbp_123', '--api-key=zzz999', '--port', '8080'],
    });
    expect(masked.args).toEqual(['-y', '@supabase/mcp-server-supabase', '--access-token', '***', '--api-key=***', '--port', '8080']);
  });

  it('strips the userinfo and the query string from url', () => {
    const masked = maskEntry({ url: 'https://user:pass@host.example.com/mcp?apiKey=abc123' });
    expect(masked.url).toBe('https://host.example.com/mcp');
  });

  it('masks a bare KEY=value whose key names a secret, and the value of --header and -H', () => {
    const masked = maskEntry({
      command: 'docker',
      args: ['run', '-e', 'SUPABASE_ACCESS_TOKEN=sbp_1', 'mcp-remote', '--header', 'Authorization: Bearer abc', '-H', 'X-Api-Key: k'],
    });
    expect(masked.args).toEqual(['run', '-e', 'SUPABASE_ACCESS_TOKEN=***', 'mcp-remote', '--header', '***', '-H', '***']);
  });

  it('strips the query string of a url that is an argument', () => {
    const masked = maskEntry({ command: 'npx', args: ['mcp-remote', 'https://host.example.com/mcp?apiKey=abc123'] });
    expect(masked.args).toEqual(['mcp-remote', 'https://host.example.com/mcp']);
  });
});

describe('maskEntry (preview): other schemes and flag forms', () => {
  it('strips the userinfo of a connection string in any scheme, not only http', () => {
    const masked = maskEntry({ command: 'npx', args: ['server-postgres', 'postgresql://user:pw-secret@host/db'] });
    expect(masked.args).toEqual(['server-postgres', 'postgresql://host/db']);
  });

  it('masks the url of a --flag=url form, the secret value of --env=KEY=value, and a --key or --pat value', () => {
    const masked = maskEntry({
      command: 'x',
      args: ['--db-url=postgres://u:pw-secret@h/db', '--env=API_KEY=sekret-value', '--key', 'key-value', '--pat', 'pat-value', '--path', '/work'],
    });
    expect(JSON.stringify(masked.args)).not.toMatch(/pw-secret|sekret-value|key-value|pat-value/);
    expect(masked.args).toContain('--env=API_KEY=***');
    expect(masked.args).toContain('--path');
    expect(masked.args).toContain('/work');
  });
});

describe('parseCodexMcpRegistryEntries', () => {
  it('reads an args array that spans lines, with a trailing comma, as the whole array', () => {
    const parsed = parseCodexMcpRegistryEntries([
      '[mcp_servers.fs]',
      'command = "npx"',
      'args = [',
      '  "-y",',
      '  "@modelcontextprotocol/server-filesystem",',
      '  "/work",',
      ']',
      '',
    ].join('\n'));
    expect(parsed.entries.fs).toMatchObject({ command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/work'] });
    expect(parsed.droppedFields.has('fs')).toBe(false);
  });

  it('reports an args value it cannot read as a dropped key, instead of planning the server without it', () => {
    const parsed = parseCodexMcpRegistryEntries([
      '[mcp_servers.fs]',
      'command = "npx"',
      'args = [ "-y", 3 ]',
      '',
    ].join('\n'));
    expect(parsed.droppedFields.get('fs')).toEqual(['args']);
  });

  it('reports the keys it does not carry, per server, instead of dropping them silently', () => {
    const parsed = parseCodexMcpRegistryEntries([
      '[mcp_servers.remote]',
      'url = "https://example.com/mcp"',
      'bearer_token_env_var = "REMOTE_TOKEN"',
      'enabled = false',
      '',
      '[mcp_servers.local]',
      'command = "node"',
      'args = ["server.js"]',
      '',
    ].join('\n'));
    expect(parsed.droppedFields.get('remote')).toEqual(['bearer_token_env_var', 'enabled']);
    expect(parsed.droppedFields.has('local')).toBe(false);
  });
});

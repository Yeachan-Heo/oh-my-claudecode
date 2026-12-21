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
});

describe('parseCodexMcpRegistryEntries', () => {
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

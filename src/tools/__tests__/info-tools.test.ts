/**
 * omc_info: the registration in the opt-in group `info`, the report sections, the secret masking, the byte cap and the
 * permission mode that the PreToolUse hook records for the session.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAllTools, getEnabledTools } from '../../mcp/tool-registry.js';
import { resolveSessionStatePaths } from '../../lib/worktree-paths.js';

// The surface is read from the capability command; 40 tools keep the report within its byte cap.
const surface = vi.hoisted(() => ({ count: 40 }));
vi.mock('../../cli/commands/capabilities.js', () => ({
  collectCapabilitySurface: () => ({
    tools: Array.from({ length: surface.count }, (_, index) => ({
      name: `surface_tool_${index}`,
      description: 'A tool of the surface, described in a sentence of its own.',
      inputSchema: { type: 'object', properties: {}, required: [] },
    })),
  }),
}));

// The hook conflicts are read from the doctor module; the test sets the commands of the hooks it needs.
const hookState = vi.hoisted(() => ({ conflicts: [] as Array<{ event: string; command: string; isOmc: boolean }> }));
vi.mock('../../cli/commands/doctor-conflicts.js', () => ({
  checkHookConflicts: () => hookState.conflicts,
  checkEnvFlags: () => ({ disableOmc: false, skipHooks: [] }),
}));

const KEYS = [
  'OMC_DISABLE_TOOLS',
  'OMC_ENABLE_TOOLS',
  'OMC_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'OMC_STATE_DIR',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_BASE_URL',
  'OMC_SLACK_WEBHOOK_URL',
  'OMC_DISCORD_WEBHOOK_URL',
] as const;

let saved: Record<string, string | undefined>;
let stateRoot: string;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
  // The session-scoped state of the report lives under a temporary root, never under the repository.
  stateRoot = mkdtempSync(join(tmpdir(), 'omc-info-tools-'));
  process.env.OMC_STATE_DIR = stateRoot;
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(stateRoot, { recursive: true, force: true });
});

/** Writes the record the PreToolUse hook writes for a session (scripts/pre-tool-enforcer.mjs). */
function recordMode(sessionId: string, mode: string): void {
  const file = resolveSessionStatePaths('permission', sessionId, undefined, { fileName: 'permission-mode.json' }).sessionScoped;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ permission_mode: mode }));
}

async function report(args: Record<string, unknown> = {}): Promise<string> {
  const { omcInfoTool } = await import('../info-tools.js');
  const result = await omcInfoTool.handler(args);
  return result.content[0].text;
}

describe('omc_info registration', () => {
  it('is registered only when the info group is named in OMC_ENABLE_TOOLS', () => {
    expect(buildAllTools({}).map((tool) => tool.name)).not.toContain('omc_info');
    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'info' }).find((t) => t.name === 'omc_info');
    expect(tool?.category).toBe('info');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true });
  });

  it('is hidden by OMC_DISABLE_TOOLS=info', () => {
    const tools = buildAllTools({ OMC_ENABLE_TOOLS: 'info' });
    expect(getEnabledTools('info', tools).map((tool) => tool.name)).not.toContain('omc_info');
  });
});

describe('omc_info report', () => {
  it('names a disabled group and shows the secret variables with their values masked', async () => {
    process.env.OMC_DISABLE_TOOLS = 'lsp';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-x123';
    const text = await report();
    expect(text).toContain('lsp: disabled');
    expect(text).not.toContain('sk-ant-x123');
    expect(text).toContain('ANTHROPIC_API_KEY=<set>');
  });

  it('shows only the requested section', async () => {
    const text = await report({ section: 'tools' });
    expect(text).toContain('## Tools');
    expect(text).not.toContain('## Paths');
  });

  it('refuses a section that does not exist', async () => {
    const { omcInfoTool } = await import('../info-tools.js');
    const result = await omcInfoTool.handler({ section: 'nope' });
    expect(result.isError).toBe(true);
  });

  it('stays under 6000 bytes with 40 tools on the surface', async () => {
    const text = await report();
    expect(Buffer.byteLength(text)).toBeLessThan(6000);
    expect(text).toContain('surface_tool_39');
  });

  it('keeps the hooks and LSP sections and the byte cap with several hundred tools on the surface', async () => {
    surface.count = 400;
    try {
      const text = await report();
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(6000);
      expect(text).toContain('## Hooks');
      expect(text).toContain('## LSP');
    } finally {
      surface.count = 40;
    }
  });

  it('masks webhook addresses, and the query string of a URL', async () => {
    process.env.OMC_SLACK_WEBHOOK_URL = 'https://hooks.slack.com/services/T000/B000/slacksecret';
    process.env.OMC_DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/1/discordsecret';
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example/v1?api_key=querysecret';
    const text = await report({ section: 'env' });
    expect(text).toContain('OMC_SLACK_WEBHOOK_URL=<set>');
    expect(text).toContain('OMC_DISCORD_WEBHOOK_URL=<set>');
    expect(text).toContain('ANTHROPIC_BASE_URL=https://gateway.example/v1?<masked>');
    expect(text).not.toContain('slacksecret');
    expect(text).not.toContain('discordsecret');
    expect(text).not.toContain('querysecret');
  });

  it('shows only the program of a hook command, without leading assignments or arguments', async () => {
    hookState.conflicts = [
      { event: 'PreToolUse', command: 'API_TOKEN=abc123 /opt/hooks/notify.sh --key=arg456', isOmc: false },
      { event: 'Stop', command: 'DSN="x y" ./done.sh secret789', isOmc: true },
    ];
    try {
      const text = await report({ section: 'hooks' });
      expect(text).toContain('- PreToolUse: other hook (notify.sh)');
      expect(text).toContain('- Stop: OMC hook (done.sh)');
      expect(text).not.toMatch(/abc123|API_TOKEN|arg456|secret789/);
    } finally {
      hookState.conflicts = [];
    }
  });

  it('masks variables whose names look like credentials, and the password in a URL', async () => {
    process.env.ANTHROPIC_CUSTOM_HEADERS = 'Authorization: Bearer abc123';
    process.env.ANTHROPIC_BASE_URL = 'https://user:pw987@gateway.example';
    const text = await report({ section: 'env' });
    expect(text).toContain('ANTHROPIC_CUSTOM_HEADERS=<set>');
    expect(text).not.toContain('abc123');
    expect(text).toContain('ANTHROPIC_BASE_URL=https://<masked>');
    expect(text).not.toContain('gateway.example');
    expect(text).not.toContain('pw987');
  });

  it('shows only the scheme of a URL whose password contains @', async () => {
    process.env.ANTHROPIC_BASE_URL = 'https://user:p@ss@gateway.example';
    const text = await report({ section: 'env' });
    expect(text).toContain('ANTHROPIC_BASE_URL=https://<masked>');
    expect(text).not.toContain('gateway.example');
    expect(text).not.toContain('p@ss');
  });

  it('shows only the scheme of a URL with an @, also when its password holds # or ? or the path holds an @', async () => {
    process.env.ANTHROPIC_BASE_URL = 'https://user:pa#ss@gateway.example';
    const hash = await report({ section: 'env' });
    expect(hash).toContain('ANTHROPIC_BASE_URL=https://<masked>');
    expect(hash).not.toContain('gateway.example');
    expect(hash).not.toContain('pa#ss');
    process.env.ANTHROPIC_BASE_URL = 'https://user:pa?ss@gateway.example';
    const question = await report({ section: 'env' });
    expect(question).toContain('ANTHROPIC_BASE_URL=https://<masked>');
    expect(question).not.toContain('gateway.example');
    expect(question).not.toContain('pa?ss');
    process.env.ANTHROPIC_BASE_URL = 'https://user:pw@gateway.example/v1@x';
    const path = await report({ section: 'env' });
    expect(path).toContain('ANTHROPIC_BASE_URL=https://<masked>');
    expect(path).not.toContain('gateway.example');
  });

  it('shows only the scheme of a URL whose query holds an @, and keeps a URL without an @ as it is', async () => {
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example?user=a@b.com&token=SECRET';
    const withAt = await report({ section: 'env' });
    expect(withAt).toContain('ANTHROPIC_BASE_URL=https://<masked>');
    expect(withAt).not.toContain('gateway.example');
    expect(withAt).not.toContain('SECRET');
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example/v1';
    expect(await report({ section: 'env' })).toContain('ANTHROPIC_BASE_URL=https://gateway.example/v1');
  });

  it('reads the permission mode of the session named by CLAUDE_CODE_SESSION_ID, not OMC_SESSION_ID', async () => {
    recordMode('info-sid-server', 'plan');
    recordMode('info-sid-cli', 'default');
    process.env.CLAUDE_CODE_SESSION_ID = 'info-sid-server';
    process.env.OMC_SESSION_ID = 'info-sid-cli';
    const text = await report({ section: 'permission' });
    expect(text).toContain('permission_mode: plan (session info-sid-server');
    expect(text).not.toContain('default');
  });

  it('reports the permission mode as unknown when CLAUDE_CODE_SESSION_ID is not set', async () => {
    recordMode('info-sid-cli', 'plan');
    process.env.OMC_SESSION_ID = 'info-sid-cli';
    const text = await report({ section: 'permission' });
    expect(text).toContain('permission_mode: unknown (no session id)');
    expect(text).not.toContain('plan');
  });

  it('reports the permission mode as unknown when no mode was recorded for the session', async () => {
    process.env.CLAUDE_CODE_SESSION_ID = 'info-sid-missing';
    expect(await report({ section: 'permission' })).toContain('permission_mode: unknown (session info-sid-missing');
  });
});

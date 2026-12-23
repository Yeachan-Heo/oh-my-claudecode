/**
 * Windows only. `omc mcp add` checks by SID whether other local accounts can read a file that receives a sensitive value
 * (src/lib/windows-acl.ts). The grants are made with SID-based icacls rights, so they do not depend on the system language.
 * Runs in the ci.yml `test-windows` job.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMcpAdd } from '../mcp-registry.js';

const EVERYONE_SID = 'S-1-1-0';

function icacls(...args: string[]): void {
  execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), args, { windowsHide: true, stdio: 'pipe' });
}

function currentUserSid(): string {
  const csv = execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const sid = csv.trim().split(',')[1]?.replace(/"/g, '');
  if (!sid?.startsWith('S-1-')) throw new Error(`cannot read the current user SID from: ${csv}`);
  return sid;
}

describe.skipIf(process.platform !== 'win32')('omc mcp add: other accounts that can read a file with a sensitive value', () => {
  let root: string;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const registryPath = (): string => join(root, 'omc', 'mcp-registry.json');
  const codexPath = (): string => join(root, '.codex', 'config.toml');

  function printed(): string {
    return [...logSpy.mock.calls, ...errorSpy.mock.calls].map((call) => call.join(' ')).join('\n');
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-mcp-acl-'));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('OMC_SECURITY', undefined);
    vi.stubEnv('OMC_MCP_REGISTRY_PATH', registryPath());
    vi.stubEnv('CLAUDE_MCP_CONFIG_PATH', join(root, '.claude.json'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, '.claude'));
    vi.stubEnv('CODEX_HOME', join(root, '.codex'));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      qualifiedName: '@acme/mailer',
      connections: [{ type: 'stdio', configSchema: { required: ['apiKey'], properties: { apiKey: { type: 'string' } } } }],
    }), { status: 200 })));
    mkdirSync(join(root, '.codex'));
    writeFileSync(codexPath(), 'model = "gpt-5"\n');
    mkdirSync(join(root, 'omc'));
    writeFileSync(registryPath(), '{}');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('warns with the path when Everyone can read the Codex config, and writes the value anyway', async () => {
    icacls(codexPath(), '/grant', `*${EVERYONE_SID}:(R,W)`);

    const code = await runMcpAdd('@acme/mailer', { input: ['apiKey=sk-live'], yes: true });

    expect(code).toBe(0);
    expect(printed()).toContain(`sensitive input apiKey will be written to ${codexPath()}, which other local users can read; its ACL is kept`);
  });

  it('warns about the OMC registry, which holds the same value, when Everyone can read it', async () => {
    icacls(registryPath(), '/grant', `*${EVERYONE_SID}:(R,W)`);

    await runMcpAdd('@acme/mailer', { input: ['apiKey=sk-live'], yes: true });

    expect(printed()).toContain(`sensitive input apiKey will be written to ${registryPath()}, which other local users can read`);
  });

  it('says the rights cannot be read, and does not stay silent, when the ACL reader is unavailable', async () => {
    vi.stubEnv('SystemRoot', join(root, 'no-windows'));

    await runMcpAdd('@acme/mailer', { input: ['apiKey=sk-live'], yes: true });

    expect(printed()).toContain(`sensitive input apiKey will be written to ${codexPath()}, and its permissions cannot be read`);
  });

  it('does not warn about the Codex config when only the current user can access it', async () => {
    icacls(codexPath(), '/inheritance:r', '/grant:r', `*${currentUserSid()}:F`);

    await runMcpAdd('@acme/mailer', { input: ['apiKey=sk-live'], yes: true });

    expect(printed()).not.toContain(`will be written to ${codexPath()}`);
  });

  it('warns with the path of a missing Codex config when Everyone can read the folder it is created in', async () => {
    const folder = join(root, '.codex');
    rmSync(codexPath());
    icacls(folder, '/grant', `*${EVERYONE_SID}:(OI)(R)`);

    const code = await runMcpAdd('@acme/mailer', { input: ['apiKey=sk-live'], yes: true });

    expect(code).toBe(0);
    expect(printed()).toContain(`sensitive input apiKey will be written to ${codexPath()}, which other local users can read; it does not exist yet and takes the ACL of ${folder}; remove the other accounts from that folder's ACL to restrict it.`);
  });

  it('stays silent for a missing Codex config whose folder only the current user can access', async () => {
    rmSync(codexPath());
    icacls(join(root, '.codex'), '/inheritance:r', '/grant:r', `*${currentUserSid()}:(OI)(CI)F`);

    await runMcpAdd('@acme/mailer', { input: ['apiKey=sk-live'], yes: true });

    expect(printed()).not.toContain(`will be written to ${codexPath()}`);
  });
});

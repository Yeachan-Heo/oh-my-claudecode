import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

const mocks = vi.hoisted(() => ({
  resolveDevContainerContext: vi.fn(),
  commandExistsAsync: vi.fn(async () => true),
  spawn: vi.fn(),
}));

vi.mock('../devcontainer.js', () => ({
  resolveDevContainerContext: mocks.resolveDevContainerContext,
  hostUriToContainerUri: (uri: string) => uri,
  containerUriToHostUri: (uri: string) => uri,
}));

vi.mock('../servers.js', () => ({
  getServerForFile: vi.fn(() => ({
    name: 'test-server',
    command: 'test-ls',
    args: ['--stdio'],
    extensions: ['.ts'],
    installHint: 'npm i test-ls',
  })),
  commandExistsAsync: mocks.commandExistsAsync,
  commandExists: vi.fn(() => true),
}));

vi.mock('child_process', () => ({
  spawn: mocks.spawn,
}));

import { lspClientManager } from '../client.js';

describe('LspClientManager container discovery cancellation', () => {
  let workspaceRoot: string;
  let filePath: string;

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'omc-lsp-discovery-'));
    mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
    writeFileSync(join(workspaceRoot, 'package.json'), '{}');
    filePath = join(workspaceRoot, 'src', 'index.ts');
    writeFileSync(filePath, '');
    mocks.resolveDevContainerContext.mockReset();
    mocks.commandExistsAsync.mockClear();
    mocks.spawn.mockReset();
  });

  afterEach(async () => {
    await lspClientManager.disconnectAll();
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  function gateDiscovery(): () => void {
    let release!: (value: null) => void;
    mocks.resolveDevContainerContext.mockImplementationOnce(
      () => new Promise<null>((resolve) => {
        release = resolve;
      }),
    );
    return () => release(null);
  }

  it('getClientForFile does not spawn or publish after disconnectAll during discovery', async () => {
    const release = gateDiscovery();
    const pending = lspClientManager.getClientForFile(filePath);
    await Promise.resolve();
    expect(mocks.resolveDevContainerContext).toHaveBeenCalledTimes(1);
    const teardown = lspClientManager.disconnectAll();
    release();

    await expect(pending).rejects.toThrow('LSP client manager shut down during connection');
    await teardown;
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(lspClientManager.clientCount).toBe(0);
  });

  it('runWithClientLease does not spawn or lease after disconnectAll during discovery', async () => {
    const release = gateDiscovery();
    const pending = lspClientManager.runWithClientLease(filePath, async () => 'ok');
    await Promise.resolve();
    expect(mocks.resolveDevContainerContext).toHaveBeenCalledTimes(1);
    const teardown = lspClientManager.disconnectAll();
    release();

    await expect(pending).rejects.toThrow('LSP client manager shut down during connection');
    await teardown;
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(lspClientManager.clientCount).toBe(0);
  });
});

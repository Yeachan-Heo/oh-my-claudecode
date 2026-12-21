import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveDevContainerContext } from '../devcontainer.js';
import { LspClient, LspClientManager } from '../client.js';

vi.mock('../devcontainer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../devcontainer.js')>();
  return { ...actual, resolveDevContainerContext: vi.fn() };
});

const resolveMock = vi.mocked(resolveDevContainerContext);

function deferredNull(): { promise: Promise<null>; resolve: (value: null) => void } {
  let resolve!: (value: null) => void;
  const promise = new Promise<null>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
  resolveMock.mockReset();
});

describe('LspClientManager discovery teardown', () => {
  it('rejects getClientForFile when shutdown completes during Docker discovery', async () => {
    const manager = new LspClientManager();
    const gate = deferredNull();
    resolveMock.mockImplementation(() => gate.promise);
    const connect = vi.spyOn(LspClient.prototype, 'connect').mockResolvedValue();

    const pending = manager.getClientForFile('/tmp/a.ts');
    const rejection = expect(pending).rejects.toThrow('shut down during container discovery');
    await vi.waitFor(() => expect(resolveMock).toHaveBeenCalled());

    await manager.disconnectAll();
    gate.resolve(null);
    await rejection;

    expect(connect).not.toHaveBeenCalled();
    expect(manager.clientCount).toBe(0);
  });

  it('rejects runWithClientLease when shutdown completes during Docker discovery', async () => {
    const manager = new LspClientManager();
    const gate = deferredNull();
    resolveMock.mockImplementation(() => gate.promise);
    const connect = vi.spyOn(LspClient.prototype, 'connect').mockResolvedValue();

    const lease = manager.runWithClientLease('/tmp/a.ts', async () => undefined);
    const rejection = expect(lease).rejects.toThrow('shut down during container discovery');
    await vi.waitFor(() => expect(resolveMock).toHaveBeenCalled());

    await manager.disconnectAll();
    gate.resolve(null);
    await rejection;

    expect(connect).not.toHaveBeenCalled();
    expect(manager.clientCount).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The loader asks the global root for the package before its require. The fake require below resolves @ast-grep/napi only after that
// call, and only when the probe says the package is there, so each test fixes both facts.
const probe = vi.hoisted(() => ({
  calls: [] as string[],
  added: false,
  packageThere: true,
  loadError: null as Error | null,
}));

vi.mock('../../../../scripts/lib/global-node-modules.mjs', () => ({
  addGlobalNodeModulesToPath: vi.fn(() => {
    probe.calls.push('add');
    probe.added = true;
    return null;
  }),
  globalSearchNote: () => 'looked in Node install roots /opt/node/lib/node_modules; npm root -g: no global root',
}));

vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  const createRequire = (file: string | URL) => {
    const real = actual.createRequire(file);
    const fake = (id: string) => {
      probe.calls.push(`require ${id}`);
      if (probe.loadError) throw probe.loadError;
      if (id === '@ast-grep/napi' && probe.added && probe.packageThere) return {};
      throw Object.assign(new Error(`Cannot find module '${id}'`), { code: 'MODULE_NOT_FOUND' });
    };
    fake.resolve = real.resolve;
    return fake;
  };
  return { ...actual, createRequire };
});

beforeEach(() => {
  vi.resetModules();
  probe.calls.length = 0;
  probe.added = false;
  probe.packageThere = true;
  probe.loadError = null;
});

afterEach(() => {
  probe.loadError = null;
});

describe('astGrepStatus', () => {
  it('puts the global root on the module path before it requires @ast-grep/napi', async () => {
    const { astGrepStatus } = await import('../index.js');

    expect(astGrepStatus()).toEqual({ available: true });
    expect(probe.calls).toEqual(['add', 'require @ast-grep/napi']);
  });

  it('reports a missing package as not installed, with the places it looked in', async () => {
    probe.packageThere = false;
    const { astGrepStatus } = await import('../index.js');

    expect(astGrepStatus()).toEqual({
      available: false,
      reason: "Cannot find module '@ast-grep/napi'",
      notInstalled: true,
      searched: 'looked in Node install roots /opt/node/lib/node_modules; npm root -g: no global root',
    });
  });

  it('reports a platform binary that fails to load with its own reason, not as not installed', async () => {
    probe.loadError = Object.assign(new Error("Cannot find module '@ast-grep/napi-linux-x64-gnu'"), { code: 'MODULE_NOT_FOUND' });
    const { astGrepStatus } = await import('../index.js');

    expect(astGrepStatus()).toEqual({
      available: false,
      reason: "Cannot find module '@ast-grep/napi-linux-x64-gnu'",
      notInstalled: false,
      searched: '',
    });
  });

  it('reports a load error that is not a module error as a load error', async () => {
    probe.loadError = new Error('napi: undefined symbol');
    const { astGrepStatus } = await import('../index.js');

    expect(astGrepStatus()).toEqual({ available: false, reason: 'napi: undefined symbol', notInstalled: false, searched: '' });
  });
});

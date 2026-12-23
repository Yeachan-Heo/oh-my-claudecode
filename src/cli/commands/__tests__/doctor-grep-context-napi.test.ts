import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

// The report names the missing package once, with the install command and the places it looked, when @ast-grep/napi is not installed.
// A package that is there but does not load reports its own load error instead.
let tmp: string;
let savedTmp: string | undefined;
let log: MockInstance<typeof console.log>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'omc-doctor-napi-'));
  savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  log.mockRestore();
  vi.doUnmock('../../../features/enclosing-symbol/index.js');
  vi.resetModules();
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  rmSync(tmp, { recursive: true, force: true });
});

/** Runs the doctor with a fixed astGrepStatus answer and returns the ast-grep lines it printed. */
async function astLinesWith(status: unknown): Promise<string[]> {
  vi.resetModules();
  vi.doMock('../../../features/enclosing-symbol/index.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../features/enclosing-symbol/index.js')>()),
    astGrepStatus: () => status,
  }));
  const { doctorGrepContextCommand } = await import('../doctor-grep-context.js');

  expect(await doctorGrepContextCommand({ json: false })).toBe(0);

  const lines = log.mock.calls.map((call) => String(call[0])).join('\n').split('\n');
  return lines.filter((line) => line.startsWith('ast-grep:'));
}

describe('omc doctor grep-context with @ast-grep/napi', () => {
  it('prints one line with the install command and the places it looked, and no raw load error', async () => {
    expect(
      await astLinesWith({
        available: false,
        reason: "Cannot find module '@ast-grep/napi'",
        notInstalled: true,
        searched: 'looked in Node install roots /opt/node/lib/node_modules; npm root -g: did not answer within 5000 ms',
      }),
    ).toEqual([
      'ast-grep: @ast-grep/napi is not installed (looked in Node install roots /opt/node/lib/node_modules; npm root -g: did not answer within 5000 ms). Install it with: npm install -g @ast-grep/napi@0.31',
    ]);
  }, 20_000);

  it('prints the real load reason when the platform binary is missing', async () => {
    expect(
      await astLinesWith({
        available: false,
        reason: "Cannot find module '@ast-grep/napi-linux-x64-gnu'",
        notInstalled: false,
        searched: '',
      }),
    ).toEqual(["ast-grep: @ast-grep/napi does not load (Cannot find module '@ast-grep/napi-linux-x64-gnu')"]);
  }, 20_000);
});

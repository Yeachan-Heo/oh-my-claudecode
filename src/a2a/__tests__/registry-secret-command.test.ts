import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile,
}));

import { resolveSecret } from '../registry.js';

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  execFile.mockReset();
  execFile.mockImplementation((_file, _args, _options, callback) => callback(null, 'secret\n', ''));
});

afterEach(() => {
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
});

describe('a2a registry !command on Windows', () => {
  it('hands cmd the command in one pair of outer quotes, verbatim, so its inner quotes reach cmd unchanged', async () => {
    const value = await resolveSecret('!op read "op://Moj sejf/pozycja/haslo"', 'user', {});
    expect(value).toBe('secret');
    expect(execFile).toHaveBeenCalledTimes(1);
    const [file, args, options] = execFile.mock.calls[0];
    expect(file).toBe('cmd');
    expect(args).toEqual(['/d', '/s', '/c', '"op read "op://Moj sejf/pozycja/haslo""']);
    expect(options).toMatchObject({ windowsVerbatimArguments: true });
  });
});

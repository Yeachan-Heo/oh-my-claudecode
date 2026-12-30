import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { factoryCommand } from '../factory.js';

describe('omc factory listen --port', () => {
  it.each(['abc', '7788x', '70000', '-1', '1.5'])('rejects invalid port %j before starting the listener', async (raw) => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`);
    }) as never);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(
        factoryCommand().parseAsync(['listen', '--repo', 'o/r', '--port', raw], { from: 'user' }),
      ).rejects.toThrow('exit:1');
      const message = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(message).toContain('--port');
    } finally {
      exitSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });
});

describe('omc factory listen refusals', () => {
  const savedSecret = process.env.OMC_FACTORY_HMAC_SECRET;
  const savedExitCode = process.exitCode;

  afterEach(() => {
    if (savedSecret === undefined) delete process.env.OMC_FACTORY_HMAC_SECRET;
    else process.env.OMC_FACTORY_HMAC_SECRET = savedSecret;
    process.exitCode = savedExitCode;
    vi.restoreAllMocks();
  });

  it('refuses a secret that is only whitespace before starting the listener', async () => {
    process.env.OMC_FACTORY_HMAC_SECRET = '   ';
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await factoryCommand().parseAsync(['listen', '--repo', 'o/r'], { from: 'user' });
    expect(error).toHaveBeenCalledWith(expect.stringContaining('no HMAC secret'));
    expect(process.exitCode).toBe(1);
  });

  it('reports a port that is already in use instead of a stack trace', async () => {
    process.env.OMC_FACTORY_HMAC_SECRET = 'x';
    const blocker: Server = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const port = (blocker.address() as AddressInfo).port;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await factoryCommand().parseAsync(['listen', '--repo', 'o/r', '--port', String(port)], { from: 'user' });
      await vi.waitFor(() => {
        expect(error).toHaveBeenCalledWith(expect.stringContaining('already in use'));
        expect(process.exitCode).toBe(1);
      });
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

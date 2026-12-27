import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { formatGroupedFiles } from '../../../grouped-file-output.js';
import { LspDaemonUnavailableError } from '../client.js';
import { ensureLspDaemonConnection, readLspDaemonStatus } from '../ensure.js';
import type { LspToolResult } from '../protocol.js';
import type { LspDaemonTool } from '../server.js';
import { CALLER, connect, hoverTool, pathsIn, registerDaemonTestHooks, serve, until } from './daemon-harness.js';

registerDaemonTestHooks();

describe('LSP daemon connection', () => {
  it('status reports the running daemon pid and that it is reachable', async () => {
    const paths = pathsIn('status');
    await serve(paths, [hoverTool()]);

    const status = await readLspDaemonStatus(paths);

    expect(status.reachable).toBe(true);
    expect(status.pid).toBe(process.pid);
    expect(status.pidAlive).toBe(true);
  });

  it('unrefs an idle daemon socket and refs it while a call is pending', async () => {
    const paths = pathsIn('socket-ref');
    let release!: (result: LspToolResult) => void;
    const slow: LspDaemonTool = {
      name: 'lsp_slow',
      handler: () => new Promise<LspToolResult>((resolve) => {
        release = resolve;
      }),
    };
    await serve(paths, [slow]);
    const refSpy = vi.spyOn(net.Socket.prototype, 'ref');
    const unrefSpy = vi.spyOn(net.Socket.prototype, 'unref');
    try {
      const connection = await connect(paths);
      expect(unrefSpy).toHaveBeenCalled();

      refSpy.mockClear();
      unrefSpy.mockClear();
      const pending = connection.call('lsp_slow', {}, { context: CALLER });
      await until(() => release !== undefined);
      expect(refSpy).toHaveBeenCalled();

      unrefSpy.mockClear();
      release({ content: [{ type: 'text', text: 'done' }] });
      await pending;
      expect(unrefSpy).toHaveBeenCalled();
    } finally {
      refSpy.mockRestore();
      unrefSpy.mockRestore();
    }
  });

  it('each call is answered with the output settings it carries, so two sessions on one daemon get their own output', async () => {
    const paths = pathsIn('output-context');
    const repo = path.resolve('repo-a');
    const other = path.resolve('repo-b');
    await serve(paths, [
      {
        name: 'lsp_shape',
        handler: async (_args, output) => ({
          content: [
            {
              type: 'text',
              text: output.groupedOutput
                ? formatGroupedFiles([{ file: path.join(output.cwd, 'src', 'a.ts'), body: 'A' }], { root: output.cwd })
                : `${path.join(output.cwd, 'src', 'a.ts')}:A`,
            },
          ],
        }),
      },
    ]);
    const connection = await connect(paths);

    const grouped = await connection.call('lsp_shape', {}, { context: { cwd: repo, groupedOutput: true } });
    const flat = await connection.call('lsp_shape', {}, { context: { cwd: other, groupedOutput: false } });

    expect(grouped.content[0].text).toBe(
      formatGroupedFiles([{ file: path.join(repo, 'src', 'a.ts'), body: 'A' }], { root: repo }),
    );
    expect(flat.content[0].text).toBe(`${path.join(other, 'src', 'a.ts')}:A`);
  });

  it('a directory this user cannot use is reported as unavailable, so the caller falls back', async () => {
    const paths = pathsIn('blocked');
    const notADirectory = path.join(paths.dir, 'file');
    fs.writeFileSync(notADirectory, '');
    const blocked = { dir: notADirectory, socketPath: path.join(notADirectory, 'd.sock'), pidPath: path.join(notADirectory, 'd.pid') };
    await expect(
      ensureLspDaemonConnection({ paths: blocked, entryPath: fileURLToPath(import.meta.url), spawnDaemon: () => undefined }),
    ).rejects.toBeInstanceOf(LspDaemonUnavailableError);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { basename, dirname, join, sep } from 'path';
import { pathToFileURL } from 'url';
import { tmpdir } from 'os';
import { execFile } from 'child_process';

vi.mock('child_process', () => ({
  execFile: vi.fn()
}));

const mockExecFile = vi.mocked(execFile);

function mockDocker(handler: (args: string[]) => string | Error): void {
  mockExecFile.mockImplementation((command, args, _options, callback) => {
    expect(command).toBe('docker');
    const result = handler(args as string[]);
    const done = callback as (error: Error | null, stdout: string, stderr: string) => void;
    if (result instanceof Error) {
      done(result, '', '');
    } else {
      done(null, result, '');
    }
    return { kill: vi.fn() } as never;
  });
}
const DEFAULT_WORKSPACE_FOLDER = '/workspaces/app';

function dockerInspectResult(payload: unknown): string {
  return JSON.stringify([payload]);
}

function writeDevContainerConfig(workspaceRoot: string, relativePath: string, config: object = { workspaceFolder: DEFAULT_WORKSPACE_FOLDER }): string {
  const fullPath = join(workspaceRoot, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, JSON.stringify(config));
  return fullPath;
}

describe('devcontainer LSP helpers', () => {
  let workspaceRoot: string;

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), 'omc-devcontainer-'));
    delete process.env.OMC_LSP_CONTAINER_ID;
    mockExecFile.mockReset();
    vi.resetModules();
  });

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
    delete process.env.OMC_LSP_CONTAINER_ID;
  });

  it('prefers explicit container override and translates host/container paths and URIs', async () => {
    const configFilePath = writeDevContainerConfig(workspaceRoot, '.devcontainer/devcontainer.json');
    process.env.OMC_LSP_CONTAINER_ID = 'forced-container';

    mockDocker((args) => {
      if (args?.[0] === 'inspect') {
        return dockerInspectResult({
            Id: 'forced-container',
            State: { Running: true },
            Config: { Labels: {} },
            Mounts: [{ Source: workspaceRoot, Destination: DEFAULT_WORKSPACE_FOLDER }]
          });
      }

      throw new Error(`Unexpected docker args: ${args}`);
    });

    const mod = await import('../devcontainer.js');
    const context = await mod.resolveDevContainerContext(workspaceRoot);

    expect(context).toEqual({
      containerId: 'forced-container',
      hostWorkspaceRoot: workspaceRoot,
      containerWorkspaceRoot: DEFAULT_WORKSPACE_FOLDER,
      configFilePath
    });

    const hostFile = join(workspaceRoot, 'src', 'index.ts');
    expect(mod.hostPathToContainerPath(hostFile, context)).toBe('/workspaces/app/src/index.ts');
    expect(mod.containerPathToHostPath('/workspaces/app/src/index.ts', context)).toBe(hostFile);
    expect(mod.hostUriToContainerUri(pathToFileURL(hostFile).href, context)).toBe('file:///workspaces/app/src/index.ts');
    expect(mod.containerUriToHostUri('file:///workspaces/app/src/index.ts', context)).toBe(pathToFileURL(hostFile).href);
    expect(mod.containerUriToHostUri('file:///workspaces/app/src/my%20file.ts', context)).toBe(pathToFileURL(join(workspaceRoot, 'src', 'my file.ts')).href);

    for (const unmapped of [
      'file:///usr/lib/node_modules/typescript/lib/lib.es5.d.ts',
      'file:///workspaces/app/a%2Fb.ts',
      'file:///workspaces/app/%E0.ts'
    ]) {
      expect(mod.containerUriToHostUri(unmapped, context)).toBe(unmapped);
    }
  });

  it('matches running devcontainer by labels and nested mount', async () => {
    const configFilePath = writeDevContainerConfig(workspaceRoot, '.devcontainer/devcontainer.json');
    const mountedParent = join(workspaceRoot, '..');

    mockDocker((args) => {
      if (args?.[0] === 'ps') {
        return 'abc123\n';
      }

      if (args?.[0] === 'inspect') {
        return dockerInspectResult({
            Id: 'abc123',
            State: { Running: true },
            Config: {
              Labels: {
                'devcontainer.local_folder': workspaceRoot,
                'devcontainer.config_file': configFilePath
              }
            },
            Mounts: [{ Source: mountedParent, Destination: '/workspaces' }]
          });
      }

      throw new Error(`Unexpected docker args: ${args}`);
    });

    const mod = await import('../devcontainer.js');
    const context = await mod.resolveDevContainerContext(workspaceRoot);

    expect(context?.containerId).toBe('abc123');
    expect(context?.containerWorkspaceRoot).toBe(`/workspaces/${basename(workspaceRoot)}`);
    expect(context?.configFilePath).toBe(configFilePath);
  });

  it('matches labels whose drive letter case differs from the workspace root', async () => {
    const configFilePath = writeDevContainerConfig(workspaceRoot, '.devcontainer/devcontainer.json');
    const lowerDrive = (path: string) => path.replace(/^[A-Z]:/, drive => drive.toLowerCase());

    mockDocker((args) => {
      if (args?.[0] === 'ps') {
        return 'abc123\n';
      }

      if (args?.[0] === 'inspect') {
        return dockerInspectResult({
            Id: 'abc123',
            State: { Running: true },
            Config: {
              Labels: {
                'devcontainer.local_folder': lowerDrive(workspaceRoot),
                'devcontainer.config_file': lowerDrive(configFilePath)
              }
            },
            Mounts: []
          });
      }

      throw new Error(`Unexpected docker args: ${args}`);
    });

    const mod = await import('../devcontainer.js');
    const context = await mod.resolveDevContainerContext(workspaceRoot);

    expect(context?.containerId).toBe('abc123');
    expect(context?.containerWorkspaceRoot).toBe(DEFAULT_WORKSPACE_FOLDER);
  });

  it('finds ancestor devcontainer config for nested workspace roots', async () => {
    const configFilePath = writeDevContainerConfig(workspaceRoot, '.devcontainer/devcontainer.json');
    const nestedWorkspaceRoot = join(workspaceRoot, 'packages', 'app');
    mkdirSync(nestedWorkspaceRoot, { recursive: true });

    mockDocker((args) => {
      if (args?.[0] === 'ps') {
        return 'nested123\n';
      }

      if (args?.[0] === 'inspect') {
        return dockerInspectResult({
            Id: 'nested123',
            State: { Running: true },
            Config: {
              Labels: {
                'devcontainer.local_folder': workspaceRoot,
                'devcontainer.config_file': configFilePath
              }
            },
            Mounts: [{ Source: workspaceRoot, Destination: DEFAULT_WORKSPACE_FOLDER }]
          });
      }

      throw new Error(`Unexpected docker args: ${args}`);
    });

    const mod = await import('../devcontainer.js');
    const context = await mod.resolveDevContainerContext(nestedWorkspaceRoot);

    expect(context).toEqual({
      containerId: 'nested123',
      hostWorkspaceRoot: nestedWorkspaceRoot,
      containerWorkspaceRoot: '/workspaces/app/packages/app',
      configFilePath
    });
  });

  it('supports .devcontainer.json at the workspace root', async () => {
    const configFilePath = writeDevContainerConfig(workspaceRoot, '.devcontainer.json');

    mockDocker((args) => {
      if (args?.[0] === 'ps') {
        return 'dotfile123\n';
      }

      if (args?.[0] === 'inspect') {
        return dockerInspectResult({
            Id: 'dotfile123',
            State: { Running: true },
            Config: {
              Labels: {
                'devcontainer.local_folder': workspaceRoot,
                'devcontainer.config_file': configFilePath
              }
            },
            Mounts: [{ Source: workspaceRoot, Destination: DEFAULT_WORKSPACE_FOLDER }]
          });
      }

      throw new Error(`Unexpected docker args: ${args}`);
    });

    const mod = await import('../devcontainer.js');
    const context = await mod.resolveDevContainerContext(workspaceRoot);

    expect(context).toEqual({
      containerId: 'dotfile123',
      hostWorkspaceRoot: workspaceRoot,
      containerWorkspaceRoot: DEFAULT_WORKSPACE_FOLDER,
      configFilePath
    });
  });

  it('supports nested .devcontainer/<name>/devcontainer.json layouts', async () => {
    const configFilePath = writeDevContainerConfig(workspaceRoot, '.devcontainer/custom/devcontainer.json');

    mockDocker((args) => {
      if (args?.[0] === 'ps') {
        return 'nested-layout\n';
      }

      if (args?.[0] === 'inspect') {
        return dockerInspectResult({
            Id: 'nested-layout',
            State: { Running: true },
            Config: {
              Labels: {
                'devcontainer.local_folder': workspaceRoot,
                'devcontainer.config_file': configFilePath
              }
            },
            Mounts: [{ Source: workspaceRoot, Destination: DEFAULT_WORKSPACE_FOLDER }]
          });
      }

      throw new Error(`Unexpected docker args: ${args}`);
    });

    const mod = await import('../devcontainer.js');
    const context = await mod.resolveDevContainerContext(workspaceRoot);

    expect(context).toEqual({
      containerId: 'nested-layout',
      hostWorkspaceRoot: workspaceRoot,
      containerWorkspaceRoot: DEFAULT_WORKSPACE_FOLDER,
      configFilePath
    });
  });

  it('finds ancestor .devcontainer.json for nested workspace roots', async () => {
    const configFilePath = writeDevContainerConfig(workspaceRoot, '.devcontainer.json');
    const nestedWorkspaceRoot = join(workspaceRoot, 'packages', 'app');
    mkdirSync(nestedWorkspaceRoot, { recursive: true });

    mockDocker((args) => {
      if (args?.[0] === 'ps') {
        return 'nested-dotfile\n';
      }

      if (args?.[0] === 'inspect') {
        return dockerInspectResult({
            Id: 'nested-dotfile',
            State: { Running: true },
            Config: {
              Labels: {
                'devcontainer.local_folder': workspaceRoot,
                'devcontainer.config_file': configFilePath
              }
            },
            Mounts: [{ Source: workspaceRoot, Destination: DEFAULT_WORKSPACE_FOLDER }]
          });
      }

      throw new Error(`Unexpected docker args: ${args}`);
    });

    const mod = await import('../devcontainer.js');
    const context = await mod.resolveDevContainerContext(nestedWorkspaceRoot);

    expect(context).toEqual({
      containerId: 'nested-dotfile',
      hostWorkspaceRoot: nestedWorkspaceRoot,
      containerWorkspaceRoot: '/workspaces/app/packages/app',
      configFilePath
    });
  });

  it('honors config discovery precedence for conflicting layouts in the same ancestor', async () => {
    const primaryConfigPath = writeDevContainerConfig(workspaceRoot, '.devcontainer/devcontainer.json', { workspaceFolder: '/workspaces/primary' });
    const dotfileConfigPath = writeDevContainerConfig(workspaceRoot, '.devcontainer.json', { workspaceFolder: '/workspaces/dotfile' });
    const alphaNestedConfigPath = writeDevContainerConfig(workspaceRoot, '.devcontainer/alpha/devcontainer.json', { workspaceFolder: '/workspaces/alpha' });
    writeDevContainerConfig(workspaceRoot, '.devcontainer/beta/devcontainer.json', { workspaceFolder: '/workspaces/beta' });

    let expectedConfigPath = primaryConfigPath;
    let expectedWorkspaceFolder = '/workspaces/primary';

    mockDocker((args) => {
      if (args?.[0] === 'ps') {
        return 'precedence123\n';
      }

      if (args?.[0] === 'inspect') {
        return dockerInspectResult({
            Id: 'precedence123',
            State: { Running: true },
            Config: {
              Labels: {
                'devcontainer.local_folder': workspaceRoot,
                'devcontainer.config_file': expectedConfigPath
              }
            },
            Mounts: [{ Source: workspaceRoot, Destination: expectedWorkspaceFolder }]
          });
      }

      throw new Error(`Unexpected docker args: ${args}`);
    });

    const mod = await import('../devcontainer.js');

    let context = await mod.resolveDevContainerContext(workspaceRoot);
    expect(context?.configFilePath).toBe(primaryConfigPath);
    expect(context?.containerWorkspaceRoot).toBe('/workspaces/primary');

    rmSync(primaryConfigPath, { force: true });
    expectedConfigPath = dotfileConfigPath;
    expectedWorkspaceFolder = '/workspaces/dotfile';
    vi.resetModules();
    const dotfileMod = await import('../devcontainer.js');
    context = await dotfileMod.resolveDevContainerContext(workspaceRoot);
    expect(context?.configFilePath).toBe(dotfileConfigPath);
    expect(context?.containerWorkspaceRoot).toBe('/workspaces/dotfile');

    rmSync(dotfileConfigPath, { force: true });
    expectedConfigPath = alphaNestedConfigPath;
    expectedWorkspaceFolder = '/workspaces/alpha';
    vi.resetModules();
    const nestedMod = await import('../devcontainer.js');
    context = await nestedMod.resolveDevContainerContext(workspaceRoot);
    expect(context?.configFilePath).toBe(alphaNestedConfigPath);
    expect(context?.containerWorkspaceRoot).toBe('/workspaces/alpha');
  });

  it('returns null when no matching running devcontainer exists', async () => {
    mockDocker((args) => {
      if (args?.[0] === 'ps') {
        return 'abc123\n';
      }

      if (args?.[0] === 'inspect') {
        return dockerInspectResult({
            Id: 'abc123',
            State: { Running: true },
            Config: { Labels: {} },
            Mounts: [{ Source: '/tmp/other', Destination: '/workspaces/other' }]
          });
      }

      throw new Error(`Unexpected docker args: ${args}`);
    });

    const mod = await import('../devcontainer.js');
    expect(await mod.resolveDevContainerContext(workspaceRoot)).toBeNull();
  });

  it('bounds concurrent container inspections during discovery', async () => {
    const configFilePath = writeDevContainerConfig(workspaceRoot, '.devcontainer/devcontainer.json');
    const containerIds = Array.from({ length: 100 }, (_, index) => `container-${index}`);
    let activeInspections = 0;
    let maxActiveInspections = 0;

    mockExecFile.mockImplementation((command, args, _options, callback) => {
      expect(command).toBe('docker');
      const done = callback as (error: Error | null, stdout: string, stderr: string) => void;
      const dockerArgs = args as string[];
      if (dockerArgs[0] === 'ps') {
        done(null, containerIds.join('\n'), '');
        return { kill: vi.fn() } as never;
      }
      if (dockerArgs[0] === 'inspect') {
        const containerId = dockerArgs[1];
        activeInspections++;
        maxActiveInspections = Math.max(maxActiveInspections, activeInspections);
        queueMicrotask(() => {
          activeInspections--;
          done(null, dockerInspectResult({
            Id: containerId,
            State: { Running: true },
            Config: containerId === 'container-99'
              ? { Labels: { 'devcontainer.local_folder': workspaceRoot, 'devcontainer.config_file': configFilePath } }
              : { Labels: {} },
            Mounts: containerId === 'container-99'
              ? [{ Source: workspaceRoot, Destination: DEFAULT_WORKSPACE_FOLDER }]
              : []
          }), '');
        });
        return { kill: vi.fn() } as never;
      }
      throw new Error(`Unexpected docker args: ${dockerArgs}`);
    });

    const mod = await import('../devcontainer.js');
    const context = await mod.resolveDevContainerContext(workspaceRoot);

    expect(context?.containerId).toBe('container-99');
    expect(maxActiveInspections).toBeGreaterThan(1);
    expect(maxActiveInspections).toBeLessThanOrEqual(mod.DEVCONTAINER_DOCKER_INSPECT_CONCURRENCY);
  });

  it('keeps docker discovery off the event loop and bounds hung docker commands', async () => {
    vi.useFakeTimers();
    try {
      const kill = vi.fn();
      mockExecFile.mockImplementation(() => ({ kill }) as never);
      const mod = await import('../devcontainer.js');
      const resolving = mod.resolveDevContainerContext(workspaceRoot);

      let timerFired = false;
      setTimeout(() => {
        timerFired = true;
      }, 0);
      await vi.advanceTimersByTimeAsync(0);

      expect(timerFired).toBe(true);
      expect(mockExecFile).toHaveBeenCalledWith(
        'docker',
        ['ps', '-q'],
        expect.objectContaining({ windowsHide: true }),
        expect.any(Function)
      );

      await vi.advanceTimersByTimeAsync(mod.DEVCONTAINER_DOCKER_TIMEOUT_MS);
      await expect(resolving).resolves.toBeNull();
      expect(kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs docker discovery asynchronously so the event loop stays responsive', async () => {
    process.env.OMC_LSP_CONTAINER_ID = 'slow-container';
    mockExecFile.mockImplementation(((
      command: string,
      _args: ReadonlyArray<string>,
      _options: unknown,
      callback: (error: Error | null, stdout?: string, stderr?: string) => void,
    ) => {
      expect(command).toBe('docker');
      setTimeout(() => {
        callback(null, dockerInspectResult({
          Id: 'slow-container',
          State: { Running: true },
          Config: { Labels: {} },
          Mounts: [{ Source: workspaceRoot, Destination: DEFAULT_WORKSPACE_FOLDER }]
        }), '');
      }, 200);
    }) as unknown as typeof execFile);

    const mod = await import('../devcontainer.js');
    let settled = false;
    const pending = mod.resolveDevContainerContext(workspaceRoot).finally(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    await expect(pending).resolves.toMatchObject({
      containerId: 'slow-container',
      containerWorkspaceRoot: DEFAULT_WORKSPACE_FOLDER
    });
  });

  it('does not map encoded backslashes or remote hosts in container URIs', async () => {
    const mod = await import('../devcontainer.js');
    const context = { containerId: 'c1', hostWorkspaceRoot: workspaceRoot, containerWorkspaceRoot: DEFAULT_WORKSPACE_FOLDER };

    for (const unmapped of [
      'file:///workspaces/app/a%5Cb.ts',
      'file:///workspaces/app/sub/..%5Csecret.ts',
      'file://remote-host/workspaces/app/index.ts',
      'file:///workspaces/app/a%5cb.ts',
      'file:///workspaces/app/a%2F%5Cb.ts',
      'file:///C:/workspaces/app/index.ts'
    ]) {
      expect(mod.containerUriToHostUri(unmapped, context)).toBe(unmapped);
    }

    expect(mod.containerUriToHostUri('file://localhost/workspaces/app/src/index.ts', context))
      .toBe(pathToFileURL(join(workspaceRoot, 'src', 'index.ts')).href);
  });

  it('maps file names that start or contain two dots inside the workspace', async () => {
    const mod = await import('../devcontainer.js');
    const context = { containerId: 'c1', hostWorkspaceRoot: workspaceRoot, containerWorkspaceRoot: DEFAULT_WORKSPACE_FOLDER };

    expect(mod.hostPathToContainerPath(join(workspaceRoot, '..config.ts'), context)).toBe('/workspaces/app/..config.ts');
    expect(mod.hostPathToContainerPath(join(workspaceRoot, 'dir..', 'index.ts'), context)).toBe('/workspaces/app/dir../index.ts');
    expect(mod.containerPathToHostPath('/workspaces/app/..config.ts', context)).toBe(join(workspaceRoot, '..config.ts'));
    expect(mod.containerPathToHostPath('/workspaces/app/dir../index.ts', context)).toBe(join(workspaceRoot, 'dir..', 'index.ts'));
  });

  it('treats only exact parent segments and absolute relative paths as outside the workspace', async () => {
    const mod = await import('../devcontainer.js');

    expect(mod.isOutsideWorkspace('..')).toBe(true);
    expect(mod.isOutsideWorkspace(`..${sep}app.ts`)).toBe(true);
    expect(mod.isOutsideWorkspace(`${sep}etc${sep}passwd`)).toBe(true);
    expect(mod.isOutsideWorkspace('..config.ts')).toBe(false);
    expect(mod.isOutsideWorkspace(`dir..${sep}index.ts`)).toBe(false);
  });

  it('derives the container root for a workspace folder whose name starts with two dots', async () => {
    const nestedWorkspace = join(workspaceRoot, '..app');
    mkdirSync(nestedWorkspace);
    process.env.OMC_LSP_CONTAINER_ID = 'forced-container';

    mockDocker((args) => {
      if (args[0] === 'inspect') {
        return dockerInspectResult({
          Id: 'forced-container',
          State: { Running: true },
          Config: { Labels: {} },
          Mounts: [{ Source: workspaceRoot, Destination: '/workspaces' }]
        });
      }

      throw new Error(`Unexpected docker args: ${args}`);
    });

    const mod = await import('../devcontainer.js');
    expect((await mod.resolveDevContainerContext(nestedWorkspace))?.containerWorkspaceRoot).toBe('/workspaces/..app');
  });

  it('skips a .devcontainer file instead of crashing config discovery', async () => {
    writeFileSync(join(workspaceRoot, '.devcontainer'), 'not a directory');
    mockDocker(() => '');

    const mod = await import('../devcontainer.js');
    expect(await mod.resolveDevContainerContext(workspaceRoot)).toBeNull();
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'fails on an unreadable .devcontainer directory instead of searching a parent',
    async () => {
      const devcontainerDir = join(workspaceRoot, '.devcontainer');
      mkdirSync(devcontainerDir);
      mockDocker(() => '');
      chmodSync(devcontainerDir, 0o000);
      try {
        const mod = await import('../devcontainer.js');
        await expect(mod.resolveDevContainerContext(workspaceRoot)).rejects.toThrow(/EACCES/);
      } finally {
        chmodSync(devcontainerDir, 0o755);
      }
    }
  );
});

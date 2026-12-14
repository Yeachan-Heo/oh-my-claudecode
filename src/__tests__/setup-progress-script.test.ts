import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO_ROOT = join(__dirname, '..', '..');
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'setup-progress.sh');

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

describe('setup-progress.sh', () => {
  function resume(input: string, missingNode = false) {
    const root = mkdtempSync(join(tmpdir(), 'omc-resume-'));
    tempRoots.push(root);
    mkdirSync(join(root, '.omc', 'state'), { recursive: true });
    const state = join(root, '.omc', 'state', 'setup-state.json');
    writeFileSync(state, input);
    if (missingNode) symlinkSync('/usr/bin/dirname', join(root, 'dirname'));
    const result = spawnSync('/bin/bash', [SCRIPT_PATH, 'resume'], {
      cwd: root,
      env: { ...process.env, HOME: root, PATH: missingNode ? root : process.env.PATH },
      encoding: 'utf8',
    });
    return { state, result };
  }

  it.each([
    [{ lastCompletedStep: 4, configType: 'project' }, 4, 'project'],
    [{}, 0, 'unknown'],
    [{ lastCompletedStep: null, configType: false }, 0, 'unknown'],
  ] as const)('resumes recent state with %j', (fields, step, type) => {
    const timestamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    const input = '\uFEFF' + JSON.stringify({ timestamp, ...fields });
    const { result, state } = resume(input);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Step ${step} completed at ${timestamp}, configType=${type})\n${step}\n`);
    expect(readFileSync(state, 'utf8')).toBe(input);
  });

  it.each(['{}', '{"timestamp":"2000-01-01T00:00:00Z"}'])('clears expired state %s', input => {
    const { result, state } = resume(input);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/\nfresh\n$/);
    expect(existsSync(state)).toBe(false);
  });

  it.each([
    ['{invalid', false, 'invalid JSON'],
    ['{}', true, 'node is required'],
  ] as const)('preserves resume state on %s (missing Node: %s)', (input, missingNode, message) => {
    const { state, result } = resume(input, missingNode);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(readFileSync(state, 'utf8')).toBe(input);
  });

  it('writes setup completion metadata to CLAUDE_CONFIG_DIR', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-setup-progress-'));
    tempRoots.push(root);

    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');
    const configDir = join(root, 'custom-claude');
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(homeRoot, { recursive: true });

    const result = spawnSync('bash', [SCRIPT_PATH, 'complete', 'v9.9.9'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        HOME: homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);

    const configPath = join(configDir, '.omc-config.json');
    expect(existsSync(configPath)).toBe(true);

    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as {
      setupCompleted?: string;
      setupVersion?: string;
    };

    expect(config.setupVersion).toBe('v9.9.9');
    expect(config.setupCompleted).toBeTruthy();
  });

  it('rejects empty node output and preserves existing setup config bytes', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-setup-progress-empty-node-'));
    tempRoots.push(root);

    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');
    const configDir = join(root, 'custom-claude');
    const binDir = join(root, 'bin');
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(homeRoot, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const configPath = join(configDir, '.omc-config.json');
    const originalConfig = Buffer.from('{\r\n  "existing": "preserve me"\r\n}\r\n');
    writeFileSync(configPath, originalConfig);

    const result = spawnSync('/bin/bash', [SCRIPT_PATH, 'complete', 'v9.9.9'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        HOME: homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      },
      encoding: 'utf-8',
    });

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBeNull();
    expect(result.status).not.toBe(0);
    expect(`${result.stderr ?? ''}${result.stdout ?? ''}`).toContain('Empty setup output');
    expect(readFileSync(configPath)).toEqual(originalConfig);
  });

  it('completes setup while preserving fields in BOM-prefixed config', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-setup-progress-bom-'));
    tempRoots.push(root);

    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');
    const configDir = join(root, 'custom-claude');
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(homeRoot, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const configPath = join(configDir, '.omc-config.json');
    writeFileSync(configPath, '\uFEFF{\n  "existing": "preserve me"\n}\n');

    const result = spawnSync('bash', [SCRIPT_PATH, 'complete', 'v9.9.9'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        HOME: homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
      },
      encoding: 'utf-8',
    });

    expect(result.status).toBe(0);
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as {
      existing?: string;
      setupCompleted?: string;
      setupVersion?: string;
    };
    expect(config.existing).toBe('preserve me');
    expect(config.setupVersion).toBe('v9.9.9');
    expect(config.setupCompleted).toBeTruthy();
  });

  it('fails without node and preserves existing setup config', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-setup-progress-no-node-'));
    tempRoots.push(root);

    const projectRoot = join(root, 'project');
    const homeRoot = join(root, 'home');
    const configDir = join(root, 'custom-claude');
    const binDir = join(root, 'bin-no-node');
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(homeRoot, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    for (const command of ['dirname', 'pwd']) {
      symlinkSync(`/usr/bin/${command}`, join(binDir, command));
    }

    const configPath = join(configDir, '.omc-config.json');
    const originalConfig = '{\n  "existing": true\n}\n';
    writeFileSync(configPath, originalConfig);

    const result = spawnSync('/bin/bash', [SCRIPT_PATH, 'complete', 'v9.9.9'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        HOME: homeRoot,
        CLAUDE_CONFIG_DIR: configDir,
        PATH: binDir,
      },
      encoding: 'utf-8',
    });

    expect(result.status).not.toBe(0);
    expect(`${result.stderr ?? ''}${result.stdout ?? ''}`).toContain('node is required');
    expect(readFileSync(configPath, 'utf-8')).toBe(originalConfig);
  });
});

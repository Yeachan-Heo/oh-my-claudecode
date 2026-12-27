import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareOmcLaunchConfigDir } from '../../cli/launch.js';

const ENV_KEYS = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR', 'CLAUDE_MCP_CONFIG_PATH', 'CLAUDECODE', 'PATH'] as const;

describe('omc launch in preserve mode keeps the files of the previous session', () => {
  let tempRoot = '';
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    tempRoot = mkdtempSync(join(tmpdir(), 'reprokryt-launch-'));
    const home = join(tempRoot, 'home');
    const bin = join(tempRoot, 'bin');
    mkdirSync(home, { recursive: true });
    mkdirSync(bin, { recursive: true });
    // Atrapy: any real claude, codex, tmux or docker on the machine must not be reached.
    for (const name of ['claude', 'codex', 'tmux', 'docker']) {
      writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude');
    delete process.env.CLAUDE_MCP_CONFIG_PATH;
    delete process.env.CLAUDECODE;
    process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ''}`;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(tempRoot, { recursive: true, force: true });
  });

  function makeConfigDir(): string {
    const configDir = join(tempRoot, 'home', '.claude');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'CLAUDE-omc.md'), '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');
    return configDir;
  }

  it('[D00467] a relaunch keeps history.jsonl and the file-history undo points of the previous session', () => {
    const configDir = makeConfigDir();
    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    writeFileSync(join(runtimeDir, 'history.jsonl'), '{"display":"keep-history"}\n');
    const undoDir = join(runtimeDir, 'file-history', 'sess-1');
    mkdirSync(undoDir, { recursive: true });
    writeFileSync(join(undoDir, 'v1@abc'), 'undo-point');

    const rebuiltRuntimeDir = prepareOmcLaunchConfigDir(configDir);

    expect(readFileSync(join(rebuiltRuntimeDir, 'history.jsonl'), 'utf-8')).toBe('{"display":"keep-history"}\n');
    expect(readFileSync(join(rebuiltRuntimeDir, 'file-history', 'sess-1', 'v1@abc'), 'utf-8')).toBe('undo-point');
  });

  it('[D00468] a relaunch keeps transcripts under projects/ when the base config dir has no projects directory', () => {
    const configDir = makeConfigDir();
    const runtimeDir = prepareOmcLaunchConfigDir(configDir);
    const transcript = join(runtimeDir, 'projects', '-repo', 'sess-1.jsonl');
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, '{"type":"user"}\n');

    prepareOmcLaunchConfigDir(configDir);

    expect(readFileSync(transcript, 'utf-8')).toBe('{"type":"user"}\n');
  });
});

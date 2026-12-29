/**
 * Runs the config write blocks of skills/configure-notifications/SKILL.md in a
 * temp directory. Covers a missing jq, a failed mv, invalid JSON, a missing or
 * empty config file, a symlinked config, and a symlink loop: the config must be
 * replaced only on success, and never left empty.
 */

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const SKILL_FILE = join(__dirname, '..', '..', '..', 'skills', 'configure-notifications', 'SKILL.md');

// Config key written by each write block, in document order: Telegram, Discord webhook, Discord bot, Slack.
const PLATFORM_KEYS = ['telegram', 'discord', 'discord-bot', 'slack'];
const EVENTS_JSON = '{"session-end":true,"ask-user-question":true,"session-start":false}';

/** Bash blocks that write the config (they move a temp file over it), in document order. */
function extractWriteBlocks(): string[] {
  const blocks: string[] = [];
  let current: string[] | null = null;
  for (const line of readFileSync(SKILL_FILE, 'utf-8').split('\n')) {
    if (current === null) {
      if (/^```bash\b/.test(line.trim())) current = [];
    } else if (line.trim() === '```') {
      const body = current.join('\n');
      if (body.includes('TMP_FILE=$(mktemp')) blocks.push(body);
      current = null;
    } else {
      current.push(line);
    }
  }
  return blocks;
}

const WRITE_BLOCKS = extractWriteBlocks();
const hasBash = process.platform !== 'win32';
const hasJq = spawnSync('jq', ['--version']).status === 0;

interface Sandbox {
  root: string;
  configDir: string;
  configFile: string;
}

function makeSandbox(existing?: string): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'omc-notify-write-'));
  const configDir = join(root, 'claude');
  mkdirSync(configDir);
  const configFile = join(configDir, '.omc-config.json');
  if (existing !== undefined) writeFileSync(configFile, existing);
  return { root, configDir, configFile };
}

function runBlock(
  index: number,
  sandbox: Sandbox,
  options: { noJq?: boolean; failMv?: boolean } = {},
): { status: number | null; stdout: string } {
  const body = WRITE_BLOCKS[index];
  if (body === undefined) throw new Error(`no write block at index ${index}`);
  const script = join(sandbox.root, `block-${index}.sh`);
  writeFileSync(script, body);

  let path = process.env.PATH ?? '';
  if (options.noJq) {
    // A jq shim that fails the way a missing binary does.
    const shimDir = join(sandbox.root, 'no-jq');
    mkdirSync(shimDir);
    const shim = join(shimDir, 'jq');
    writeFileSync(shim, '#!/bin/sh\necho "jq: command not found" >&2\nexit 127\n');
    chmodSync(shim, 0o755);
    path = `${shimDir}:${path}`;
  }
  if (options.failMv) {
    // A mv shim that fails the way a denied rename does.
    const shimDir = join(sandbox.root, 'no-mv');
    mkdirSync(shimDir);
    const shim = join(shimDir, 'mv');
    writeFileSync(shim, '#!/bin/sh\necho "mv: permission denied" >&2\nexit 1\n');
    chmodSync(shim, 0o755);
    path = `${shimDir}:${path}`;
  }

  const result = spawnSync('bash', [script], {
    encoding: 'utf-8',
    env: {
      PATH: path,
      CLAUDE_CONFIG_DIR: sandbox.configDir,
      BOT_TOKEN: '123456789:ABCdefGHI',
      CHAT_ID: '42',
      PARSE_MODE: 'Markdown',
      WEBHOOK_URL: 'https://example.com/hook',
      MENTION: '',
      USERNAME: 'OMC',
      CHANNEL_ID: '1234567890',
      CHANNEL: '#alerts',
      EVENTS_JSON,
    },
  });
  return { status: result.status, stdout: result.stdout };
}

describe.skipIf(!hasBash || !hasJq)('configure-notifications config write blocks', () => {
  it('finds one write block per platform', () => {
    expect(WRITE_BLOCKS).toHaveLength(PLATFORM_KEYS.length);
  });

  it.each(PLATFORM_KEYS.map((key, index) => [key, index] as const))(
    '%s block: merges settings, enables selected events, keeps other keys, file is 0600',
    (key, index) => {
      const sandbox = makeSandbox(
        JSON.stringify({
          custom: 'keep',
          notifications: { events: { 'session-end': { enabled: false, template: 'mine' } } },
        }),
      );

      const result = runBlock(index, sandbox);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Config saved');
      const config = JSON.parse(readFileSync(sandbox.configFile, 'utf-8'));
      expect(config.custom).toBe('keep');
      expect(config.notifications.enabled).toBe(true);
      expect(config.notifications[key].enabled).toBe(true);
      expect(config.notifications.events['session-end']).toEqual({ enabled: true, template: 'mine' });
      expect(config.notifications.events['ask-user-question']).toEqual({ enabled: true });
      expect(config.notifications.events['session-start']).toEqual({ enabled: false });
      expect(statSync(sandbox.configFile).mode & 0o777).toBe(0o600);
      expect(readdirSync(sandbox.configDir)).toEqual(['.omc-config.json']);
    },
  );

  it.each(PLATFORM_KEYS.map((key, index) => [key, index] as const))(
    '%s block: without jq the existing config is left unchanged',
    (_key, index) => {
      const original = JSON.stringify({ custom: 'keep' }, null, 2);
      const sandbox = makeSandbox(original);

      const result = runBlock(index, sandbox, { noJq: true });

      expect(result.stdout).toContain('Config NOT saved');
      // The message names the other causes too, not only jq.
      expect(result.stdout).toContain('EVENTS_JSON');
      expect(readFileSync(sandbox.configFile, 'utf-8')).toBe(original);
      expect(readdirSync(sandbox.configDir)).toEqual(['.omc-config.json']);
    },
  );

  it.each(PLATFORM_KEYS.map((key, index) => [key, index] as const))(
    '%s block: invalid JSON in the existing config is left unchanged',
    (_key, index) => {
      const original = '{"notifications": ';
      const sandbox = makeSandbox(original);

      const result = runBlock(index, sandbox);

      expect(result.stdout).toContain('Config NOT saved');
      expect(readFileSync(sandbox.configFile, 'utf-8')).toBe(original);
      expect(readdirSync(sandbox.configDir)).toEqual(['.omc-config.json']);
    },
  );

  it.each(PLATFORM_KEYS.map((key, index) => [key, index] as const))(
    '%s block: a symlinked config keeps the link and replaces its target',
    (key, index) => {
      const sandbox = makeSandbox();
      const dotfiles = join(sandbox.root, 'dotfiles');
      mkdirSync(dotfiles);
      const target = join(dotfiles, 'omc-config.json');
      writeFileSync(target, JSON.stringify({ custom: 'keep' }));
      symlinkSync('../dotfiles/omc-config.json', sandbox.configFile);

      const result = runBlock(index, sandbox);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Config saved');
      expect(lstatSync(sandbox.configFile).isSymbolicLink()).toBe(true);
      expect(readlinkSync(sandbox.configFile)).toBe('../dotfiles/omc-config.json');
      const config = JSON.parse(readFileSync(target, 'utf-8'));
      expect(config.custom).toBe('keep');
      expect(config.notifications[key].enabled).toBe(true);
      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(readdirSync(dotfiles)).toEqual(['omc-config.json']);
      expect(readdirSync(sandbox.configDir)).toEqual(['.omc-config.json']);
    },
  );

  it.each(PLATFORM_KEYS.map((_key, index) => [_key, index] as const))(
    '%s block: a symlink loop is reported and the link is left in place',
    (_key, index) => {
      const sandbox = makeSandbox();
      symlinkSync('.omc-config.json', sandbox.configFile);

      const result = runBlock(index, sandbox);

      expect(result.stdout).toContain('Config NOT saved');
      expect(lstatSync(sandbox.configFile).isSymbolicLink()).toBe(true);
      expect(readdirSync(sandbox.configDir)).toEqual(['.omc-config.json']);
    },
  );

  it.each(PLATFORM_KEYS.map((key, index) => [key, index] as const))(
    '%s block: a failed mv leaves the existing config unchanged and no temp file behind',
    (_key, index) => {
      const original = JSON.stringify({ custom: 'keep' }, null, 2);
      const sandbox = makeSandbox(original);

      const result = runBlock(index, sandbox, { failMv: true });

      expect(result.stdout).toContain('Config NOT saved');
      expect(result.stdout).not.toContain('Config saved');
      expect(readFileSync(sandbox.configFile, 'utf-8')).toBe(original);
      expect(readdirSync(sandbox.configDir)).toEqual(['.omc-config.json']);
    },
  );

  it.each(PLATFORM_KEYS.map((key, index) => [key, index] as const))(
    '%s block: creates a missing config file with mode 0600',
    (key, index) => {
      const sandbox = makeSandbox();

      const result = runBlock(index, sandbox);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Config saved');
      const config = JSON.parse(readFileSync(sandbox.configFile, 'utf-8'));
      expect(config.notifications[key].enabled).toBe(true);
      expect(statSync(sandbox.configFile).mode & 0o777).toBe(0o600);
      expect(readdirSync(sandbox.configDir)).toEqual(['.omc-config.json']);
    },
  );

  it('treats an empty config file as no config', () => {
    const sandbox = makeSandbox('');

    const result = runBlock(0, sandbox);

    expect(result.status).toBe(0);
    const config = JSON.parse(readFileSync(sandbox.configFile, 'utf-8'));
    expect(config.notifications.telegram.enabled).toBe(true);
  });
});

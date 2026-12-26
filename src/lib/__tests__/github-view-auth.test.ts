/**
 * gh's hosts.yml reader: the canonical host name and the default host gh would use. The fleet registry depends on both,
 * so they are tested directly against a temporary GH_CONFIG_DIR.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalizeGhHost, resolveDefaultGhHost } from '../github-view-auth.js';

const ENV_KEYS = ['GH_HOST', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'AppData', 'APPDATA'] as const;

describe('normalizeGhHost', () => {
  it('maps github.com and its subdomains to github.com, lowercased', () => {
    expect(normalizeGhHost('GitHub.COM')).toBe('github.com');
    expect(normalizeGhHost('api.github.com')).toBe('github.com');
  });

  it('maps github.localhost and its subdomains to github.localhost', () => {
    expect(normalizeGhHost('api.GitHub.localhost')).toBe('github.localhost');
  });

  it('keeps the first tenant label of a ghe.com host', () => {
    expect(normalizeGhHost('x.acme.ghe.com')).toBe('acme.ghe.com');
    expect(normalizeGhHost('acme.ghe.com')).toBe('acme.ghe.com');
  });

  it('leaves other hosts as they are, lowercased, with the port and any trailing dot', () => {
    expect(normalizeGhHost('GHE.Example.com:8443')).toBe('ghe.example.com:8443');
    expect(normalizeGhHost('github.com.')).toBe('github.com.');
  });
});

describe('resolveDefaultGhHost', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gh-default-host-'));
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.GH_CONFIG_DIR = dir;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('takes GH_HOST first, trimmed and normalized, even when hosts.yml names another host', () => {
    writeFileSync(join(dir, 'hosts.yml'), 'github.acme.com:\n  user: a\n');
    process.env.GH_HOST = '  GHE.Example.com ';
    expect(resolveDefaultGhHost(dir)).toBe('ghe.example.com');
  });

  it('treats a blank GH_HOST as unset', () => {
    writeFileSync(join(dir, 'hosts.yml'), 'github.acme.com:\n  user: a\n');
    process.env.GH_HOST = '   ';
    expect(resolveDefaultGhHost(dir)).toBe('github.acme.com');
  });

  it('is github.com when there is no hosts.yml', () => {
    expect(resolveDefaultGhHost(dir)).toBe('github.com');
  });

  it('is the only configured host of hosts.yml', () => {
    writeFileSync(join(dir, 'hosts.yml'), 'github.acme.com:\n  user: a\n');
    expect(resolveDefaultGhHost(dir)).toBe('github.acme.com');
  });

  it('normalizes the configured host name', () => {
    writeFileSync(join(dir, 'hosts.yml'), 'api.github.com:\n  user: a\n');
    expect(resolveDefaultGhHost(dir)).toBe('github.com');
  });

  it('is github.com when hosts.yml names several hosts', () => {
    writeFileSync(join(dir, 'hosts.yml'), 'github.com:\n  user: a\nghe.example.com:\n  user: b\n');
    expect(resolveDefaultGhHost(dir)).toBe('github.com');
  });

  it('reads the only host of a compact JSON hosts file', () => {
    writeFileSync(join(dir, 'hosts.yml'), '{"ghe.example.com":{"user":"a"}}');
    expect(resolveDefaultGhHost(dir)).toBe('ghe.example.com');
  });

  it('is undefined for a hosts file form it does not read, so no host is guessed', () => {
    writeFileSync(join(dir, 'hosts.yml'), '["github.com"]');
    expect(resolveDefaultGhHost(dir)).toBeUndefined();
  });

  it('treats an unreadable hosts file as absent unless strict', () => {
    mkdirSync(join(dir, 'hosts.yml'));
    expect(resolveDefaultGhHost(dir)).toBe('github.com');
    expect(() => resolveDefaultGhHost(dir, true)).toThrow();
  });
});

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordedEnv } from '../environment.js';
import type { ServiceName } from '../units.js';

const LAUNCHER = '/srv/omc tools/services/launch.mjs';
const SERVICES: ServiceName[] = ['wait', 'recover', 'event-watch', 'reply-listener'];

const TELEGRAM_TOKEN = `123456:${'1'.repeat(40)}`;
const TLON_CODE = `lidlu-${'1'.repeat(40)}`;
const DISCORD_WEBHOOK = `https://discord.example/api/webhooks/123/${'1'.repeat(40)}`;
const ANTHROPIC_KEY = `sk-ant-${'1'.repeat(40)}`;
const GITHUB_TOKEN = `ghp_${'1'.repeat(40)}`;
const QUOTA_KEY = `key-${'1'.repeat(40)}`;

function record(name: ServiceName, shell: NodeJS.ProcessEnv, settings: Record<string, unknown> = {}) {
  return recordedEnv(name, LAUNCHER, shell, settings);
}

let home = '';
let savedHome: string | undefined;
let savedUserProfile: string | undefined;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-service-environment-')));
  savedHome = process.env.HOME;
  savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  if (savedUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedUserProfile;
  rmSync(home, { recursive: true, force: true });
});

describe('recordedEnv', () => {
  it('does not record a switch that settings.json sets, and records a switch set only in the shell', () => {
    const both = record('wait', { OMC_TELEGRAM: '1' }, { OMC_TELEGRAM: '1' });
    expect(both.values).not.toHaveProperty('OMC_TELEGRAM');
    expect(both.fromShell).toEqual([]);
    expect(both.overridden).toEqual([]);

    const shellOnly = record('wait', { OMC_TELEGRAM: '1' });
    expect(shellOnly.values.OMC_TELEGRAM).toBe('1');
    expect(shellOnly.fromShell).toEqual(['OMC_TELEGRAM']);
  });

  it.each(SERVICES)('records the session and notification switches for %s', (name) => {
    const { values } = record(name, { OMC_REPLY_STOP: '1', OMC_NTFY: '1', OMC_NOTIFY_OUTBOX: '1' });
    expect(values).toMatchObject({ OMC_REPLY_STOP: '1', OMC_NTFY: '1', OMC_NOTIFY_OUTBOX: '1' });
  });

  it('names tokens, webhooks and login codes in notSaved and writes none of their values', () => {
    const shell = {
      OMC_TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN,
      OMC_TLON_CODE: TLON_CODE,
      OMC_DISCORD_WEBHOOK_URL: DISCORD_WEBHOOK,
    };
    const { values, notSaved } = record('wait', shell);
    expect([...notSaved].sort()).toEqual(Object.keys(shell).sort());
    const written = JSON.stringify(values);
    for (const secret of Object.values(shell)) expect(written).not.toContain(secret);
  });

  it('records the panel variables of the shell', () => {
    const { values } = record('wait', {
      OMC_PANEL_QUOTA_WAIT: '1',
      OMC_PANEL_QUOTA_WAIT_CODES: '429,529',
      OMC_PANEL_QUOTA_END_CODES: '200',
      OMC_PANEL_QUOTA_WAIT_MAX: '3600',
      OMC_PANEL_QUOTA_WAIT_MARGIN_S: '60',
      OMC_PANEL_QUOTA_STATE: '/var/lib/omc/quota.json',
      OMC_PANEL_QUOTA_JOURNAL: '/var/lib/omc/quota.log',
      OMC_PANEL_QUOTA_KEY_FILE: '/etc/omc/quota.key',
      OMC_PANEL_QUOTA_PASS_LIMIT_S: '120',
      OMC_PANEL_QUOTA_WEEK_UNIT: 'hours',
      OMC_PANEL_SESSION_PREFIX: 'omc-panel',
      OMC_PANEL_WRAPPER_OWNS_RE: 'wrapper',
      OMC_TEAM_MULTIPLEXER: 'tmux',
      HERDR_BIN_PATH: '/usr/local/bin/herdr',
      TMUX_TMPDIR: '/run/user/1000',
    });
    expect(values).toMatchObject({
      OMC_PANEL_QUOTA_WAIT: '1',
      OMC_PANEL_QUOTA_WAIT_CODES: '429,529',
      OMC_PANEL_QUOTA_END_CODES: '200',
      OMC_PANEL_QUOTA_WAIT_MAX: '3600',
      OMC_PANEL_QUOTA_WAIT_MARGIN_S: '60',
      OMC_PANEL_QUOTA_STATE: '/var/lib/omc/quota.json',
      OMC_PANEL_QUOTA_JOURNAL: '/var/lib/omc/quota.log',
      OMC_PANEL_QUOTA_KEY_FILE: '/etc/omc/quota.key',
      OMC_PANEL_QUOTA_PASS_LIMIT_S: '120',
      OMC_PANEL_QUOTA_WEEK_UNIT: 'hours',
      OMC_PANEL_SESSION_PREFIX: 'omc-panel',
      OMC_PANEL_WRAPPER_OWNS_RE: 'wrapper',
      OMC_TEAM_MULTIPLEXER: 'tmux',
      HERDR_BIN_PATH: '/usr/local/bin/herdr',
      TMUX_TMPDIR: '/run/user/1000',
    });
  });

  it('copies a proxy without a password and names a proxy with one', () => {
    expect(record('wait', { HTTPS_PROXY: 'http://proxy:3128' }).values.HTTPS_PROXY).toBe('http://proxy:3128');

    for (const proxy of ['http://user:pa/ss@proxy:3128', `user:pass-${'1'.repeat(40)}@proxy:3128`]) {
      const result = record('wait', { HTTPS_PROXY: proxy });
      expect(result.values).not.toHaveProperty('HTTPS_PROXY');
      expect(result.notSaved).toEqual(['HTTPS_PROXY']);
      expect(JSON.stringify(result.values)).not.toContain(proxy);
    }
  });

  it('copies ALL_PROXY in both letter cases, and names one with a password without copying it', () => {
    const copied = record('wait', { ALL_PROXY: 'socks5h://proxy:1080', all_proxy: 'socks5h://proxy:1080' });
    expect(copied.values).toMatchObject({ ALL_PROXY: 'socks5h://proxy:1080', all_proxy: 'socks5h://proxy:1080' });

    const secret = `socks5h://user:pass-${'1'.repeat(40)}@proxy:1080`;
    const result = record('wait', { ALL_PROXY: secret });
    expect(result.values).not.toHaveProperty('ALL_PROXY');
    expect(result.notSaved).toEqual(['ALL_PROXY']);
    expect(JSON.stringify(result.values)).not.toContain(secret);
  });

  it('lets a proxy that settings.json sets win over the same proxy in another letter case', () => {
    const lower = record('wait', { https_proxy: 'http://shell:3128' }, { HTTPS_PROXY: 'http://settings:3128' });
    expect(lower.values).not.toHaveProperty('https_proxy');
    expect(lower.overridden).toEqual(['https_proxy']);

    const upper = record('wait', { HTTPS_PROXY: 'http://shell:3128' }, { https_proxy: 'http://settings:3128' });
    expect(upper.values).not.toHaveProperty('HTTPS_PROXY');
    expect(upper.overridden).toEqual(['HTTPS_PROXY']);

    const same = record('wait', { https_proxy: 'http://proxy:3128' }, { HTTPS_PROXY: 'http://proxy:3128' });
    expect(same.values).not.toHaveProperty('https_proxy');
    expect(same.overridden).toEqual([]);
  });

  it('lets settings.json win over an ALL_PROXY in the shell in any letter case', () => {
    const result = record('wait', { ALL_PROXY: 'socks5h://shell:1080' }, { all_proxy: 'socks5h://settings:1080' });
    expect(result.values).not.toHaveProperty('ALL_PROXY');
    expect(result.overridden).toEqual(['ALL_PROXY']);
  });

  it('records the shell proxy and CA for recover when settings.json sets them, and still lets settings.json win for wait', () => {
    const shell = { HTTPS_PROXY: 'http://shell:3128', NODE_EXTRA_CA_CERTS: '/shell/ca.pem' };
    const settings = { HTTPS_PROXY: 'http://settings:3128', NODE_EXTRA_CA_CERTS: '/settings/ca.pem' };

    const recover = record('recover', shell, settings);
    expect(recover.values).toMatchObject({ HTTPS_PROXY: 'http://shell:3128', NODE_EXTRA_CA_CERTS: '/shell/ca.pem' });
    expect(recover.overridden).toEqual([]);

    const wait = record('wait', shell, settings);
    expect(wait.values).not.toHaveProperty('HTTPS_PROXY');
    expect(wait.values).not.toHaveProperty('NODE_EXTRA_CA_CERTS');
    expect([...wait.overridden].sort()).toEqual(['HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS']);
  });

  it('names a quota read URL that carries a key in its query and does not copy it', () => {
    const url = `https://quota.example/read?key=${QUOTA_KEY}`;
    const result = record('wait', { OMC_PANEL_QUOTA_READ_URL: url });
    expect(result.values).not.toHaveProperty('OMC_PANEL_QUOTA_READ_URL');
    expect(result.notSaved).toEqual(['OMC_PANEL_QUOTA_READ_URL']);
    expect(JSON.stringify(result.values)).not.toContain(QUOTA_KEY);
  });

  it('lists a shell value that settings.json overrides in overridden and not in values', () => {
    const result = record('wait', { OMC_NOTIFY_PROFILE: 'shell' }, { OMC_NOTIFY_PROFILE: 'settings' });
    expect(result.values).not.toHaveProperty('OMC_NOTIFY_PROFILE');
    expect(result.overridden).toEqual(['OMC_NOTIFY_PROFILE']);
  });

  it('writes CLAUDE_CONFIG_DIR as a full path when the shell gives it with ~', () => {
    const { values } = record('wait', { CLAUDE_CONFIG_DIR: '~/x' });
    expect(values.CLAUDE_CONFIG_DIR).toBe(join(home, 'x'));
  });

  it('writes the service markers, and never copies the event-watch switch from the shell', () => {
    const eventWatch = record('event-watch', { OMC_EVENT_WATCH: '1' });
    expect(eventWatch.values).toMatchObject({
      OMC_SERVICE: '1',
      OMC_SERVICE_NAME: 'event-watch',
      OMC_SERVICE_LAUNCHER: LAUNCHER,
    });
    expect(eventWatch.values).not.toHaveProperty('OMC_EVENT_WATCH');
    expect(eventWatch.fromShell).toEqual([]);
    expect(eventWatch.notSaved).toEqual(['OMC_EVENT_WATCH']);
    expect(record('wait', { OMC_EVENT_WATCH: '1' }).notSaved).toEqual(['OMC_EVENT_WATCH']);
  });

  it('never copies OMC_RECOVER from the shell and names it in notSaved', () => {
    const result = record('recover', { OMC_RECOVER: '1' });
    expect(result.values).not.toHaveProperty('OMC_RECOVER');
    expect(result.notSaved).toEqual(['OMC_RECOVER']);
  });

  it('names the login variables of reply-listener and event-watch only, and never copies them', () => {
    const shell = { ANTHROPIC_API_KEY: ANTHROPIC_KEY, GH_TOKEN: GITHUB_TOKEN };

    const reply = record('reply-listener', shell);
    expect(reply.notSaved).toEqual(['ANTHROPIC_API_KEY']);
    expect(JSON.stringify(reply.values)).not.toContain(ANTHROPIC_KEY);

    const watch = record('event-watch', shell);
    expect(watch.notSaved).toEqual(['GH_TOKEN']);
    expect(JSON.stringify(watch.values)).not.toContain(GITHUB_TOKEN);

    expect(record('wait', shell).notSaved).toEqual([]);
  });

  it('does not copy a system variable that settings.json sets, but PATH always comes from the shell', () => {
    const result = record('wait', { NODE_EXTRA_CA_CERTS: '/shell/ca.pem', PATH: '/usr/bin' }, { NODE_EXTRA_CA_CERTS: '/settings/ca.pem', PATH: '/other' });
    expect(result.values).not.toHaveProperty('NODE_EXTRA_CA_CERTS');
    expect(result.overridden).toEqual(['NODE_EXTRA_CA_CERTS']);
    expect(result.values.PATH).toBe('/usr/bin');
  });

  it('reads GH_HOST from settings.json for event-watch only', () => {
    const shell = { GH_HOST: 'shell.example' };
    const settings = { GH_HOST: 'settings.example' };
    expect(record('event-watch', shell, settings).values).not.toHaveProperty('GH_HOST');
    expect(record('wait', shell, settings).values.GH_HOST).toBe('shell.example');
  });

  it('does not copy a value with a line break, and copies no empty value at all', () => {
    const broken = record('wait', { OMC_NOTIFY_PROFILE: 'a\nb' });
    expect(broken.values).not.toHaveProperty('OMC_NOTIFY_PROFILE');
    expect(broken.notSaved).toEqual(['OMC_NOTIFY_PROFILE']);

    const empty = record('wait', { OMC_NTFY: '' });
    expect(empty.values).not.toHaveProperty('OMC_NTFY');
    expect(empty.notSaved).toEqual([]);
  });

  it('writes an internal profile variable only as CLAUDE_CONFIG_DIR and does not name it', () => {
    const result = record('wait', { OMC_CLAUDE_CONFIG_DIR: '/profile' });
    expect(result.values.CLAUDE_CONFIG_DIR).toBe('/profile');
    expect(result.notSaved).toEqual([]);
  });
});

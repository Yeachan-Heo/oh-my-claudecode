import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntakeExecResult, IntakeRunner } from '../intake.js';
import { defaultDiscordToken, teamReportCommand } from '../team-report.js';
import { DISCORD_CHANNEL, DISCORD_TOKEN, twoPageChannel } from '../../../team-report/__tests__/discord-fixture.js';

const NOW = new Date('2026-12-19T00:00:00.000Z');

function ok(stdout: string): IntakeExecResult {
  return { status: 0, stdout, stderr: '' };
}

const COMMIT = (login: string, date: string) => ({ author: { login }, commit: { author: { name: login, date } } });

/** Fake gh for one org with one repo: 3 commits by two people and 1 PR. */
function healthyGh(): IntakeRunner {
  const routes: Record<string, string> = {
    'repo list acme': '[{"name":"api"}]',
    'repos/acme/api/commits': JSON.stringify([
      COMMIT('alice', '2026-12-18T10:00:00Z'),
      COMMIT('alice', '2026-12-18T12:00:00Z'),
      COMMIT('bob', '2026-12-18T11:00:00Z'),
    ]),
    'repos/acme/api/pulls': JSON.stringify([{ user: { login: 'alice' }, created_at: '2026-12-18T09:00:00Z', updated_at: '2026-12-18T09:00:00Z' }]),
    'repos/acme/api/issues': '[]',
  };
  return (cmd, args) => {
    if (cmd !== 'gh') throw new Error(`unexpected command ${cmd}`);
    if (args[0] === 'repo') return ok(routes['repo list acme']);
    const endpoint = args.find((arg) => arg.startsWith('repos/')) ?? '';
    const path = endpoint.split('?')[0];
    if (!(path in routes)) return { status: 1, stdout: '', stderr: `HTTP 404: ${endpoint}` };
    return ok(routes[path]);
  };
}

/** Same scope, but the gh calls fail: the run must leave the previous report in place. */
function failingGh(): IntakeRunner {
  return () => ({ status: 1, stdout: '', stderr: 'HTTP 502: bad gateway' });
}

describe('defaultDiscordToken', () => {
  it('takes the token from OMC_DISCORD_NOTIFIER_BOT_TOKEN when there is no channel for a profile', () => {
    vi.stubEnv('OMC_DISCORD_NOTIFIER_BOT_TOKEN', 'env-only-token');
    vi.stubEnv('OMC_DISCORD_NOTIFIER_CHANNEL', '');
    try {
      expect(defaultDiscordToken()).toBe('env-only-token');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('omc team-report', () => {
  let dir: string;
  let storePath: string;
  let logged: string[];
  let written: string[];
  let runner: IntakeRunner;
  let discordToken: string | undefined;
  let fetchImpl: ReturnType<typeof twoPageChannel>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-team-report-'));
    storePath = join(dir, 'reports.sqlite');
    logged = [];
    written = [];
    runner = healthyGh();
    discordToken = DISCORD_TOKEN;
    fetchImpl = twoPageChannel();
    process.exitCode = 0;
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
    process.exitCode = 0;
  });

  async function run(args: string[]): Promise<number> {
    process.exitCode = 0;
    const command = teamReportCommand({
      storePath: () => storePath,
      runner: (...a) => runner(...a),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      discordToken: () => discordToken,
      missionBoard: () => ({ missions: [] }),
      now: () => NOW,
    });
    await command.parseAsync(args, { from: 'user' });
    const code = Number(process.exitCode ?? 0);
    process.exitCode = 0;
    return code;
  }

  it('generate --period day --json counts 2 people and 1 PR', async () => {
    const code = await run(['generate', '--period', 'day', '--org', 'acme', '--json']);
    expect(code).toBe(0);
    const report = JSON.parse(logged.join('\n')) as {
      id: number;
      people: Array<{ person: string; commits: number }>;
      totals: { prs: number };
    };
    expect(report.id).toBe(1);
    expect(report.people.map((p) => [p.person, p.commits])).toEqual([['alice', 2], ['bob', 1]]);
    expect(report.totals.prs).toBe(1);
  });

  it('list shows one stored report after one generate', async () => {
    await run(['generate', '--period', 'day', '--org', 'acme']);
    logged = [];
    await run(['list']);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('day');
  });

  it('a failing collection exits 1 and keeps the previous report readable', async () => {
    expect(await run(['generate', '--period', 'day', '--org', 'acme'])).toBe(0);
    runner = failingGh();
    expect(await run(['generate', '--period', 'day', '--org', 'acme'])).toBe(1);
    expect(logged.join('\n')).toContain('gh repo failed');

    written = [];
    expect(await run(['show', '1'])).toBe(0);
    expect(written.join('')).toContain('# Team report 1 (day)');
    logged = [];
    await run(['list']);
    expect(logged).toHaveLength(1);
  });

  it('generate --discord-channel counts the channel messages and stores no text by default', async () => {
    expect(await run(['generate', '--period', 'day', '--org', 'acme', '--discord-channel', DISCORD_CHANNEL, '--json'])).toBe(0);
    const report = JSON.parse(logged.join('\n')) as {
      totals: { messages: number };
      discord: { channelId: string; messages: number; texts?: unknown };
      people: Array<{ person: string; messages: number }>;
    };
    expect(report.discord.channelId).toBe(DISCORD_CHANNEL);
    expect(report.discord.messages).toBe(150);
    expect(report.totals.messages).toBe(150);
    expect(report.discord.texts).toBeUndefined();
    expect(report.people.find((p) => p.person === 'alice')?.messages).toBe(75);
  });

  it('generate --include-text stores message text; it needs a channel', async () => {
    expect(await run(['generate', '--period', 'day', '--org', 'acme', '--discord-channel', DISCORD_CHANNEL, '--include-text', '--json'])).toBe(0);
    const report = JSON.parse(logged.join('\n')) as { discord: { texts: Array<{ content: string }> } };
    expect(report.discord.texts[0].content).toBe('message 1');
    logged = [];
    expect(await run(['generate', '--period', 'day', '--org', 'acme', '--include-text'])).toBe(1);
    expect(logged.join('\n')).toContain('--include-text needs --discord-channel');
  });

  it('generate with a channel but no notification token fails and stores nothing', async () => {
    discordToken = undefined;
    expect(await run(['generate', '--period', 'day', '--org', 'acme', '--discord-channel', DISCORD_CHANNEL])).toBe(1);
    expect(logged.join('\n')).toContain('no discord-bot token');
    logged = [];
    await run(['list']);
    expect(logged).toEqual(['no team reports stored']);
  });

  it('refuses a scope without --org or --repo, and an unknown period', async () => {
    expect(await run(['generate', '--period', 'day'])).toBe(1);
    expect(logged.join('\n')).toContain('give at least one --org or --repo');
    logged = [];
    expect(await run(['generate', '--period', 'year', '--org', 'acme'])).toBe(1);
    expect(logged.join('\n')).toContain('unknown period "year"');
  });

  it('summarize puts the text above the counts; a report without one shows the template only', async () => {
    await run(['generate', '--period', 'day', '--org', 'acme']);
    written = [];
    expect(await run(['show', '1'])).toBe(0);
    expect(written.join('')).not.toContain('## Summary');

    const file = join(dir, 'summary.md');
    writeFileSync(file, 'Alice shipped two commits.\n');
    expect(await run(['summarize', '1', '--text-file', file])).toBe(0);
    written = [];
    expect(await run(['show', '1'])).toBe(0);
    const out = written.join('');
    const at = out.indexOf('Alice shipped two commits.');
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(out.indexOf('## Totals'));
  });

  it('summarize keeps prose that names a bearer or a bot, and masks an Authorization value', async () => {
    await run(['generate', '--period', 'day', '--org', 'acme']);
    const file = join(dir, 'prose.md');
    writeFileSync(file, 'Bearer of bad news; the bot handled it.\nAuthorization: Bearer shortcred1\n');
    expect(await run(['summarize', '1', '--text-file', file])).toBe(0);
    written = [];
    expect(await run(['show', '1'])).toBe(0);
    const out = written.join('');
    expect(out).toContain('Bearer of bad news; the bot handled it.');
    expect(out).toContain('Authorization: Bearer ****');
    expect(out).not.toContain('shortcred1');
  });

  it('summarize refuses an unknown report id and an empty file', async () => {
    await run(['generate', '--period', 'day', '--org', 'acme']);
    const empty = join(dir, 'empty.md');
    writeFileSync(empty, '  \n');
    expect(await run(['summarize', '1', '--text-file', empty])).toBe(1);
    expect(logged.join('\n')).toContain('summary file is empty');
    logged = [];
    const file = join(dir, 'summary.md');
    writeFileSync(file, 'text');
    expect(await run(['summarize', '99', '--text-file', file])).toBe(1);
    expect(logged.join('\n')).toContain('no team report with id 99');
  });

  it('status reports the store path and the count', async () => {
    await run(['generate', '--period', 'day', '--org', 'acme']);
    logged = [];
    await run(['status']);
    expect(logged).toContain(`store: ${storePath}`);
    expect(logged).toContain('reports: 1');
  });
});

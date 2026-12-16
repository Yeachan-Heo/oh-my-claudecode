import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

it('routes both the webhook argument and the provider chooser to a usable built-in webhook', async () => {
  const skill = readFileSync(join(__dirname, '../../../skills/configure-notifications/SKILL.md'), 'utf8');
  const sections = skill.replace(/\r\n/g, '\n').split(/^## /m);
  const routing = sections.find(section => section.startsWith('Routing\n'))!;
  const direct = routing.match(/argument contains "webhook" .*?\*\*(.*?)\*\*/)?.[1];
  const chooser = routing.split('If no provider is specified, use AskUserQuestion:')[1];
  const selection = chooser.match(/^\d+\. \*\*(Webhook)\*\*/m)?.[1];
  expect(direct).toBe('Webhook');
  expect(selection).toBe(direct);

  const setup = sections.find(section => section.startsWith(`${direct}\n`))!;
  expect(setup).not.toContain('customIntegrations');
  const example = setup.match(/```json\s*([\s\S]*?)```/)![1];
  const { notifications } = JSON.parse(example);
  expect(notifications.webhook).toMatchObject({ enabled: true, url: expect.stringMatching(/^https:\/\//) });

  const dir = mkdtempSync(join(tmpdir(), 'omc-webhook-'));
  try {
    writeFileSync(join(dir, '.omc-config.json'), example);
    vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
    vi.stubEnv('OMC_WEBHOOK', '1');
    // The config module resolves its file path at import time.
    vi.resetModules();
    const { getNotificationConfig, getEnabledPlatforms } = await import('../../notifications/config.js');
    const config = getNotificationConfig();
    expect(config?.webhook).toEqual(notifications.webhook);
    expect(getEnabledPlatforms(config!, 'session-end')).toContain('webhook');
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
    rmSync(dir, { recursive: true, force: true });
  }
});

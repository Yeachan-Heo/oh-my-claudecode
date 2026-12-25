import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendDiscord, sendSlack, sendWebhook } from '../dispatcher.js';
import type { NotificationPayload } from '../types.js';

// Shaped like a GitHub personal access token. It must never leave the machine in clear text.
const SECRET = 'ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';

// The formatter puts the pane tail into `message` (formatter.ts appendTmuxTail), so the tail travels in every outgoing text.
function panelPayload(): NotificationPayload {
  const tail = `export GITHUB_TOKEN=${SECRET}\n$ npm test`;
  return {
    event: 'session-idle',
    sessionId: 'powiad-sess',
    message: `Session idle\n\n**Recent output:**\n\`\`\`\n${tail}\n\`\`\``,
    timestamp: '2026-12-25T10:00:00.000Z',
    projectPath: '/tmp/powiad',
    tmuxTail: tail,
    maxTailLines: 15,
  };
}

function stubFetch(): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function sentBodies(fetchMock: ReturnType<typeof vi.fn>): string {
  return fetchMock.mock.calls
    .map((call) => String((call[1] as RequestInit | undefined)?.body ?? ''))
    .join('\n');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('pane tail leaving the machine', () => {
  it('a generic webhook body does not carry the pane secret in clear text', async () => {
    const fetchMock = stubFetch();
    await sendWebhook({ enabled: true, url: 'https://hooks.example.com/omc' }, panelPayload());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBodies(fetchMock)).not.toContain(SECRET);
  });

  it('a Slack webhook body does not carry the pane secret in clear text', async () => {
    const fetchMock = stubFetch();
    await sendSlack(
      { enabled: true, webhookUrl: 'https://hooks.slack.com/services/T000/B000/XXXXXXXX' } as never,
      panelPayload(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBodies(fetchMock)).not.toContain(SECRET);
  });

  it('a Discord webhook body does not carry the pane secret in clear text', async () => {
    const fetchMock = stubFetch();
    await sendDiscord(
      { enabled: true, webhookUrl: 'https://discord.com/api/webhooks/1000/token-part' } as never,
      panelPayload(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBodies(fetchMock)).not.toContain(SECRET);
  });

  it('a generic webhook body masks every string of the ask-user-question prompts', async () => {
    const fetchMock = stubFetch();
    const payload = {
      ...panelPayload(),
      askUserQuestionPrompts: [
        {
          question: `Use ${SECRET} here?`,
          header: `Token ${SECRET}`,
          options: [{ label: SECRET, description: `key ${SECRET}` }],
          multiSelect: false,
        },
      ],
    } as unknown as NotificationPayload;
    await sendWebhook({ enabled: true, url: 'https://hooks.example.com/omc' }, payload);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentBodies(fetchMock)).not.toContain(SECRET);
  });
});

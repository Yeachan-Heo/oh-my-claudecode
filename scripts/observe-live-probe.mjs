/* global console, process, fetch, URL, Buffer */
// Owner probe for the chat observer (omc observe). It reads the live services once and prints a summary. It sends no
// message and writes no file, but the Photon check is a POST to the token endpoint, the same one the observer calls
// for its line tokens, and that call may issue a token. Run it by hand when the credentials are set:
//   PHOTON_PROJECT_ID=... PHOTON_PROJECT_SECRET=... OMC_OBSERVER_SLACK_TOKEN=xoxb-... \
//   OMC_OBSERVER_SLACK_CHANNELS=C0123ABCD,C0456EFGH node scripts/observe-live-probe.mjs
// Secrets are never printed: the output names the checks, the scopes, the channel flags and the last four digits of the
// line phone numbers.
// Each part runs only when its credentials are set.

const PHOTON_BASE = 'https://spectrum.photon.codes';
const SLACK_BASE = 'https://slack.com/api';

/** Keeps the last four digits of a phone number, as FEATURES.md does for the output of the observer. */
function maskPhone(number) {
  return String(number).replace(/\d(?=\d{4})/g, '*');
}

async function photonLines(projectId, projectSecret) {
  const basic = Buffer.from(`${projectId}:${projectSecret}`).toString('base64');
  const response = await fetch(`${PHOTON_BASE}/projects/${encodeURIComponent(projectId)}/imessage/tokens`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}` },
  });
  if (!response.ok) return `refused: HTTP ${response.status}`;
  const body = await response.json();
  const data = body?.data;
  if (!body?.succeed || !data) return 'refused: answer not understood';
  if (data.type === 'shared') return 'shared line: group chats cannot be observed';
  const ids = Object.keys(data.auth ?? {}).sort();
  if (ids.length === 0) return 'no dedicated line yet';
  return ids.map(id => `${maskPhone(data.numbers?.[id] ?? id)} (expires in ${data.expiresIn}s)`).join(', ');
}

async function slackCheck(token, channelIds) {
  const headers = { Authorization: `Bearer ${token}` };
  const auth = await fetch(`${SLACK_BASE}/auth.test`, { headers });
  const authBody = await auth.json();
  const scopes = auth.headers.get('x-oauth-scopes') ?? '(Slack did not list scopes)';
  const lines = [
    `token kind: ${token.startsWith('xoxb-') ? 'bot' : 'not a bot token'}`,
    `auth.test ok: ${authBody.ok === true}`,
    `enterprise install: ${authBody.is_enterprise_install === true}`,
    `scopes: ${scopes}`,
  ];
  for (const id of channelIds) {
    const url = new URL(`${SLACK_BASE}/conversations.info`);
    url.searchParams.set('channel', id);
    const info = await (await fetch(url, { headers })).json();
    if (info.ok !== true) {
      lines.push(`channel ${id}: ${info.error ?? 'not readable'}`);
      continue;
    }
    const channel = info.channel;
    lines.push(`channel ${id}: private=${channel.is_private === true} archived=${channel.is_archived === true} member=${channel.is_member === true} external=${channel.is_ext_shared === true}`);
  }
  return lines;
}

async function main() {
  const projectId = process.env.PHOTON_PROJECT_ID;
  const projectSecret = process.env.PHOTON_PROJECT_SECRET;
  const slackToken = process.env.OMC_OBSERVER_SLACK_TOKEN;
  const channelIds = (process.env.OMC_OBSERVER_SLACK_CHANNELS ?? '').split(',').map(id => id.trim()).filter(Boolean);
  let ran = false;
  if (projectId && projectSecret) {
    ran = true;
    console.log(`photon lines: ${await photonLines(projectId, projectSecret)}`);
  }
  if (slackToken) {
    ran = true;
    for (const line of await slackCheck(slackToken, channelIds)) console.log(`slack ${line}`);
  }
  if (!ran) console.log('nothing to check: set PHOTON_PROJECT_ID and PHOTON_PROJECT_SECRET, and/or OMC_OBSERVER_SLACK_TOKEN');
}

main().catch(error => {
  console.error(`probe failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

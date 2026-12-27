/* global process, fetch, setTimeout, AbortSignal, URLSearchParams, Buffer, console */
// Owner probe for the Twilio voice call path. It talks to the real Twilio REST API, so the owner runs it by hand with a
// real account; nothing in the test suite runs it.
//
//   OMC_TWILIO_AUTH_TOKEN=... node scripts/voice-call-probe.mjs --account-sid AC... --from +48... --to +48... --answer-url https://.../voice/twilio?callId=probe
//
// Without --place it only checks the environment and prints the request it would send. With --place it places one call to
// --to that fetches --answer-url, waits --hold-seconds, then hangs the call up. The token is read from the environment
// and is never printed.

const args = new Map();
for (let i = 2; i < process.argv.length; i += 1) {
  const name = process.argv[i];
  if (!name.startsWith('--')) continue;
  const next = process.argv[i + 1];
  if (name === '--place') {
    args.set('place', 'true');
  } else {
    args.set(name.slice(2), next ?? '');
    i += 1;
  }
}

const token = process.env.OMC_TWILIO_AUTH_TOKEN ?? '';
const accountSid = args.get('account-sid') ?? '';
const from = args.get('from') ?? '';
const to = args.get('to') ?? '';
const answerUrl = args.get('answer-url') ?? '';
const holdSeconds = Number(args.get('hold-seconds') ?? '20');

const problems = [];
if (token === '') problems.push('OMC_TWILIO_AUTH_TOKEN is not set');
if (!/^AC[0-9a-f]{32}$/.test(accountSid)) problems.push('--account-sid must be an Account SID (AC followed by 32 hex digits)');
if (!/^\+[1-9][0-9]{6,14}$/.test(from)) problems.push('--from must be an E.164 number');
if (!/^\+[1-9][0-9]{6,14}$/.test(to)) problems.push('--to must be an E.164 number');
if (!answerUrl.startsWith('https://')) problems.push('--answer-url must be https (a tunnel to the local receiver)');
if (problems.length > 0) {
  console.error(problems.map((problem) => `- ${problem}`).join('\n'));
  process.exit(2);
}

const base = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}`;
const credentials = Buffer.from(`${accountSid}:${token}`).toString('base64');

async function twilio(path, form) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Twilio answered HTTP ${response.status} to ${path}`);
  return response.json();
}

const placement = { To: to, From: from, Url: answerUrl, Method: 'POST' };

if (!args.has('place')) {
  console.log('Environment and arguments look right. The request that --place would send:');
  console.log(`POST ${base}/Calls.json`);
  console.log(`form fields: ${Object.keys(placement).join(', ')}`);
  console.log(`then after ${holdSeconds} s: POST ${base}/Calls/<sid>.json with Status=completed`);
  process.exit(0);
}

const call = await twilio('/Calls.json', placement);
console.log(`placed call ${call.sid} with status ${call.status}`);
await new Promise((resolve) => setTimeout(resolve, holdSeconds * 1000));
const ended = await twilio(`/Calls/${call.sid}.json`, { Status: 'completed' });
console.log(`hung up call ${ended.sid} with status ${ended.status}`);

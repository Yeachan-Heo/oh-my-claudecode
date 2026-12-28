/* global console, process */
// Owner probe for the meeting joins: opens a live Teams, Zoom or Slack huddle page in the browser profile of the
// meetings directory and prints the join result. Not run by CI and not needed by the tests. Run it after a build,
// with a person at the screen: the browser window stays open in the meeting, and the person handles any login,
// verification, passcode, CAPTCHA or admission that the result names.
//
// Usage: OMC_MEETINGS=1 node scripts/probe-meetings-live.mjs <teams|zoom|slack> <https-url> [guest-name]

import { join } from 'path';

const [provider, url, name = 'OMC probe'] = process.argv.slice(2);

function usage(message) {
  console.error(`probe-meetings-live: ${message}`);
  console.error('usage: OMC_MEETINGS=1 node scripts/probe-meetings-live.mjs <teams|zoom|slack> <https-url> [guest-name]');
  process.exitCode = 1;
}

if (process.env.OMC_MEETINGS !== '1') {
  usage('set OMC_MEETINGS=1');
} else if (!['teams', 'zoom', 'slack'].includes(provider)) {
  usage('provider must be teams, zoom or slack');
} else if (!url || !/^https:\/\//.test(url)) {
  usage('the meeting url must start with https://');
} else {
  const { openProfilePage } = await import(new URL('../dist/meetings/browser.js', import.meta.url).href);
  const { joinAsGuest } = await import(new URL('../dist/meetings/guest-join.js', import.meta.url).href);
  const { joinSlackHuddle } = await import(new URL('../dist/meetings/slack-huddle.js', import.meta.url).href);
  const { meetingsDir } = await import(new URL('../dist/meetings/transcript.js', import.meta.url).href);
  const page = await openProfilePage(join(meetingsDir(), 'browser-profile', provider));
  const result =
    provider === 'slack'
      ? await joinSlackHuddle(page, url)
      : await joinAsGuest(page, provider, { url, name, mic: 'off' });
  console.log(JSON.stringify(result));
}

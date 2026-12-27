/* global console, process, setTimeout */
// Owner probe for the Discord voice channel: joins one voice channel with the bot, waits for the followed user to
// speak, then leaves and prints the transcript lines of this run. Each join writes its own transcript, so the lines
// printed here were written by this run only. Not run by CI and not needed by the tests. Run it after a build, in a
// voice channel with a person who speaks. The bot needs the Connect and Speak permissions in that channel, and the
// speech recognizer must be configured with OMC_VOICE_STT_CMD or OMC_VOICE_STT_URL.
//
// Usage: OMC_MEETINGS=1 OMC_DISCORD_VOICE=1 DISCORD_BOT_TOKEN=<token> OMC_VOICE_STT_URL=<url> \
//          node scripts/probe-discord-voice-live.mjs <guild-id> <channel-id> <followed-user-id> [seconds]

const [guildId, channelId, followedUserId, seconds = '60'] = process.argv.slice(2);

function usage(message) {
  console.error(`probe-discord-voice-live: ${message}`);
  console.error(
    'usage: OMC_MEETINGS=1 OMC_DISCORD_VOICE=1 DISCORD_BOT_TOKEN=<token> (OMC_VOICE_STT_CMD=<command> or OMC_VOICE_STT_URL=<url>) node scripts/probe-discord-voice-live.mjs <guild-id> <channel-id> <followed-user-id> [seconds]',
  );
  process.exitCode = 1;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.env.OMC_MEETINGS !== '1' || process.env.OMC_DISCORD_VOICE !== '1') {
  usage('set OMC_MEETINGS=1 and OMC_DISCORD_VOICE=1');
} else if (!process.env.DISCORD_BOT_TOKEN) {
  usage('set DISCORD_BOT_TOKEN');
} else if (!process.env.OMC_VOICE_STT_CMD && !process.env.OMC_VOICE_STT_URL) {
  usage('set OMC_VOICE_STT_CMD or OMC_VOICE_STT_URL, or the utterances are not recognised');
} else if (!guildId || !channelId || !followedUserId) {
  usage('the guild, channel and followed user ids are required');
} else {
  const { startDiscordVoice, productionDeps } = await import(new URL('../dist/meetings/discord-voice.js', import.meta.url).href);
  const { readUtterances, meetingsDir } = await import(new URL('../dist/meetings/transcript.js', import.meta.url).href);
  const session = await startDiscordVoice(
    {
      token: process.env.DISCORD_BOT_TOKEN,
      autoJoin: false,
      followUsers: [followedUserId],
      allowedChannels: [channelId],
      authorizedUserIds: [],
      mode: 'stt',
    },
    productionDeps(),
  );
  if (!session) {
    usage('the switch is off');
  } else {
    // The gateway sends READY a few seconds after connect; joins are refused until then.
    let result = await session.joinChannel(guildId, channelId);
    for (let attempt = 0; attempt < 15 && result.status === 'refused' && result.reason === 'gateway-not-ready'; attempt += 1) {
      await sleep(2000);
      result = await session.joinChannel(guildId, channelId);
    }
    console.log(JSON.stringify(result));
    if (result.status !== 'joined') {
      session.stop();
      process.exitCode = 1;
    } else {
      // Read the id before stop(): stop() ends the connection that holds it.
      const meetingId = session.meetingId(guildId) ?? '';
      await sleep(Number(seconds) * 1000);
      session.stop();
      console.log(`transcript: ${meetingsDir()}/${meetingId}.jsonl`);
      console.log(JSON.stringify(readUtterances(meetingId)));
    }
  }
}

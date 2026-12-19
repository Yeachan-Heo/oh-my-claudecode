/* global console, process, setTimeout */
// Owner probe for the Discord voice channel: joins one voice channel with the bot, waits for the followed user to
// speak, then leaves and prints the transcript lines it wrote. Not run by CI and not needed by the tests. Run it after
// a build, in a voice channel with a person who speaks. The bot needs the Connect and Speak permissions in that channel.
//
// Usage: OMC_MEETINGS=1 OMC_DISCORD_VOICE=1 DISCORD_BOT_TOKEN=<token> \
//          node scripts/probe-discord-voice-live.mjs <guild-id> <channel-id> <followed-user-id> [seconds]

const [guildId, channelId, followedUserId, seconds = '60'] = process.argv.slice(2);

function usage(message) {
  console.error(`probe-discord-voice-live: ${message}`);
  console.error(
    'usage: OMC_MEETINGS=1 OMC_DISCORD_VOICE=1 DISCORD_BOT_TOKEN=<token> node scripts/probe-discord-voice-live.mjs <guild-id> <channel-id> <followed-user-id> [seconds]',
  );
  process.exitCode = 1;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (process.env.OMC_MEETINGS !== '1' || process.env.OMC_DISCORD_VOICE !== '1') {
  usage('set OMC_MEETINGS=1 and OMC_DISCORD_VOICE=1');
} else if (!process.env.DISCORD_BOT_TOKEN) {
  usage('set DISCORD_BOT_TOKEN');
} else if (!guildId || !channelId || !followedUserId) {
  usage('the guild, channel and followed user ids are required');
} else {
  const { startDiscordVoice, productionDeps } = await import('../dist/meetings/discord-voice.js');
  const { readUtterances, meetingsDir } = await import('../dist/meetings/transcript.js');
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
    await sleep(Number(seconds) * 1000);
    session.stop();
    console.log(`transcript: ${meetingsDir()}/discord-${channelId}.jsonl`);
    console.log(JSON.stringify(readUtterances(`discord-${channelId}`)));
  }
}

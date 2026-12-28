import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { checkSlackSource, SlackError } from './slack.js';
/**
 * `omc observe slack add`: a channel is read only after its members are told. The command prints the notice to post;
 * a source is saved only when the caller confirms with --members-notified, and then only a SHA-256 of the notice is
 * stored, never its text.
 */
const MAX_CHANNELS = 50;
const MAX_BACKFILL_DAYS = 365;
export function slackNotice(input) {
    const reach = input.backfillDays === 0
        ? 'Messages and threads started from now on are read, with their replies'
        : `Messages and threads started from ${input.backfillDays} days before today on are read, with their replies`;
    return [
        `OMC now reads the public messages of the Slack channels of "${input.name}" that its app is invited to. ${reach},`,
        `so that people with access to "${input.name}" in OMC can search and cite them. A language model reads them to write`,
        'notes on decisions, commitments and requests. OMC reads a channel only while the app is in it, and never reads private',
        'channels or direct messages.',
    ].join(' ');
}
export function readSlackSources(file) {
    if (!existsSync(file))
        return [];
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed.sources ?? [];
}
export function readSlackProgress(file, name, addedAt) {
    if (!existsSync(file))
        return {};
    const record = JSON.parse(readFileSync(file, 'utf8')).sources?.[name];
    return record && record.addedAt === addedAt ? record.channels : {};
}
/** Writes through a temporary file and a rename: a crash leaves the old file or the new one, never a cut one. */
function writeFileAtomic(file, content) {
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, content, { mode: 0o600 });
    renameSync(temp, file);
}
export function writeSlackProgress(file, name, addedAt, progress) {
    const sources = existsSync(file)
        ? JSON.parse(readFileSync(file, 'utf8')).sources ?? {}
        : {};
    sources[name] = { addedAt, channels: progress };
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, `${JSON.stringify({ sources }, null, 2)}\n`);
}
function describeRefusal(error) {
    const detail = Object.keys(error.detail).length > 0 ? ` ${JSON.stringify(error.detail)}` : '';
    return `Slack refused the source: ${error.reason}${detail}`;
}
/** Returns the exit code: 0 when the notice is printed for a dry run or the source is saved, 1 otherwise. */
export async function runSlackAdd(input) {
    if (!input.name.trim()) {
        input.error('The source needs a name (--name).');
        return 1;
    }
    if (input.channelIds.length < 1 || input.channelIds.length > MAX_CHANNELS) {
        input.error(`A source holds 1 to ${MAX_CHANNELS} channels; got ${input.channelIds.length}.`);
        return 1;
    }
    if (!Number.isInteger(input.backfillDays) || input.backfillDays < 0 || input.backfillDays > MAX_BACKFILL_DAYS) {
        input.error(`--backfill-days takes a whole number from 0 to ${MAX_BACKFILL_DAYS}.`);
        return 1;
    }
    if (!input.token) {
        input.error('Set OMC_OBSERVER_SLACK_TOKEN to the bot token (xoxb-...).');
        return 1;
    }
    let channels;
    try {
        ({ channels } = await checkSlackSource({ token: input.token, channelIds: input.channelIds, fetch: input.fetch }));
    }
    catch (error) {
        if (!(error instanceof SlackError))
            throw error;
        input.error(describeRefusal(error));
        return 1;
    }
    const notice = slackNotice({ name: input.name, backfillDays: input.backfillDays });
    if (input.dryRun) {
        input.log(notice);
        input.log(`Channels: ${channels.map(channel => `#${channel.name}`).join(', ')}.`);
        return 0;
    }
    if (!input.membersNotified) {
        input.log(notice);
        input.error('Post the notice in each channel, then run the command again with --members-notified.');
        return 1;
    }
    const sources = readSlackSources(input.sourcesFile).filter(source => source.name !== input.name);
    sources.push({
        name: input.name,
        channels,
        backfillDays: input.backfillDays,
        addedAt: new Date(input.now()).toISOString(),
        noticeSha256: createHash('sha256').update(notice).digest('hex'),
        membersNotified: true,
    });
    mkdirSync(dirname(input.sourcesFile), { recursive: true });
    writeFileSync(input.sourcesFile, `${JSON.stringify({ sources }, null, 2)}\n`, { mode: 0o600 });
    input.log(`Saved the source "${input.name}" with ${channels.length} channel(s).`);
    return 0;
}

import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { getOmcRoot, resolveSessionStateAnchor } from '../../lib/worktree-paths.js';
import { ChatObserver, replayEvents, runSource } from '../../features/chat-observer/observer.js';
import { windowOptionsFromEnv } from '../../features/chat-observer/constants.js';
import { loadContacts, type Contacts } from '../../features/chat-observer/contacts.js';
import { ChatRegistry } from '../../features/chat-observer/projects.js';
import { wikiHandler } from '../../features/chat-observer/ingest.js';
import { extractNotes } from '../../features/chat-observer/extract.js';
import { renderWindow } from '../../features/chat-observer/render.js';
import { readReplayFile } from '../../features/chat-observer/sources/replay.js';
import { ImessageSource, loadPhotonSdk, type PhotonLineConfig } from '../../features/chat-observer/sources/imessage.js';
import { dedicatedLines } from '../../features/chat-observer/sources/imessage-cloud.js';
import { imessageConfigPath, readImessageConfig, runImessageSetup } from '../../features/chat-observer/sources/imessage-setup.js';
import { checkSlackSource, SlackSource, SLACK_POLL_MS, windowStartOf } from '../../features/chat-observer/sources/slack.js';
import { readSlackProgress, readSlackSources, runSlackAdd, slackNotice, writeSlackProgress } from '../../features/chat-observer/sources/slack-add.js';
import type { ChatWindow } from '../../features/chat-observer/windows.js';

/** The chat observer is off unless OMC_OBSERVER is exactly 1. */
export function observerEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_OBSERVER === '1';
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

interface ObserveOptions {
  replay?: string;
  source?: string;
  slackSource?: string;
  dryRun?: boolean;
  root: string;
  includeDirect?: boolean;
  chat: string[];
}

function fail(message: string, code: number): void {
  console.error(`Error: ${message}`);
  process.exitCode = code;
}

function logLine(message: string): void {
  console.error(message);
}

/** Prints one window for a dry run: no model call and no wiki write. */
function printWindow(window: ChatWindow, contacts: Contacts): void {
  console.log(`--- ${window.chatName}${window.thread ? ' (thread)' : ''}, conversation ${window.conversation}, ${window.lines.length} lines`);
  console.log(renderWindow(window, contacts));
}

interface Paths {
  contacts: Contacts;
  registry: ChatRegistry;
}

function pathsFor(root: string): Paths {
  const stateRoot = getOmcRoot(root);
  return {
    contacts: loadContacts(join(stateRoot, 'observer', 'contacts.json')),
    registry: new ChatRegistry(join(stateRoot, 'observer', 'chats.json')),
  };
}

async function runReplay(options: ObserveOptions & { replay: string }): Promise<void> {
  const { contacts, registry } = pathsFor(options.root);
  const handle = options.dryRun
    ? async (window: ChatWindow) => printWindow(window, contacts)
    : wikiHandler({ root: options.root, sourceId: 'replay', registry, contacts, extract: window => extractNotes(window, contacts), log: logLine });
  const observer = new ChatObserver({
    sourceId: 'replay',
    windows: windowOptionsFromEnv(),
    includeDirect: options.includeDirect ?? false,
    onlyChats: options.chat,
    handle,
    log: logLine,
    replay: true,
  });
  await replayEvents(readReplayFile(options.replay), observer);
  // A window the model never wrote is a failed replay, not a success with an empty wiki.
  if (observer.abandoned > 0) {
    fail(`${observer.abandoned} window(s) were not written; see the log above.`, 1);
  }
}

async function runImessage(options: ObserveOptions): Promise<void> {
  const configPath = imessageConfigPath();
  const config = readImessageConfig(configPath);
  if (!config) throw new Error('No iMessage connection is saved. Run: omc observe setup imessage');
  const { projectId, projectSecret, address, token } = config;
  let lines: PhotonLineConfig[] | (() => Promise<PhotonLineConfig[]>);
  if (projectId && projectSecret) {
    // Read again after a dropped stream, so the tokens are fresh.
    lines = () => dedicatedLines({ projectId, projectSecret });
  } else if (address && token) {
    lines = [{ address, token }];
  } else {
    throw new Error('The saved iMessage connection is incomplete. Run: omc observe setup imessage');
  }
  const sdk = await loadPhotonSdk(dirname(configPath));
  const { contacts, registry } = pathsFor(options.root);
  const includeDirect = options.includeDirect ?? false;
  const source = new ImessageSource({ sdk, lines, includeDirect, log: logLine });
  const observer = new ChatObserver({
    sourceId: 'imessage',
    windows: windowOptionsFromEnv(),
    includeDirect,
    onlyChats: options.chat,
    handle: wikiHandler({ root: options.root, sourceId: 'imessage', registry, contacts, extract: window => extractNotes(window, contacts), log: logLine }),
    log: logLine,
  });
  await runSource(source, observer);
}

function slackSourcesFile(root: string): string {
  return join(getOmcRoot(root), 'observer', 'slack.json');
}

/** The progress of the saved Slack sources, kept beside slack.json. */
function slackProgressFile(root: string): string {
  return join(getOmcRoot(root), 'observer', 'slack-progress.json');
}

/** Listens to the public channels of one saved Slack source, after the token and the channels are checked again. */
async function runSlack(options: ObserveOptions & { slackSource: string }): Promise<void> {
  const token = process.env.OMC_OBSERVER_SLACK_TOKEN;
  if (!token) throw new Error('Set OMC_OBSERVER_SLACK_TOKEN to the bot token (xoxb-...).');
  const record = readSlackSources(slackSourcesFile(options.root)).find(source => source.name === options.slackSource);
  if (!record) throw new Error(`No Slack source named "${options.slackSource}". Add one with: omc observe slack add --name ...`);
  // The saved record must show the members were told, and its notice must be the one whose hash was saved.
  if (record.membersNotified !== true) throw new Error(`The Slack source "${options.slackSource}" was saved without --members-notified.`);
  const noticeSha256 = createHash('sha256').update(slackNotice({ name: record.name, backfillDays: record.backfillDays })).digest('hex');
  if (noticeSha256 !== record.noticeSha256) throw new Error(`The Slack source "${options.slackSource}" does not match its saved notice.`);
  const addedAt = Date.parse(record.addedAt);
  if (!Number.isFinite(addedAt)) throw new Error(`The Slack source "${options.slackSource}" has no valid addedAt time.`);
  await checkSlackSource({ token, channelIds: record.channels.map(channel => channel.id) });
  const { contacts, registry } = pathsFor(options.root);
  const progressFile = slackProgressFile(options.root);
  const source = new SlackSource({
    token,
    channels: record.channels,
    windowStart: windowStartOf(addedAt, record.backfillDays),
    pollMs: SLACK_POLL_MS,
    progress: readSlackProgress(progressFile, record.name, record.addedAt),
    saveProgress: progress => writeSlackProgress(progressFile, record.name, record.addedAt, progress),
    log: logLine,
  });
  const observer = new ChatObserver({
    sourceId: 'slack',
    windows: windowOptionsFromEnv(),
    includeDirect: false,
    onlyChats: options.chat,
    handle: wikiHandler({ root: options.root, sourceId: 'slack', registry, contacts, extract: window => extractNotes(window, contacts), log: logLine }),
    log: logLine,
  });
  // The backfill is handed over without the live queue limit; a window counts as read only once the wiki stored it.
  await runSource(source, observer, { replay: true, onStored: window => source.markStored(window) });
}

function requireSwitch(): boolean {
  if (observerEnabled(process.env)) return true;
  fail('omc observe needs OMC_OBSERVER=1 (the chat observer is off by default).', 2);
  return false;
}

/**
 * `omc observe`: reads chat groups and writes what they decided into the wiki of the project. Every command needs
 * OMC_OBSERVER=1.
 *
 *   omc observe --replay <file.jsonl> [--dry-run] [--include-direct] [--chat <id>]...
 *   omc observe --source imessage [--include-direct] [--chat <id>]...
 *   omc observe setup imessage [--project-id <id>] [--address <address>]
 *
 * Secrets are read from the environment only: PHOTON_PROJECT_SECRET, PHOTON_IMESSAGE_TOKEN.
 */
export function observeCommand(): Command {
  const command = new Command('observe');
  // Options after `slack add` belong to that subcommand; the parent's --dry-run and --root must not take them.
  command.enablePositionalOptions();
  command.description('Turn chat groups into wiki notes (off unless OMC_OBSERVER=1)');
  command
    .option('--replay <file>', 'replay a JSONL file of chat events instead of a live source')
    .option('--source <name>', 'live source: imessage or slack')
    .option('--slack-source <name>', 'with --source slack: the saved Slack source to read')
    .option('--dry-run', 'with --replay: print the windows without calling the model or writing the wiki')
    .option('--root <dir>', 'project whose wiki receives the notes', process.cwd())
    .option('--include-direct', 'keep one-to-one chats too')
    .option('--chat <id>', 'keep only this chat (repeatable)', collect, [])
    .action(async (options: ObserveOptions) => {
      if (!requireSwitch()) return;
      if (options.dryRun && !options.replay) {
        fail('--dry-run works only with --replay: a live source is not printed.', 2);
        return;
      }
      try {
        // The state of a repository lives at its root, so a run from a subdirectory writes there and creates no .omc of its own.
        const root = resolveSessionStateAnchor(options.root);
        if (options.replay) {
          await runReplay({ ...options, root, replay: options.replay });
        } else if (options.source === 'imessage') {
          await runImessage({ ...options, root });
        } else if (options.source === 'slack' && options.slackSource) {
          await runSlack({ ...options, root, slackSource: options.slackSource });
        } else {
          fail('pass --replay <file.jsonl>, --source imessage, or --source slack --slack-source <name>.', 2);
        }
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error), 1);
      }
    });

  const setup = new Command('setup').description('Save the connection of a live source (off unless OMC_OBSERVER=1)');
  setup
    .command('imessage')
    .description('Check the Photon SDK and the credentials in the environment, then save the connection')
    .option('--project-id <id>', 'Photon project id (the secret comes from PHOTON_PROJECT_SECRET)')
    .option('--address <address>', 'line server address (the token comes from PHOTON_IMESSAGE_TOKEN)')
    .action(async (options: { projectId?: string; address?: string }) => {
      if (!requireSwitch()) return;
      const configPath = imessageConfigPath();
      const result = await runImessageSetup({
        env: process.env,
        flags: options,
        configPath,
        loadSdk: () => loadPhotonSdk(dirname(configPath)),
        log: logLine,
        error: logLine,
      });
      process.exitCode = result.code;
    });
  command.addCommand(setup);

  const slack = new Command('slack').description('Slack channel sources (off unless OMC_OBSERVER=1)');
  slack
    .command('add')
    .description('Check the token and channels, print the notice; save the source with --members-notified')
    .requiredOption('--name <name>', 'name of the source')
    .option('--channel <id>', 'Slack channel id (repeatable, 1 to 50)', collect, [])
    .option('--backfill-days <days>', 'days of threads read back from before the add (0 to 365)', '30')
    .option('--dry-run', 'print the notice and check the channels; save nothing')
    .option('--members-notified', 'confirm that the notice was posted in each channel')
    .option('--root <dir>', 'project whose state holds the source', process.cwd())
    .action(async (options: { name: string; channel: string[]; backfillDays: string; dryRun?: boolean; membersNotified?: boolean; root: string }, command: Command) => {
      if (!requireSwitch()) return;
      // --dry-run or --root given before `slack` belong to the parent, which does not pass them on: refuse, do not save without them.
      const parent = command.parent?.parent;
      if (parent?.opts().dryRun === true || parent?.getOptionValueSource('root') === 'cli') {
        fail('pass --dry-run and --root after `slack add`: the parent command does not pass them on.', 2);
        return;
      }
      const root = resolveSessionStateAnchor(options.root);
      process.exitCode = await runSlackAdd({
        name: options.name,
        channelIds: options.channel,
        backfillDays: Number(options.backfillDays),
        dryRun: options.dryRun ?? false,
        membersNotified: options.membersNotified ?? false,
        token: process.env.OMC_OBSERVER_SLACK_TOKEN,
        sourcesFile: slackSourcesFile(root),
        now: Date.now,
        log: logLine,
        error: logLine,
      });
    });
  command.addCommand(slack);
  return command;
}

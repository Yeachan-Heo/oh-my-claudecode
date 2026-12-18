import { dirname, join } from 'node:path';
import { Command } from 'commander';
import { getOmcRoot } from '../../lib/worktree-paths.js';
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
    : wikiHandler({ root: options.root, sourceId: 'replay', registry, contacts, extract: window => extractNotes(window, contacts) });
  const observer = new ChatObserver({
    sourceId: 'replay',
    windows: windowOptionsFromEnv(),
    includeDirect: options.includeDirect ?? false,
    onlyChats: options.chat,
    handle,
    log: logLine,
  });
  await replayEvents(readReplayFile(options.replay), observer);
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
    handle: wikiHandler({ root: options.root, sourceId: 'imessage', registry, contacts, extract: window => extractNotes(window, contacts) }),
    log: logLine,
  });
  await runSource(source, observer);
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
  command.description('Turn chat groups into wiki notes (off unless OMC_OBSERVER=1)');
  command
    .option('--replay <file>', 'replay a JSONL file of chat events instead of a live source')
    .option('--source <name>', 'live source: imessage')
    .option('--dry-run', 'with --replay: print the windows without calling the model or writing the wiki')
    .option('--root <dir>', 'project whose wiki receives the notes', process.cwd())
    .option('--include-direct', 'keep one-to-one chats too')
    .option('--chat <id>', 'keep only this chat (repeatable)', collect, [])
    .action(async (options: ObserveOptions) => {
      if (!requireSwitch()) return;
      try {
        if (options.replay) {
          await runReplay({ ...options, replay: options.replay });
        } else if (options.source === 'imessage') {
          await runImessage(options);
        } else {
          fail('pass --replay <file.jsonl> or --source imessage.', 2);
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
  return command;
}

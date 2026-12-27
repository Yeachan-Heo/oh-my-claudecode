/**
 * `omc channels` command group: chat channels that run outside the reply listener.
 * `github` answers GitHub mentions, review requests and assignments; see notifications/platforms/github.ts.
 */

import { execFileSync } from 'child_process';
import { Command } from 'commander';
import { DEFAULT_ALLOWED_TOOLS, TOOL_NAME } from '../../notifications/headless-runner.js';
import { pollGithubOnce, runGithubChannel, type GithubChannelOptions } from '../../notifications/platforms/github.js';
import { getGlobalOmcStateRoot } from '../../utils/paths.js';

/** A GitHub login: alphanumerics and single hyphens, at most 39 characters. */
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

interface GithubCommandOptions {
  bot: string;
  allow: string;
  allowedTools: string;
  interval: string;
  once?: boolean;
}

function splitList(value: string): string[] {
  return value.split(',').map((item) => item.trim()).filter((item) => item !== '');
}

export function channelsCommand(): Command {
  const channels = new Command('channels');
  channels.description('Chat channels that run outside the reply listener');

  channels
    .command('github')
    .description('Answer GitHub mentions, review requests and assignments with one headless Claude run per route. A run starts in the directory the command is started from, and Read, Grep and Glob read that directory: start it in the repository directory, not in your home directory')
    .requiredOption('--bot <login>', 'GitHub login the bot answers to; a request names it as @<login>')
    .option('--allow <logins>', 'comma-separated logins whose requests are answered (default: none)', '')
    .option('--allowed-tools <list>', 'comma-separated tool names a run may use without asking; Read, Grep and Glob read only the directory the command starts in', DEFAULT_ALLOWED_TOOLS.join(','))
    .option('--interval <seconds>', 'seconds between polls', '60')
    .option('--once', 'poll once, print the decisions as JSON and exit')
    .action((options: GithubCommandOptions) => runGithub(options));

  return channels;
}

/** The login `gh` is signed in as. The channel answers as that account, so it must be the --bot account. */
function ghLogin(ghCommand: string): string {
  const user = JSON.parse(execFileSync(ghCommand, ['api', 'user'], { encoding: 'utf8', timeout: 60_000 })) as { login?: unknown };
  if (typeof user.login !== 'string') throw new Error('gh api user returned no login');
  return user.login;
}

async function runGithub(options: GithubCommandOptions): Promise<void> {
  const fail = (message: string): void => {
    console.error(message);
    process.exitCode = 1;
  };

  if (process.env.OMC_CHANNEL_GITHUB !== '1') {
    fail('omc channels github is off. Set OMC_CHANNEL_GITHUB=1 to enable it.');
    return;
  }
  if (!GITHUB_LOGIN.test(options.bot)) {
    fail(`--bot must be a GitHub login, got ${JSON.stringify(options.bot)}`);
    return;
  }
  const allowed = splitList(options.allow);
  const badLogin = allowed.find((login) => !GITHUB_LOGIN.test(login));
  if (badLogin !== undefined) {
    fail(`--allow lists a value that is not a GitHub login: ${JSON.stringify(badLogin)}`);
    return;
  }
  const tools = splitList(options.allowedTools);
  if (tools.length === 0) {
    fail('--allowed-tools needs at least one tool');
    return;
  }
  const badTool = tools.find((tool) => !TOOL_NAME.test(tool));
  if (badTool !== undefined) {
    fail(`--allowed-tools takes tool names, not patterns: ${JSON.stringify(badTool)}`);
    return;
  }
  const seconds = Number(options.interval);
  if (!Number.isInteger(seconds) || seconds < 1) {
    fail('--interval must be a whole number of seconds, at least 1');
    return;
  }

  const channel: GithubChannelOptions = {
    botLogin: options.bot,
    allowedLogins: allowed,
    stateRoot: getGlobalOmcStateRoot(),
    cwd: process.cwd(),
    claudeCommand: 'claude',
    ghCommand: 'gh',
    allowedTools: tools,
  };

  try {
    const login = ghLogin(channel.ghCommand);
    if (login.toLowerCase() !== options.bot.toLowerCase()) {
      fail(`gh is logged in as ${JSON.stringify(login)}, not as --bot ${JSON.stringify(options.bot)}: log gh in as the bot account`);
      return;
    }
    if (options.once) {
      console.log(JSON.stringify(await pollGithubOnce(channel), null, 2));
      return;
    }
    const stop = new AbortController();
    const abort = (): void => stop.abort();
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    await runGithubChannel(channel, seconds * 1000, stop.signal, (line) => console.log(line));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

#!/usr/bin/env node
// Account command of the provider pool: lists the accounts and the pins, pins and unpins a session or every session (global), clears the benches of
// an account, prints the account a session would get next, and adds or removes an account of a profile.
// A slash command runs this from inside a session, so its output goes into the model's context. Output from a session
// carries ids, types, states, reset times and reasons only: no labels, no key paths, no tokens. Labels print with --labels,
// and only in a terminal.
// add and remove need a terminal. From a session (CLAUDE_CODE_SESSION_ID set) they exit 2 and print the command to run in
// a separate terminal. There, add prints one command that reads the token without echo into a 0600 file and then adds the
// account, so the token never passes through an argument or the output.
// Selector: the session of CLAUDE_CODE_SESSION_ID inside a session, --session <id> in a terminal. A session takes no --session.
// enable and disable change the settings copy of a session that the launcher started: they add the account keys and the guard hook to it or remove
// them. The copy holds the client token, so only a copy under the accounts settings directory is accepted; its path is printed (the resume command
// names it), its content never is.
'use strict';
const { existsSync, readFileSync, realpathSync } = require('node:fs');
const { basename, dirname, join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { EXIT } = require('./lib/vocab.cjs');
const { mask } = require('./lib/redact.cjs');
const { ProfileError, accountsOf, loadProfile, statePath } = require('./lib/profile.cjs');
const accounts = require('./lib/accounts.cjs');
const credits = require('./lib/kiro-credits.cjs');
const { AccountsError, withAccountsLock } = accounts;
const edit = require('./lib/accounts-edit.cjs');
const settingsLib = require('./lib/settings.cjs');
const { proxyDir, readClient } = require('./lib/proxy-state.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');
const { loadUserSwitches } = require('./lib/user-switches.cjs');

hardenWindowsExeSearch();

// The result of the live probe of a running session that is started with a settings file and is given the file again. The
// closing result is in effect: enable writes nothing and prints the command that resumes the session through the launcher.
// Set this to true only when a live session shows that a rewritten settings file is applied again; then enable writes the
// account keys and disable removes them. This is a source edit, not an environment switch, and it is off in this change, so the writing branch is dormant.
// Whether a running session re-reads a rewritten copy is not verified; disable changes the copy only.
const ENABLE_IN_RUNNING_SESSION = false;
// The guard hook that the launcher writes into a session settings copy is the one of this package.
const GUARD_PATH = join(__dirname, 'provider-bash-guard.cjs');

const NAME = 'provider-accounts';
const USAGE = [
  'usage: provider-accounts.cjs <command> [options]',
  '  list | status [--json] [--labels]     accounts with state, reset and last reason (status adds the pins, the global pin and the last failures of each account)',
  '  pin <id> [--session <id> | --global] [--strict]   pin a session, or every session without a pin (--global, terminal only)',
  '  auto [--session <id> | --global]     remove the pin of a session, or the global pin',
  '  reset <id>                            clear the benches of an account',
  '  next [--session <id>]                 print the account a session would get; change nothing',
  '  add <id> --type api-key|oauth-token [--label <text>] [--priority <n>]   terminal only',
  '  remove <id>                           terminal only',
  '  enable --settings <file> [--session <id>]   the settings copy of a running session (session: the terminal)',
  '  disable --settings <file>             remove the account keys from the settings copy',
  'options: --profile <name> (or OMC_PROVIDER_PROFILE); --labels is for a terminal only',
].join('\n');

// The options each command takes; any other option is a usage error.
const OPTIONS = {
  list: ['profile', 'json', 'labels'],
  status: ['profile', 'json', 'labels'],
  pin: ['profile', 'session', 'global', 'strict'],
  auto: ['profile', 'session', 'global'],
  reset: ['profile'],
  next: ['profile', 'session'],
  add: ['profile', 'type', 'label', 'priority'],
  remove: ['profile'],
  enable: ['profile', 'settings', 'session'],
  disable: ['profile', 'settings'],
};
const TAKES_ID = ['pin', 'reset', 'add', 'remove'];

class UsageError extends Error {}

const nonEmpty = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const out = (text) => process.stdout.write(text);

function table(rows, columns) {
  const cell = (row, key) => (row[key] === null || row[key] === undefined ? '-' : String(row[key]));
  const widths = columns.map((c) => Math.max(c.title.length, ...rows.map((row) => cell(row, c.key).length)));
  const line = (values) => values.map((v, i) => v.padEnd(widths[i])).join('  ').trimEnd();
  return [line(columns.map((c) => c.title)), ...rows.map((row) => line(columns.map((c) => cell(row, c.key))))].join('\n') + '\n';
}

// Kiro credits of the accounts for status: the rows, and the accounts whose credits could not be read. Null when the Kiro switch is
// off or the profile has no Kiro model (no request is sent then).
async function creditsOf(profile, env) {
  const found = await credits.loadCredits(profile, env);
  if (found === null) return null;
  const rows = [];
  const errors = [];
  for (const entry of accountsOf(profile)) {
    const result = found.get(entry.id);
    if (result && result.usage) rows.push(...credits.creditRows(entry.id, result.usage));
    else errors.push({ id: entry.id, error: result ? result.error : 'no answer' });
  }
  return { rows, errors };
}

const CREDIT_COLUMNS = [
  { key: 'id', title: 'ID' },
  { key: 'bucket', title: 'BUCKET' },
  { key: 'used', title: 'USED' },
  { key: 'limit', title: 'LIMIT' },
  { key: 'until', title: 'UNTIL' },
  { key: 'name', title: 'NAME' },
];

// The accounts with their state: free, or benched with the reset of the bench that lasts longest, and the last reason.
async function listing(command, flags, profile, env, inSession) {
  if (flags.labels && inSession) throw new UsageError('--labels is for a terminal; it is not shown inside a session');
  if (flags.labels && flags.json) throw new UsageError('--labels is for text output only');
  const status = accounts.status(profile, env, { now: Date.now() });
  const kiroCredits = command === 'status' ? await creditsOf(profile, env) : null;
  const byId = new Map(status.accounts.map((a) => [a.id, a]));
  const rows = accountsOf(profile).map((entry) => {
    const found = byId.get(entry.id);
    const resets = found.benched.map((bench) => bench.reset);
    const row = {
      id: entry.id,
      type: entry.type,
      state: resets.length > 0 ? 'benched' : 'free',
      reset: resets.length > 0 ? new Date(Math.max(...resets)).toISOString() : null,
      last: found.last,
    };
    if (flags.labels) row.label = entry.label;
    return row;
  });
  if (flags.json) {
    const extra = kiroCredits === null ? {} : { credits: kiroCredits.rows, creditErrors: kiroCredits.errors };
    out(`${JSON.stringify(command === 'status' ? { accounts: rows, pins: status.pins, globalPin: status.globalPin, failures: status.failures, ...extra } : { accounts: rows })}\n`);
    return EXIT.OK;
  }
  const columns = [
    { key: 'id', title: 'ID' },
    { key: 'type', title: 'TYPE' },
    { key: 'state', title: 'STATE' },
    { key: 'reset', title: 'RESET' },
    { key: 'last', title: 'LAST' },
  ];
  if (flags.labels) columns.push({ key: 'label', title: 'LABEL' });
  out(table(rows, columns));
  if (kiroCredits !== null) {
    if (kiroCredits.rows.length > 0) out(`credits:\n${table(kiroCredits.rows, CREDIT_COLUMNS)}`);
    for (const entry of kiroCredits.errors) out(`credits of ${entry.id} unavailable: ${entry.error}\n`);
  }
  if (command === 'status') {
    const mode = (pin) => (pin.strict ? 'strict' : 'soft');
    const pins = status.pins.map((pin) => ({ session: pin.session, account: pin.account, mode: mode(pin) }));
    out(pins.length === 0 ? 'pins: none\n' : `pins:\n${table(pins, [{ key: 'session', title: 'SESSION' }, { key: 'account', title: 'ACCOUNT' }, { key: 'mode', title: 'MODE' }])}`);
    out(status.globalPin ? `global pin: ${status.globalPin.account} (${mode(status.globalPin)})\n` : 'global pin: none\n');
    const failures = status.failures.map((f) => ({ account: f.account, time: f.t, error: f.error, session: f.session }));
    out(failures.length === 0 ? 'failures: none\n' : `failures:\n${table(failures, [{ key: 'account', title: 'ACCOUNT' }, { key: 'time', title: 'TIME' }, { key: 'error', title: 'ERROR' }, { key: 'session', title: 'SESSION' }])}\n`);
  }
  return EXIT.OK;
}

// The command a session prints for the human: no label and no key path, because the output is model context.
function terminalCommand(parts, profileName) {
  return [process.execPath, __filename, ...parts, ...(profileName ? ['--profile', profileName] : [])].map(quote).join(' ');
}

// The session that pin or auto acts on: the selector, or null for --global. A global pin reaches the sessions of other
// windows, so it is a terminal command only; --global and --session do not go together.
function scopeOf(command, flags, inSession, selector) {
  if (!flags.global) {
    const session = selector();
    if (session === null) throw new UsageError(`${command} needs --session <id> or --global in a terminal`);
    return session;
  }
  if (flags.session !== undefined) throw new UsageError('--global and --session do not go together');
  if (inSession) throw new UsageError('--global needs a terminal: a session pins only itself');
  return null;
}

// The type and the priority of an add, checked the same way in a session and in a terminal.
function addOptions(flags) {
  if (!edit.ACCOUNT_TYPES.includes(flags.type)) throw new UsageError('add needs --type api-key or --type oauth-token');
  if (flags.priority === undefined) return { type: flags.type, priority: undefined };
  if (!/^\d+$/.test(flags.priority)) throw new UsageError('--priority must be a whole number');
  return { type: flags.type, priority: Number(flags.priority) };
}

// The one command for a terminal that stores the token of a new account and then adds it. The token is read with echo off into
// a 0600 file inside a 0700 directory; the umask keeps both private from the moment they exist.
function storeCommand(profile, id, flags, tokenFile) {
  const parts = ['add', id, '--type', flags.type, '--profile', profile.name];
  if (flags.label !== undefined) parts.push('--label', flags.label);
  if (flags.priority !== undefined) parts.push('--priority', flags.priority);
  const store = `(umask 077 && mkdir -p -- ${quote(dirname(tokenFile))} && printf 'Token: ' && IFS= read -rs TOKEN && echo && printf '%s\\n' "$TOKEN" > ${quote(tokenFile)} && unset TOKEN)`;
  return [
    `Store the token of ${id} once, in this terminal. Input is not echoed; the token goes to a private file, then the account is added:`,
    `${store} && ${[process.execPath, __filename, ...parts].map(quote).join(' ')}`,
  ].join('\n') + '\n';
}

// The settings copy named by --settings: it must sit in the settings directory of the accounts state, never anywhere else.
function settingsCopyOf(profile, env, file) {
  const copy = resolve(file);
  // Both sides are compared by their real paths (a symlinked state directory names the same place); a missing directory compares as written.
  const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  if (real(dirname(copy)) !== real(join(statePath(profile, env, 'accounts'), 'settings'))) throw new UsageError('--settings must name a settings copy under the accounts state directory');
  return copy;
}

// The settings copy as a JSON object; a missing file is a usage error.
function readCopy(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') throw new UsageError('the --settings file does not exist');
    throw error;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new UsageError('the --settings file is not plain JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new UsageError('the --settings file is not a JSON object');
  return data;
}

// Adds the account keys to the env block of the copy, under the accounts state lock. The gateway must be running: its address,
// port and client token come from its state directory. The token is written to the copy and never printed.
function addAccountKeys(profile, env, file) {
  const client = readClient(proxyDir(profile, env));
  if (!client) throw new Error('the account gateway is not running; start it first');
  const accountsDir = statePath(profile, env, 'accounts');
  return withAccountsLock(accountsDir, () => {
    const full = settingsLib.addAccountsSession(readCopy(file), { profile, baseUrl: client.baseUrl, port: client.port, token: client.token, accountsDir, proxyDir: proxyDir(profile, env), guardPath: GUARD_PATH });
    settingsLib.writeSettingsCopy(file, full);
    return true;
  });
}

// Removes the account keys and the guard hook from the copy, under the accounts state lock. Other keys and hooks stay.
function removeAccountKeys(profile, env, file) {
  return withAccountsLock(statePath(profile, env, 'accounts'), () => {
    settingsLib.writeSettingsCopy(file, settingsLib.removeAccountsSession(readCopy(file)));
    return true;
  });
}

async function run(argv, env, options) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        profile: { type: 'string' },
        session: { type: 'string' },
        global: { type: 'boolean' },
        strict: { type: 'boolean' },
        json: { type: 'boolean' },
        labels: { type: 'boolean' },
        type: { type: 'string' },
        label: { type: 'string' },
        priority: { type: 'string' },
        settings: { type: 'string' },
      },
    });
  } catch (error) {
    throw new UsageError(error.message);
  }
  const [command, id, ...rest] = parsed.positionals;
  const flags = parsed.values;
  if (!command || !OPTIONS[command]) throw new UsageError(USAGE);
  if (rest.length > 0 || (TAKES_ID.includes(command) ? id === undefined : id !== undefined)) throw new UsageError(USAGE);
  for (const name of Object.keys(flags)) {
    if (flags[name] !== undefined && !OPTIONS[command].includes(name)) throw new UsageError(`option --${name} does not apply to ${command}`);
  }

  const sessionFromEnv = nonEmpty(env.CLAUDE_CODE_SESSION_ID);
  const inSession = sessionFromEnv !== null;
  const selector = () => {
    if (inSession) {
      if (flags.session !== undefined) throw new UsageError('a session takes no --session: its selector is CLAUDE_CODE_SESSION_ID');
      return sessionFromEnv;
    }
    return flags.session ?? null;
  };
  // Source of a journal row: session when a session runs the command, otherwise the operation's own name.
  const sourceOf = (terminal) => (inSession ? 'session' : terminal);

  if (command === 'add' && inSession) {
    // Refused before any profile is read: the print carries the id and the type, never a label or a path.
    const { type } = addOptions(flags);
    out(`add needs a terminal. Run this in a separate terminal:\n${terminalCommand(['add', id, '--type', type], flags.profile ?? nonEmpty(env.OMC_PROVIDER_PROFILE))}\n`);
    return EXIT.CONFIG;
  }
  if (command === 'remove' && inSession) {
    out(`remove needs a terminal. Run this in a separate terminal:\n${terminalCommand(['remove', id], flags.profile ?? nonEmpty(env.OMC_PROVIDER_PROFILE))}\n`);
    return EXIT.CONFIG;
  }

  const profile = loadProfile(env, { name: flags.profile }).profile;

  switch (command) {
    case 'list':
    case 'status':
      return await listing(command, flags, profile, env, inSession);
    case 'pin': {
      const session = scopeOf(command, flags, inSession, selector);
      accounts.pin(profile, env, { session, account: id, strict: flags.strict === true, source: sourceOf('pin') });
      out(`pinned ${id}${flags.strict === true ? ' (strict)' : ''}${session === null ? ' for every session' : ''}\n`);
      return EXIT.OK;
    }
    case 'auto': {
      const session = scopeOf(command, flags, inSession, selector);
      accounts.unpin(profile, env, { session, source: sourceOf('unpin') });
      out(session === null ? 'auto for every session\n' : 'auto\n');
      return EXIT.OK;
    }
    case 'reset':
      accounts.clearBench(profile, env, { account: id, source: sourceOf('clearBench') });
      out(`reset ${id}\n`);
      return EXIT.OK;
    case 'next': {
      const pick = accounts.next(profile, env, { session: selector() });
      if (pick.ok) {
        out(`${pick.account}\n`);
        return EXIT.OK;
      }
      out(`exhausted until ${pick.resetAt ? new Date(pick.resetAt).toISOString() : 'unknown'}\n`);
      return EXIT.QUOTA_REFUSED;
    }
    case 'add': {
      const { type, priority } = addOptions(flags);
      edit.checkAdd(profile, id);
      const tokenFile = edit.tokenFileOf(profile, id);
      if (!existsSync(tokenFile)) {
        out(storeCommand(profile, id, { type, label: flags.label, priority: flags.priority }, tokenFile));
        return EXIT.OK;
      }
      const { shared } = edit.addAccount(profile, env, { id, label: flags.label, type, priority });
      out(`added ${id}\n`);
      if (shared.length > 0) out(`warning: ${id} reads the same key file as ${shared.join(', ')}\n`);
      return EXIT.OK;
    }
    case 'remove':
      edit.removeAccount(profile, env, { id });
      out(`removed ${id}\n`);
      return EXIT.OK;
    case 'enable':
    case 'disable': {
      if (flags.settings === undefined) throw new UsageError(`${command} needs --settings <file>`);
      const file = settingsCopyOf(profile, env, flags.settings);
      if (command === 'disable') {
        removeAccountKeys(profile, env, file);
        if (!(options.enableInRunningSession ?? ENABLE_IN_RUNNING_SESSION)) {
          out('the settings copy no longer routes through the gateway. Whether a running session re-reads its settings file is not verified, so it may keep the gateway until it ends. A new session started with claude --settings <the copy> runs without the pool.\n');
          return EXIT.OK;
        }
        out('disabled\n');
        return EXIT.OK;
      }
      if (!(options.enableInRunningSession ?? ENABLE_IN_RUNNING_SESSION)) {
        const session = selector();
        if (session === null) throw new UsageError('enable needs --session <id> in a terminal');
        readCopy(file); // a missing copy is a usage error here, not a resume command that fails after the session ends
        const launcher = join(__dirname, 'provider-accounts-launch.cjs');
        // A named copy is given to the resume, so the resumed session keeps the user's settings. A session copy (session-<pid>.json) belongs to the start that wrote it
        // and is removed when that start ends: the resumed session gets its own copy, so the command names none.
        const resume = [`OMC_PROVIDER_PROFILE=${quote(profile.name)}`, quote(process.execPath), quote(launcher), '--resume', quote(session)];
        if (!settingsLib.SESSION_COPY_NAME.test(basename(file))) resume.push('--settings', quote(file));
        out(`the running session keeps its settings; resume it through the launcher:\n${resume.join(' ')}\n`);
        return EXIT.OK;
      }
      addAccountKeys(profile, env, file);
      out('enabled\n');
      return EXIT.OK;
    }
    default:
      throw new UsageError(USAGE);
  }
}

async function main(argv, env, options = {}) {
  try {
    return await run(argv, env, options);
  } catch (error) {
    const usage = error instanceof UsageError || error instanceof ProfileError || (error instanceof AccountsError && error.code === 'bad_argument');
    process.stderr.write(`${NAME}: ${mask(String(error && error.message ? error.message : error))}\n`);
    return usage ? EXIT.CONFIG : EXIT.FAILURE;
  }
}

if (require.main === module) {
  // The switches of the user's settings.json go into the environment before main reads it.
  loadUserSwitches(process.env);
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main };

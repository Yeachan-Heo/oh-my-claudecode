'use strict';
// The settings of a process that runs with a leased subscription token. Claude Code applies the env block of every settings file over the process
// environment and reads apiKeyHelper from them, so a credential variable, a foreign ANTHROPIC_BASE_URL or a key helper in one of them takes the token
// away from its account or sends it to another address. The sources are read here and never printed: a refusal names the source (a file, or the
// --settings JSON) and the field only.

const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { CREDENTIAL_ENV, isAnthropicUrl, keysNaming } = require('./env.cjs');
const { managedSettingsFiles, projectSettingSources } = require('./settings.cjs');

// The env names that a settings env block must not set for a process with a leased token: the credentials and the gateway client header.
const REFUSED_ENV = Object.freeze([...CREDENTIAL_ENV, 'ANTHROPIC_CUSTOM_HEADERS']);
// The provider switches: a settings env block that sets one sends the requests to another provider than the subscription account.
const PROVIDER_SWITCHES = Object.freeze(['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']);

// Claude Code reads a --settings value that starts with '{' (after white space) as the JSON text itself; any other value is a file name.
const isInlineJson = (value) => /^\s*\{/.test(value);

// The --settings values of a child argument list, both `--settings <value>` and `--settings=<value>`, before a `--` terminator (the text after it is no option).
function settingsArgValues(args) {
  const end = args.indexOf('--');
  const options = end < 0 ? args : args.slice(0, end);
  const values = [];
  options.forEach((arg, i) => {
    if (arg === '--settings' && i + 1 < options.length) values.push(options[i + 1]);
    else if (arg.startsWith('--settings=')) values.push(arg.slice('--settings='.length));
  });
  return values;
}

// The first refused setting of a parsed settings object, as a field name, or null. The env names match as keysNaming matches them: on win32 the letter
// case of a key does not count, as in the environment the host applies the block to.
function refusedField(data) {
  if (data.apiKeyHelper) return 'apiKeyHelper';
  const envBlock = data.env && typeof data.env === 'object' && !Array.isArray(data.env) ? data.env : {};
  const credential = keysNaming(envBlock, REFUSED_ENV)[0];
  if (credential !== undefined) return `env.${credential}`;
  const foreign = keysNaming(envBlock, ['ANTHROPIC_BASE_URL']).find((key) => !isAnthropicUrl(envBlock[key]));
  if (foreign !== undefined) return `env.${foreign}`;
  // Any scrub value but "1" lets the child keep the token in its Bash and hook environment.
  const scrub = keysNaming(envBlock, ['CLAUDE_CODE_SUBPROCESS_ENV_SCRUB']).find((key) => envBlock[key] !== '1');
  if (scrub !== undefined) return `env.${scrub}`;
  const provider = keysNaming(envBlock, PROVIDER_SWITCHES)[0];
  if (provider !== undefined) return `env.${provider}`;
  return null;
}

// The refusal of one settings object text, as a message that names `label` and the field only, or null. Text that is not a JSON object is a refusal
// too, because the check cannot pass without the object.
function textRefusal(text, label) {
  // A byte order mark (Windows editors) is no part of the JSON, and a file without text sets nothing: no source, as settings.cjs reads it.
  const body = text.replace(/^\uFEFF/, '');
  if (body.trim() === '') return null;
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return `${label} is not valid JSON to check the subscription login`;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return `${label} is not a JSON object to check the subscription login`;
  const field = refusedField(data);
  return field ? `${label} sets ${field}, which would take the account token away from its account or send it to another address` : null;
}

// The refusal of a settings file read here, or null. A missing file is no source unless it is required (a --settings file is).
function fileRefusal(file, label, required) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return required ? `${label} ${file} does not exist to check the subscription login` : null;
    return `${label} ${file} cannot be read to check the subscription login`;
  }
  return textRefusal(text, `${label} ${file}`);
}

// The refusal of the first settings source that would take the token away, as a message that names the source and the field, or null. The sources:
// the user settings and their local copy, the project settings and the local project settings (a missing one is no source), and the --settings values
// of the arguments (a relative file resolves from projectDir; a missing file is a refusal).
function subscriptionSettingsRefusal({ configDir, projectDir, settingsArgs }) {
  // The managed settings (the system file and its drop-ins) apply above every level, so they are read too. A drop-in directory that cannot be listed
  // is a refusal like any other unreadable source, not an exception of the caller.
  let managed;
  try {
    managed = managedSettingsFiles();
  } catch (e) {
    return String((e && e.message) || e);
  }
  const defaults = [join(configDir, 'settings.json'), join(configDir, 'settings.local.json'), ...managed, ...projectSettingSources(projectDir).map((source) => source.file)];
  for (const file of defaults) {
    const refusal = fileRefusal(file, managed.includes(file) ? 'the managed settings file' : 'the settings file', false);
    if (refusal) return refusal;
  }
  for (const value of settingsArgValues(settingsArgs)) {
    const refusal = isInlineJson(value) ? textRefusal(value, 'the --settings JSON') : fileRefusal(resolve(projectDir, value), 'the --settings file', true);
    if (refusal) return refusal;
  }
  return null;
}

module.exports = { isInlineJson, subscriptionSettingsRefusal };

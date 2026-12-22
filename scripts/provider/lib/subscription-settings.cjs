'use strict';
// The settings of a process that runs with a leased subscription token. Claude Code applies the env block of every settings file over the process
// environment and reads apiKeyHelper from them, so a credential variable, a foreign ANTHROPIC_BASE_URL or a key helper in one of them takes the token
// away from its account or sends it to another address. The files are read here and never printed: a refusal names the file and the field only.

const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { CREDENTIAL_ENV, isAnthropicUrl } = require('./env.cjs');
const { projectSettingSources } = require('./settings.cjs');

// The env names that a settings env block must not set for a process with a leased token: the credentials and the gateway client header.
const REFUSED_ENV = Object.freeze([...CREDENTIAL_ENV, 'ANTHROPIC_CUSTOM_HEADERS']);
const hasOwn = (object, name) => Object.prototype.hasOwnProperty.call(object, name);

// The --settings files of a child argument list, both `--settings <file>` and `--settings=<file>`, before a `--` terminator (the text after it is no option).
function settingsArgFiles(args) {
  const end = args.indexOf('--');
  const options = end < 0 ? args : args.slice(0, end);
  const files = [];
  options.forEach((arg, i) => {
    if (arg === '--settings' && i + 1 < options.length) files.push(options[i + 1]);
    else if (arg.startsWith('--settings=')) files.push(arg.slice('--settings='.length));
  });
  return files;
}

// Every settings file that a process in `projectDir` reads with the config directory `configDir`: the user settings and their local copy, the project
// settings and the local project settings, and the --settings files (relative paths resolve from projectDir).
function subscriptionSettingsFiles({ configDir, projectDir, settingsFiles = [] }) {
  return [
    join(configDir, 'settings.json'),
    join(configDir, 'settings.local.json'),
    ...projectSettingSources(projectDir).map((source) => source.file),
    ...settingsFiles.map((file) => resolve(projectDir, file)),
  ];
}

// The first refused setting of a parsed settings object, as a field name, or null.
function refusedField(data) {
  if (data.apiKeyHelper) return 'apiKeyHelper';
  const envBlock = data.env && typeof data.env === 'object' && !Array.isArray(data.env) ? data.env : {};
  const credential = REFUSED_ENV.find((name) => hasOwn(envBlock, name));
  if (credential) return `env.${credential}`;
  if (hasOwn(envBlock, 'ANTHROPIC_BASE_URL') && !isAnthropicUrl(envBlock.ANTHROPIC_BASE_URL)) return 'env.ANTHROPIC_BASE_URL';
  return null;
}

// The refusal of the first file that would take the token away, as a message that names the file and the field, or null. A missing file names
// nothing; a file that cannot be read or is not a JSON object is a refusal too, because the check cannot pass without it.
function subscriptionSettingsRefusal(files) {
  for (const file of files) {
    let data;
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      return `the settings file ${file} cannot be read as a JSON object to check the subscription login`;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return `the settings file ${file} is not a JSON object to check the subscription login`;
    const field = refusedField(data);
    if (field) return `the settings file ${file} sets ${field}, which would take the account token away from its account or send it to another address`;
  }
  return null;
}

module.exports = { settingsArgFiles, subscriptionSettingsFiles, subscriptionSettingsRefusal };

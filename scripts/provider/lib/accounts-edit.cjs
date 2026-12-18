'use strict';
// Adds and removes an account of a profile in the profiles file. Both run under the account pool's state lock, so two edits
// do not interleave, and both write the whole file: the new text goes to a temporary file, is loaded by the profile loader,
// and only then replaces the file, so a rejected edit leaves the file as it was. The file is rewritten as JSON, so a file
// with comments is refused (a rewrite would lose them). A key file is never read, written or deleted here: the token of an
// added account is stored by the human in tokenFileOf(profile, id), and a removed account leaves its key file in place.
// A running gateway sees the change through the profile file's mtime (provider-proxy.mjs reloads the accounts then).
const { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { AccountsError, withAccountsLock } = require('./accounts.cjs');
const { expandHome, loadProfile, statePath, stripJsoncComments } = require('./profile.cjs');

const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PROFILE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ACCOUNT_TYPES = ['api-key', 'oauth-token'];

function checkId(id) {
  if (typeof id !== 'string' || !ACCOUNT_ID.test(id)) throw new AccountsError('bad_argument', 'account id: 1 to 64 letters, digits, _ or -');
  return id;
}

// The file that holds the token of an added account: keys/<profile>/<id>/token beside the profiles file. The directory is
// created by the human's command with mode 0700 and the file with mode 0600.
function tokenFileOf(profile, id) {
  checkId(id);
  if (typeof profile.name !== 'string' || !PROFILE_NAME.test(profile.name)) throw new AccountsError('bad_argument', 'profile name: 1 to 64 letters, digits, _ or -');
  return join(dirname(profile.file), 'keys', profile.name, id, 'token');
}

// The accounts list of the profile in the file, read fresh. Refused: a file with comments, a profile with a single apiKey or
// without an accounts list.
function readDocument(profile) {
  const raw = readFileSync(profile.file, 'utf8');
  const bare = raw.replace(/^\uFEFF/, '');
  const stripped = stripJsoncComments(raw);
  if (stripped !== bare) throw new AccountsError('bad_argument', 'the profiles file has comments, which a rewrite would lose: edit the accounts list by hand');
  let doc;
  try {
    doc = JSON.parse(stripped);
  } catch {
    throw new AccountsError('bad_argument', 'the profiles file is not plain JSON (trailing commas are not allowed for an edit)');
  }
  const entry = doc.profiles[profile.name];
  if (entry.apiKey !== undefined) throw new AccountsError('bad_argument', 'this profile has one apiKey, not an accounts list: move the key into accounts first');
  if (!Array.isArray(entry.accounts)) throw new AccountsError('bad_argument', 'this profile has no accounts list');
  return { doc, list: entry.accounts };
}

// Writes the document over the profiles file after the loader accepts the new text.
function writeDocument(profile, env, doc) {
  const mode = statSync(profile.file).mode & 0o777;
  const tmp = `${profile.file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode });
  try {
    loadProfile(env, { name: profile.name, file: tmp, onWarning: () => {} });
    renameSync(tmp, profile.file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

// Refuses an add that cannot be stored (the file has comments, the id is taken), before the human is asked for a token.
function checkAdd(profile, id) {
  checkId(id);
  const { list } = readDocument(profile);
  if (list.some((entry) => entry && entry.id === id)) throw new AccountsError('bad_argument', `account ${id} already exists in this profile`);
}

// Adds an account whose token file is already in place. Returns { shared }: the ids of the accounts that read the same key
// file, so the caller can warn about them. Ids and the key file path are the only things the caller prints.
function addAccount(profile, env, { id, label, type, priority }) {
  checkId(id);
  if (!ACCOUNT_TYPES.includes(type)) throw new AccountsError('bad_argument', `type must be ${ACCOUNT_TYPES.join(' or ')}`);
  const keyFile = tokenFileOf(profile, id);
  if (!existsSync(keyFile)) throw new AccountsError('bad_argument', `the token file of ${id} is missing: store the token first`);
  if ((statSync(keyFile).mode & 0o077) !== 0) throw new AccountsError('bad_argument', `the token file of ${id} must not be readable by others (mode 0600)`);
  return withAccountsLock(statePath(profile, env, 'accounts'), () => {
    const { doc, list } = readDocument(profile);
    if (list.some((entry) => entry && entry.id === id)) throw new AccountsError('bad_argument', `account ${id} already exists in this profile`);
    const shared = list.filter((entry) => entry && entry.key && entry.key.file && resolve(expandHome(entry.key.file)) === keyFile).map((entry) => entry.id);
    const entry = { id, label: label ?? id, type, key: { file: keyFile } };
    if (priority !== undefined) entry.priority = priority;
    list.push(entry);
    writeDocument(profile, env, doc);
    return { shared };
  });
}

// Removes an account from the profile. Its key file stays. The last account of a profile cannot be removed.
function removeAccount(profile, env, { id }) {
  checkId(id);
  return withAccountsLock(statePath(profile, env, 'accounts'), () => {
    const { doc, list } = readDocument(profile);
    const index = list.findIndex((entry) => entry && entry.id === id);
    if (index < 0) throw new AccountsError('bad_argument', `no account ${id} in this profile`);
    if (list.length === 1) throw new AccountsError('bad_argument', 'the last account of a profile cannot be removed');
    list.splice(index, 1);
    writeDocument(profile, env, doc);
    return { removed: id };
  });
}

module.exports = { ACCOUNT_TYPES, checkId, tokenFileOf, checkAdd, addAccount, removeAccount };

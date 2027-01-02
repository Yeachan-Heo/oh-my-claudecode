'use strict';

// Files that usually hold secrets, by file name alone: the turn commit (OMC_AUTO_COMMIT=1) leaves them out. docs/REFERENCE.md lists them.
const AUTO_COMMIT = new RegExp(
  `^(?:${[
    '\\.env(?:\\..*)?',
    '\\.envrc',
    'id_(?:rsa|dsa|ecdsa|ed25519)(?:\\..*)?',
    '.*\\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)',
    '.*\\.(?:tfstate|tfstate(?:\\..*)?\\.backup|tfvars|tfvars\\.json)',
    'credentials',
    '\\.?credentials\\.json',
    'secrets\\.(?:yaml|yml|json|env|toml)',
    '\\.(?:htpasswd|npmrc|netrc|pypirc|pgpass|git-credentials)',
  ].join('|')})$`,
  'is',
);

// Key files refused as input that leaves the machine (advisor, webchat, Telegram, offload_task) and in a session audit.
// The callers fold the name to lower case first.
const SHARED_INPUT = /^\.env(\.|$)|\.pem$|^id_rsa(\.|$)/;

module.exports = { AUTO_COMMIT, SHARED_INPUT };

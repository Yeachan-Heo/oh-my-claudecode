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
const SHARED_INPUT = /^\.env|\.pem$|^id_rsa/;

// Files that a publish refuses by name: the names above and the wider `.env*`, `id_rsa*`, `id_ecdsa*` and `id_ed25519*`.
const PUBLISH = new RegExp(`${AUTO_COMMIT.source}|^(?:\\.env|id_(?:rsa|ecdsa|ed25519))`, 'is');

module.exports = { AUTO_COMMIT, PUBLISH, SHARED_INPUT };

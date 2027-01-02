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

module.exports = { AUTO_COMMIT };

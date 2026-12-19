/** Format tag of the archive header line. */
export const BACKUP_FORMAT = 'omc-backup/1';

/** Format tag of the restore intent and receipt files. */
export const RESTORE_FORMAT = 'omc-restore/1';

/** A file larger than this is written as parts of this many bytes each. */
export const PART_BYTES = 4 * 1024 * 1024;

/**
 * The most state, in bytes before encoding, that one export archives. An archive is built and read as one JS string, and V8 limits a
 * string to about 512 MiB; base64 makes the archive about four thirds of this. An export fails before it reads the file that takes the state over
 * the limit, so nothing is read past it and nothing is encoded.
 */
export const MAX_STATE_BYTES = 128 * 1024 * 1024;

/**
 * The largest archive file: verify, restore and compare refuse a larger one before they read it, and export refuses to write one (its size
 * counts the records and the base64 text, not only the state, see MAX_STATE_BYTES).
 */
export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

/** Written at the top of a restore destination before any file is written. */
export const RESTORE_INTENT_FILE = 'restore-intent.json';

/** Written at the top of a restore destination after every file has been read back and matched. */
export const RESTORE_RECEIPT_FILE = 'verified-restore.json';

/** Archive path prefix of the configuration files, which live outside the state root. */
export const CONFIG_PREFIX = 'omc-config/';

/** The value that replaces a secret in an exported configuration file. */
export const REDACTED_VALUE = '[redacted]';

/**
 * Keys whose whole value is masked in the exported configuration files (`.omc-config.json`, the user
 * and the project `omc.jsonc`) at any depth: `env` (the environment of an MCP server, all of it, since its
 * plain names are not told apart from secret ones), `headers` and `url`.
 */
export const SECRET_KEYS: ReadonlySet<string> = new Set(['env', 'headers', 'url']);

/**
 * Key names that contain a webhook, so `webhookUrl`, `webhookURL` and `DISCORD_WEBHOOK_URL` are masked.
 */
export const SECRET_KEY_CONTAINS = /webhook/i;

/**
 * Key names that end in a credential word, so `botToken`, `appSecret`, `signingSecret`, `apiKey`, `AWS_SECRET_ACCESS_KEY`,
 * privateKey`, `secretKey`, `apiKeys`, `secrets`, `passphrase`, `dsn`, `cookie`, `connectionString`, `DATABASE_URL` and `GITHUB_TOKEN` are masked. `maxTokens` is not.
 * Masking is by key name only: a secret inside a value under a name that is not listed (an `args` entry such as `--api-key`,
 * or a password inside a URL under any other name) is not masked; docs/REFERENCE.md states this limit.
 */
export const SECRET_KEY_SUFFIX =
  /(token|secrets?|password|passwd|passphrase|key|api[-_]?keys|credentials?|authorization|cookie|dsn|connection[-_]?string|(database|db)[-_]?url)$/i;

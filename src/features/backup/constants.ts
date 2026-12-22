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
 * plain names are not told apart from secret ones) and `headers`.
 */
export const SECRET_KEYS: ReadonlySet<string> = new Set(['env', 'headers']);

/**
 * Key names that contain a webhook, so `webhookUrl`, `webhookURL` and `DISCORD_WEBHOOK_URL` are masked.
 */
export const SECRET_KEY_CONTAINS = /webhook/i;

/** Key names that end in `token` or `tokens`. */
export const SECRET_TOKEN_KEY = /tokens?$/i;

/**
 * A token key that starts with one of these numeric-budget words is a count, not a credential: `maxTokens` stays visible.
 */
export const TOKEN_BUDGET_PREFIX = /^(max|min|num|total|count|limit)/i;

/**
 * Key names that end in a credential word, so `botToken`, `appSecret`, `signingSecret`, `apiKey`, `AWS_SECRET_ACCESS_KEY`,
 * `privateKey`, `secretKey`, `apiKeys`, `secrets`, `passphrase`, `cookie` and `connectionString` are masked.
 * Masking is by key name only: a secret inside a value under a name that is not listed (an `args` entry such as `--api-key`)
 * is not masked; docs/REFERENCE.md states this limit.
 */
export const SECRET_KEY_SUFFIX =
  /(secrets?|password|passwd|passphrase|key|api[-_]?keys|credentials?|authorization|cookie|connection[-_]?string)$/i;

/**
 * Key names that end in `uri`, `url` or `dsn`. Their values are not masked whole: the password of a `scheme://user:password@host`
 * value is replaced (URI_PASSWORD), and a value without userinfo is kept.
 */
export const SECRET_URI_KEY = /(uri|url|dsn)$/i;

/** The password of a URL's userinfo, `user:password@`; group 1 is everything before the password. */
export const URI_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^/?#@\s:]*:)[^/?#@\s]+@/gi;

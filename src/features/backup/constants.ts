/** Format tag of the archive header line. */
export const BACKUP_FORMAT = 'omc-backup/1';

/** Format tag of the restore intent and receipt files. */
export const RESTORE_FORMAT = 'omc-restore/1';

/** A file larger than this is written as parts of this many bytes each. */
export const PART_BYTES = 4 * 1024 * 1024;

/** Written at the top of a restore destination before any file is written. */
export const RESTORE_INTENT_FILE = 'restore-intent.json';

/** Written at the top of a restore destination after every file has been read back and matched. */
export const RESTORE_RECEIPT_FILE = 'verified-restore.json';

/** Archive path prefix of the configuration files, which live outside the state root. */
export const CONFIG_PREFIX = 'omc-config/';

/** The value that replaces a secret in an exported configuration file. */
export const REDACTED_VALUE = '[redacted]';

/**
 * Keys whose values are masked in the exported configuration files (`.omc-config.json`, the user
 * and the project `omc.jsonc`) at any depth: the webhook URLs and headers that carry credentials.
 * Every other secret is matched by name through SECRET_KEY_SUFFIX.
 */
export const SECRET_KEYS: ReadonlySet<string> = new Set(['webhookUrl', 'url', 'headers']);

/**
 * Key names that end in a credential word, so `botToken`, `appSecret`, `signingSecret`, `apiKey`,
 * `OPENAI_API_KEY` and `GITHUB_TOKEN` are masked. `maxTokens` is not.
 */
export const SECRET_KEY_SUFFIX = /(token|secret|password|passwd|api[-_]?key|credentials?|authorization)$/i;

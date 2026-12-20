import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBackup, sha256Hex } from '../../../features/backup/format.js';
import { PART_BYTES } from '../../../features/backup/constants.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import {
  type BackupExportOptions,
  backupCompareCommand,
  backupExportCommand,
  backupReceiptCommand,
  backupRestoreCommand,
  backupVerifyCommand,
} from '../backup.js';

/** The file records of an archive by path; the parts of a file are joined in archive order. */
function decodeFiles(text: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (const line of text.trimEnd().split('\n').slice(1)) {
    const record = JSON.parse(line) as { kind: string; path?: string; data_b64?: string };
    if (record.kind !== 'file' || record.path === undefined || record.data_b64 === undefined) continue;
    const previous = files.get(record.path) ?? Buffer.alloc(0);
    files.set(record.path, Buffer.concat([previous, Buffer.from(record.data_b64, 'base64')]));
  }
  return files;
}

/** Edits the Nth file record (1-based) of an archive text and returns the new text. */
function editRecord(text: string, number: number, edit: (record: Record<string, unknown>) => void): string {
  let seen = 0;
  const lines = text.trimEnd().split('\n').map((line) => {
    const record = JSON.parse(line) as Record<string, unknown>;
    if (record.kind !== 'file') return line;
    seen++;
    if (seen !== number) return line;
    edit(record);
    return JSON.stringify(record);
  });
  return `${lines.join('\n')}\n`;
}

/** The lines of an archive text, without the final newline. */
function linesOf(text: string): string[] {
  return text.trimEnd().split('\n');
}

/**
 * Recomputes every record's `prev` link and the seal from the lines as they are, so that the only
 * broken check in the archive is the one the test edited.
 */
function rechain(lines: string[]): string {
  const header = lines[0] ?? '';
  const out = [header];
  let prev = sha256Hex(header);
  let records = 0;
  for (const line of lines.slice(1)) {
    const record = JSON.parse(line) as Record<string, unknown>;
    if (record.kind === 'seal') continue;
    records++;
    record.prev = prev;
    const next = JSON.stringify(record);
    out.push(next);
    prev = sha256Hex(next);
  }
  out.push(JSON.stringify({ kind: 'seal', records, chain_sha256: prev }));
  return `${out.join('\n')}\n`;
}

function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

describe('omc backup', () => {
  let root: string;
  let cwd: string;
  let env: NodeJS.ProcessEnv;
  let omcRoot: string;
  let claudeDir: string;
  let logged: string[];
  let errored: string[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-backup-'));
    cwd = join(root, 'work');
    mkdirSync(cwd);
    env = { OMC_STATE_DIR: join(root, 'central') };
    claudeDir = join(root, 'claude');
    vi.stubEnv('CLAUDE_CONFIG_DIR', claudeDir);
    vi.stubEnv('XDG_CONFIG_HOME', join(root, 'xdg'));
    omcRoot = getOmcRoot(cwd, env);

    write(join(omcRoot, 'state', 'sessions', 's1', 'ralph-state.json'), '{"active":true}');
    write(join(omcRoot, 'plans', 'p.md'), '# plan\n');
    write(join(omcRoot, 'notepad.md'), 'note\n');
    write(join(omcRoot, 'state', 'x.lock'), 'lock');
    write(join(omcRoot, 'state', 'y.rollback.1'), 'old');
    write(join(omcRoot, 'logs', 'run.log'), 'log line\n');
    write(join(claudeDir, '.omc-config.json'), '{"notifications":{"telegram":{"botToken":"123:abc","chatId":"1"}}}');

    logged = [];
    errored = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  async function exportTo(name: string, extra: Partial<BackupExportOptions> = {}): Promise<{ code: number; file: string }> {
    const file = join(root, name);
    const code = await backupExportCommand({ out: file, cwd, env, ...extra });
    return { code, file };
  }

  describe('export', () => {
    it('writes a 0600 archive of the state and the masked config, without locks or rollback leftovers', async () => {
      const { code, file } = await exportTo('backup.ndjson');

      expect(code).toBe(0);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const files = decodeFiles(readFileSync(file, 'utf8'));
      expect([...files.keys()].sort()).toEqual([
        'notepad.md',
        'omc-config/omc-config.json',
        'plans/p.md',
        'state/sessions/s1/ralph-state.json',
      ]);
      expect(files.get('plans/p.md')?.toString('utf8')).toBe('# plan\n');
      const config = files.get('omc-config/omc-config.json')?.toString('utf8') ?? '';
      expect(config).toContain('"botToken": "[redacted]"');
      expect(config).not.toContain('123:abc');
      expect(logged).toContain(`state_root ${omcRoot}`);
      expect(logged.some((line) => line.startsWith('archive_sha256 '))).toBe(true);
    });

    it('keeps the tokens only with --include-secrets', async () => {
      const { code, file } = await exportTo('secrets.ndjson', { includeSecrets: true });

      expect(code).toBe(0);
      const config = decodeFiles(readFileSync(file, 'utf8')).get('omc-config/omc-config.json')?.toString('utf8') ?? '';
      expect(config).toContain('123:abc');
    });

    it('masks API keys in the user and project configuration files unless --include-secrets is given', async () => {
      write(
        join(root, 'xdg', 'claude-omc', 'config.jsonc'),
        '{\n  // Exa search key\n  "mcpServers": { "exa": { "enabled": true, "apiKey": "exa-user-key" } },\n}\n',
      );
      write(join(cwd, '.claude', 'omc.jsonc'), '{"mcpServers": {"exa": {"apiKey": "exa-project-key"}}}');

      const masked = await exportTo('keys-masked.ndjson');
      const maskedText = readFileSync(masked.file, 'utf8');
      const maskedFiles = decodeFiles(maskedText);

      expect(masked.code).toBe(0);
      expect(maskedText).not.toContain('exa-user-key');
      expect(maskedText).not.toContain('exa-project-key');
      expect(maskedFiles.get('omc-config/user-config.jsonc')?.toString('utf8')).toContain('"apiKey": "[redacted]"');
      expect(maskedFiles.get('omc-config/project-config.jsonc')?.toString('utf8')).toContain('"apiKey": "[redacted]"');

      const kept = await exportTo('keys-kept.ndjson', { includeSecrets: true });
      const keptFiles = decodeFiles(readFileSync(kept.file, 'utf8'));

      expect(kept.code).toBe(0);
      expect(keptFiles.get('omc-config/user-config.jsonc')?.toString('utf8')).toContain('exa-user-key');
      expect(keptFiles.get('omc-config/project-config.jsonc')?.toString('utf8')).toContain('exa-project-key');
    });

    it('masks the Feishu app secret at the top level and under an event, and any other credential-named key', async () => {
      write(
        join(claudeDir, '.omc-config.json'),
        JSON.stringify({
          notifications: {
            feishu: { enabled: true, appId: 'cli_x', appSecret: 's3cr3t', chatId: 'oc_1' },
            events: { 'session-start': { enabled: true, feishu: { appSecret: 'ev-secret' } } },
          },
          env: { OPENAI_API_KEY: 'openai-key', GITHUB_TOKEN: 'gh-token' },
          maxTokens: 4096,
        }),
      );

      const { code, file } = await exportTo('feishu-masked.ndjson');
      const config = decodeFiles(readFileSync(file, 'utf8')).get('omc-config/omc-config.json')?.toString('utf8') ?? '';

      expect(code).toBe(0);
      expect(config).not.toContain('s3cr3t');
      expect(config).not.toContain('ev-secret');
      expect(config).not.toContain('openai-key');
      expect(config).not.toContain('gh-token');
      expect(config).toContain('"appSecret": "[redacted]"');
      expect(config).toContain('"appId": "cli_x"');
      expect(config).toContain('"maxTokens": 4096');
    });

    it('masks credential keys the name list missed: AWS secret keys, private, secret and access keys, cookies, database URLs, webhooks, and every env block of an MCP server', async () => {
      write(
        join(claudeDir, '.omc-config.json'),
        JSON.stringify({
          notifications: { discord: { webhookURL: 'https://hooks.example/discord-secret' }, slack: { DISCORD_WEBHOOK_URL: 'https://hooks.example/slack-secret' } },
          mcpServers: {
            db: { env: { AWS_SECRET_ACCESS_KEY: 'aws-secret', DATABASE_URL: 'postgres://u:pw@host/db', PLAIN_NAME: 'visible-name' } },
            pk: { privateKey: 'pk-secret', secretKey: 'sk-secret', accessKey: 'ak-secret', signingKey: 'sg-secret', cookie: 'ck-secret', connectionString: 'cs-secret' },
          },
          maxTokens: 4096,
        }),
      );

      const { code, file } = await exportTo('shapes-masked.ndjson');
      const config = decodeFiles(readFileSync(file, 'utf8')).get('omc-config/omc-config.json')?.toString('utf8') ?? '';

      expect(code).toBe(0);
      for (const secret of ['discord-secret', 'slack-secret', 'aws-secret', 'pw@host', 'visible-name', 'pk-secret', 'sk-secret', 'ak-secret', 'sg-secret', 'ck-secret', 'cs-secret']) {
        expect(config).not.toContain(secret);
      }
      expect(config).toContain('"maxTokens": 4096');
    });

    it('masks the credentials that sit outside an env block: MCP headers, the password of a URL, top-level AWS and database keys, passphrase, authorization, apiKeys and secrets', async () => {
      write(
        join(claudeDir, '.omc-config.json'),
        JSON.stringify({
          mcpServers: { remote: { url: 'https://user:url-secret@mcp.example/sse', headers: { Authorization: 'Bearer header-secret' } } },
          AWS_SECRET_ACCESS_KEY: 'top-aws-secret',
          DATABASE_URL: 'postgres://u:db-secret@host/db',
          passphrase: 'phrase-secret',
          dsn: 'https://u:dsn-secret@sentry.example/1',
          authorization: 'auth-secret',
          apiKeys: ['plural-key-secret'],
          secrets: { vault: 'vault-secret' },
          keyboard: 'keyboard-visible',
          maxTokens: 4096,
        }),
      );

      const { code, file } = await exportTo('headers-masked.ndjson');
      const config = decodeFiles(readFileSync(file, 'utf8')).get('omc-config/omc-config.json')?.toString('utf8') ?? '';

      expect(code).toBe(0);
      for (const secret of ['url-secret', 'header-secret', 'top-aws-secret', 'db-secret', 'phrase-secret', 'dsn-secret', 'auth-secret', 'plural-key-secret', 'vault-secret']) {
        expect(config).not.toContain(secret);
      }
      expect(config).toContain('"keyboard": "keyboard-visible"');
      expect(config).toContain('"maxTokens": 4096');
    });

    it('keeps maxTokens visible and masks authTokens and refresh_token', async () => {
      write(
        join(claudeDir, '.omc-config.json'),
        JSON.stringify({ maxTokens: 4096, authTokens: 'auth-tokens-secret', refresh_token: 'refresh-secret' }),
      );

      const { code, file } = await exportTo('tokens-masked.ndjson');
      const config = decodeFiles(readFileSync(file, 'utf8')).get('omc-config/omc-config.json')?.toString('utf8') ?? '';

      expect(code).toBe(0);
      expect(config).not.toContain('auth-tokens-secret');
      expect(config).not.toContain('refresh-secret');
      expect(config).toContain('"authTokens": "[redacted]"');
      expect(config).toContain('"refresh_token": "[redacted]"');
      expect(config).toContain('"maxTokens": 4096');
    });

    it('replaces only the password of a Uri value that has userinfo', async () => {
      write(
        join(claudeDir, '.omc-config.json'),
        JSON.stringify({ databaseUri: 'postgres://app:uri-pass-secret@db.example:5432/app' }),
      );

      const { code, file } = await exportTo('uri-userinfo.ndjson');
      const config = decodeFiles(readFileSync(file, 'utf8')).get('omc-config/omc-config.json')?.toString('utf8') ?? '';

      expect(code).toBe(0);
      expect(config).not.toContain('uri-pass-secret');
      expect(config).toContain('"databaseUri": "postgres://app:[redacted]@db.example:5432/app"');
    });

    it('keeps a url value without userinfo unchanged', async () => {
      write(
        join(claudeDir, '.omc-config.json'),
        JSON.stringify({ mcpServers: { docs: { url: 'https://docs.example/sse' } } }),
      );

      const { code, file } = await exportTo('uri-plain.ndjson');
      const config = decodeFiles(readFileSync(file, 'utf8')).get('omc-config/omc-config.json')?.toString('utf8') ?? '';

      expect(code).toBe(0);
      expect(config).toContain('"url": "https://docs.example/sse"');
    });

    it('refuses a state root larger than the archive limit before it reads the file that takes it over, and writes nothing', async () => {
      write(join(omcRoot, 'huge.bin'), '');
      truncateSync(join(omcRoot, 'huge.bin'), 128 * 1024 * 1024 + 1); // sparse where the file system allows it: no buffer of that size is made

      const { code, file } = await exportTo('too-big.ndjson');

      expect(code).toBe(1);
      expect(existsSync(file)).toBe(false);
      expect(errored.some((line) => line.includes('over the archive limit of 134217728 bytes (at huge.bin)'))).toBe(true);
    });

    it('refuses an --out inside the state root, directly or through a symbolic link, and writes nothing there', async () => {
      const inside = join(omcRoot, 'backups', 'b1.ndjson');
      const alias = join(root, 'alias');
      symlinkSync(omcRoot, alias);

      const direct = await exportTo('unused.ndjson', { out: inside });
      const viaLink = await exportTo('unused.ndjson', { out: join(alias, 'backups', 'b2.ndjson') });

      expect(direct.code).toBe(1);
      expect(viaLink.code).toBe(1);
      expect(existsSync(inside)).toBe(false);
      expect(errored.filter((line) => line.includes('is inside the state root'))).toHaveLength(2);
    });

    it('exports a configuration file that is a symbolic link, masked as the file it points to', async () => {
      const target = join(root, 'dotfiles', 'omc-config.json');
      write(target, '{"notifications":{"telegram":{"botToken":"tg-link-token","chatId":"1"}}}');
      rmSync(join(claudeDir, '.omc-config.json'));
      symlinkSync(target, join(claudeDir, '.omc-config.json'));

      const { code, file } = await exportTo('config-link.ndjson');
      const config = decodeFiles(readFileSync(file, 'utf8')).get('omc-config/omc-config.json')?.toString('utf8') ?? '';

      expect(code).toBe(0);
      expect(config).toContain('"chatId": "1"');
      expect(config).not.toContain('tg-link-token');
    });

    it('fails and writes nothing when a configuration symbolic link points at a missing file', async () => {
      rmSync(join(claudeDir, '.omc-config.json'));
      symlinkSync(join(root, 'dotfiles', 'gone.json'), join(claudeDir, '.omc-config.json'));

      const { code, file } = await exportTo('config-dangling.ndjson');

      expect(code).toBe(1);
      expect(existsSync(file)).toBe(false);
      expect(errored.join('\n')).toMatch(/\.omc-config\.json/);
    });

    it('adds the logs directory only with --include-logs', async () => {
      const plain = await exportTo('plain.ndjson');
      const withLogs = await exportTo('logs.ndjson', { includeLogs: true });

      expect(decodeFiles(readFileSync(plain.file, 'utf8')).has('logs/run.log')).toBe(false);
      expect(decodeFiles(readFileSync(withLogs.file, 'utf8')).get('logs/run.log')?.toString('utf8')).toBe('log line\n');
    });

    it('does not follow symbolic links', async () => {
      symlinkSync(join(omcRoot, 'notepad.md'), join(omcRoot, 'link.md'));

      const { code, file } = await exportTo('links.ndjson');

      expect(code).toBe(0);
      expect(decodeFiles(readFileSync(file, 'utf8')).has('link.md')).toBe(false);
    });

    it('fails and writes nothing when the state root does not exist', async () => {
      const missing = join(root, 'missing-central');

      const { code, file } = await exportTo('absent.ndjson', { env: { OMC_STATE_DIR: missing } });

      expect(code).toBe(1);
      expect(existsSync(file)).toBe(false);
      expect(errored.join('\n')).toMatch(/no state files under .*missing-central/);
    });

    it('refuses to overwrite an existing archive', async () => {
      expect((await exportTo('once.ndjson')).code).toBe(0);

      const second = await exportTo('once.ndjson');

      expect(second.code).toBe(1);
      expect(errored.join('\n')).toMatch(/backup export failed/);
    });

    it('refuses to export a config file that is not JSON unless secrets are included', async () => {
      write(join(claudeDir, '.omc-config.json'), '{"notifications": botToken=123:abc');

      const masked = await exportTo('invalid.ndjson');

      expect(masked.code).toBe(1);
      expect(errored.join('\n')).toMatch(/--include-secrets/);
    });

    it('splits a file larger than one part into parts that restore to the same bytes', async () => {
      const big = randomBytes(PART_BYTES + 10);
      write(join(omcRoot, 'big.bin'), big);

      const { code, file } = await exportTo('big.ndjson');

      expect(code).toBe(0);
      expect(decodeFiles(readFileSync(file, 'utf8')).get('big.bin')?.equals(big)).toBe(true);
    });

    it.each(['a\\b', 'C:notes'])('refuses to export a state file named %j, which verify and restore reject, and writes nothing', async (name) => {
      write(join(omcRoot, name), 'x\n');

      const { code, file } = await exportTo('unsafe-name.ndjson');

      expect(code).toBe(1);
      expect(existsSync(file)).toBe(false);
      expect(errored.join('\n')).toContain(name);
      expect(errored.join('\n')).toMatch(/cannot be restored/);
    });
  });

  describe('verify', () => {
    const header = { createdAt: '2026-12-18T00:00:00.000Z', omcVersion: '0.0.0', projectId: 'p' };

    async function exportedArchive(): Promise<string> {
      const { code, file } = await exportTo('archive.ndjson');
      expect(code).toBe(0);
      return readFileSync(file, 'utf8');
    }

    function archiveSha(): string {
      return logged.find((line) => line.startsWith('archive_sha256 '))?.slice('archive_sha256 '.length) ?? '';
    }

    function writeArchive(name: string, text: string): string {
      const file = join(root, name);
      writeFileSync(file, text);
      return file;
    }

    it('accepts an untouched archive and prints its archive_sha256', async () => {
      const { file } = await exportTo('ok.ndjson');
      const expected = archiveSha();

      expect(await backupVerifyCommand(file)).toBe(0);
      expect(logged).toContain(`archive_sha256 ${expected}`);
      expect(logged).toContain('verified');
    });

    it('rejects a changed record and names it', async () => {
      const text = await exportedArchive();
      const tampered = editRecord(text, 2, (record) => {
        const data = String(record.data_b64);
        record.data_b64 = `${data[0] === 'A' ? 'B' : 'A'}${data.slice(1)}`;
      });

      expect(await backupVerifyCommand(writeArchive('tampered.ndjson', tampered))).toBe(1);
      expect(errored.join('\n')).toMatch(/record 2 hash mismatch/);
    });

    it('rejects an archive without its seal', async () => {
      const lines = (await exportedArchive()).trimEnd().split('\n');
      lines.pop();

      expect(await backupVerifyCommand(writeArchive('noseal.ndjson', `${lines.join('\n')}\n`))).toBe(1);
      expect(errored.join('\n')).toMatch(/no seal/);
    });

    it('rejects an archive_sha256 that differs from the expected one', async () => {
      const { file } = await exportTo('expect.ndjson');

      expect(await backupVerifyCommand(file, { expectedSha256: '0'.repeat(64) })).toBe(1);
      expect(errored.join('\n')).toMatch(/expected value/);
    });

    it('refuses an archive larger than the archive limit before it reads the file', async () => {
      const file = join(root, 'over-limit.ndjson');
      writeFileSync(file, '');
      truncateSync(file, 256 * 1024 * 1024 + 1);

      expect(await backupVerifyCommand(file)).toBe(1);
      expect(errored.some((line) => line.includes('limit'))).toBe(true);
    });

    it('rejects a record removed from the middle of the chain', async () => {
      const lines = linesOf(await exportedArchive());
      lines.splice(2, 1);

      expect(await backupVerifyCommand(writeArchive('dropped.ndjson', `${lines.join('\n')}\n`))).toBe(1);
      expect(errored.join('\n')).toMatch(/record 2 prev mismatch/);
    });

    it('rejects two records swapped in the chain', async () => {
      const lines = linesOf(await exportedArchive());
      [lines[2], lines[3]] = [lines[3] ?? '', lines[2] ?? ''];

      expect(await backupVerifyCommand(writeArchive('swapped.ndjson', `${lines.join('\n')}\n`))).toBe(1);
      expect(errored.join('\n')).toMatch(/record 2 prev mismatch/);
    });

    it('rejects a seal whose chain hash differs from the last record', async () => {
      const lines = linesOf(await exportedArchive());
      const seal = JSON.parse(lines[lines.length - 1] ?? '') as Record<string, unknown>;
      seal.chain_sha256 = '0'.repeat(64);
      lines[lines.length - 1] = JSON.stringify(seal);

      expect(await backupVerifyCommand(writeArchive('seal-chain.ndjson', `${lines.join('\n')}\n`))).toBe(1);
      expect(errored.join('\n')).toMatch(/seal chain mismatch/);
    });

    it('rejects a seal whose record count differs from the records', async () => {
      const lines = linesOf(await exportedArchive());
      const seal = JSON.parse(lines[lines.length - 1] ?? '') as Record<string, unknown>;
      seal.records = Number(seal.records) + 1;
      lines[lines.length - 1] = JSON.stringify(seal);

      expect(await backupVerifyCommand(writeArchive('seal-count.ndjson', `${lines.join('\n')}\n`))).toBe(1);
      expect(errored.join('\n')).toMatch(/seal record count mismatch/);
    });

    it('rejects a record that follows the seal', async () => {
      const lines = linesOf(await exportedArchive());

      expect(await backupVerifyCommand(writeArchive('after-seal.ndjson', `${lines.join('\n')}\n${lines[1] ?? ''}\n`))).toBe(1);
      expect(errored.join('\n')).toMatch(/seal is not the last line/);
    });

    it('rejects a file whose last part is missing at the seal', async () => {
      const text = encodeBackup(header, [{ path: 'big.bin', mode: 0o644, data: randomBytes(PART_BYTES + 10) }]).text;
      const lines = linesOf(text);
      lines.splice(2, 1);

      expect(await backupVerifyCommand(writeArchive('missing-part.ndjson', rechain(lines)))).toBe(1);
      expect(errored.join('\n')).toMatch(/file big\.bin is missing parts/);
    });

    it('rejects parts that are out of order', async () => {
      const text = encodeBackup(header, [{ path: 'big.bin', mode: 0o644, data: randomBytes(PART_BYTES + 10) }]).text;
      const lines = linesOf(text);
      [lines[1], lines[2]] = [lines[2] ?? '', lines[1] ?? ''];

      expect(await backupVerifyCommand(writeArchive('part-order.ndjson', rechain(lines)))).toBe(1);
      expect(errored.join('\n')).toMatch(/record 1 part order/);
    });

    it('rejects a path that appears twice', async () => {
      const text = encodeBackup(header, [
        { path: 'a.txt', mode: 0o644, data: Buffer.from('one') },
        { path: 'a.txt', mode: 0o644, data: Buffer.from('two') },
      ]).text;

      expect(await backupVerifyCommand(writeArchive('repeat.ndjson', text))).toBe(1);
      expect(errored.join('\n')).toMatch(/record 2 repeats path a\.txt/);
    });

    it.each([0o1000, -1])('rejects a file mode of %i', async (mode) => {
      const text = encodeBackup(header, [{ path: 'a.txt', mode, data: Buffer.from('x') }]).text;

      expect(await backupVerifyCommand(writeArchive(`mode-${mode}.ndjson`, text))).toBe(1);
      expect(errored.join('\n')).toMatch(/record 1 has a bad mode/);
    });

    it('rejects a path that would leave the restore root', async () => {
      const text = encodeBackup(
        { createdAt: '2026-12-18T00:00:00.000Z', omcVersion: '0.0.0', projectId: 'p' },
        [{ path: '../escape.txt', mode: 0o644, data: Buffer.from('x') }],
      ).text;

      expect(await backupVerifyCommand(writeArchive('escape.ndjson', text))).toBe(1);
      expect(errored.join('\n')).toMatch(/record 1 has an unsafe path/);
    });
  });

  describe('archive limit', () => {
    it('encodeBackup refuses a text one byte over the limit, and encodes a text of exactly the limit whole', () => {
      const header = { createdAt: '2026-12-18T00:00:00.000Z', omcVersion: '0.0.0', projectId: 'p' };
      const files = [{ path: 'a.txt', mode: 0o644, data: Buffer.from('abc') }];
      const whole = encodeBackup(header, files).text;
      const size = Buffer.byteLength(whole);

      expect(encodeBackup(header, files, size).text).toBe(whole);
      expect(() => encodeBackup(header, files, size - 1)).toThrow(`over the archive limit of ${size - 1} bytes`);
    });
  });

  describe('restore and receipt', () => {
    async function archiveFile(): Promise<string> {
      const { code, file } = await exportTo('restore-src.ndjson');
      expect(code).toBe(0);
      return file;
    }

    it('lists the plan and writes nothing without --execute', async () => {
      const file = await archiveFile();
      const destination = join(root, 'dry');

      expect(await backupRestoreCommand(file, { destination, cwd, env })).toBe(0);
      expect(existsSync(destination)).toBe(false);
      expect(logged.join('\n')).toMatch(/dry run: nothing written/);
    });

    it('restores each file with the exact mode it had, under a permissive and a restrictive umask', async () => {
      write(join(omcRoot, 'private.txt'), 'secret\n');
      chmodSync(join(omcRoot, 'private.txt'), 0o600);
      write(join(omcRoot, 'script.sh'), '#!/bin/sh\n');
      chmodSync(join(omcRoot, 'script.sh'), 0o755);
      write(join(omcRoot, 'readonly.txt'), 'ro\n');
      chmodSync(join(omcRoot, 'readonly.txt'), 0o400);
      const file = await archiveFile();
      const expected = { 'private.txt': 0o600, 'script.sh': 0o755, 'readonly.txt': 0o400 };

      for (const mask of [0o022, 0o077]) {
        const previous = process.umask(mask);
        try {
          const destination = join(root, `restored-umask-${mask.toString(8)}`);
          expect(await backupRestoreCommand(file, { destination, execute: true, cwd, env })).toBe(0);
          for (const [name, mode] of Object.entries(expected)) {
            expect(statSync(join(destination, name)).mode & 0o777).toBe(mode);
          }
        } finally {
          process.umask(previous);
        }
      }
    });

    it('restores the files and writes the receipt', async () => {
      const file = await archiveFile();
      const destination = join(root, 'restored');

      expect(await backupRestoreCommand(file, { destination, execute: true, cwd, env })).toBe(0);
      expect(readFileSync(join(destination, 'plans', 'p.md'), 'utf8')).toBe('# plan\n');
      expect(readFileSync(join(destination, 'state', 'sessions', 's1', 'ralph-state.json'), 'utf8')).toBe('{"active":true}');
      expect(readFileSync(join(destination, 'omc-config', 'omc-config.json'), 'utf8')).toContain('[redacted]');
      expect(existsSync(join(destination, 'verified-restore.json'))).toBe(true);
      expect(readFileSync(join(claudeDir, '.omc-config.json'), 'utf8')).toContain('123:abc');
      expect(await backupReceiptCommand(destination)).toBe(0);
      expect(logged).toContain('verified');
    });

    it('restores a file split into parts byte for byte', async () => {
      const big = randomBytes(PART_BYTES + 10);
      write(join(omcRoot, 'big.bin'), big);
      const file = await archiveFile();
      const destination = join(root, 'big');

      expect(await backupRestoreCommand(file, { destination, execute: true, cwd, env })).toBe(0);
      expect(readFileSync(join(destination, 'big.bin')).equals(big)).toBe(true);
    });

    it('refuses a destination that is not empty, so a second restore fails', async () => {
      const file = await archiveFile();
      const destination = join(root, 'twice');

      expect(await backupRestoreCommand(file, { destination, execute: true, cwd, env })).toBe(0);
      expect(await backupRestoreCommand(file, { destination, execute: true, cwd, env })).toBe(1);
      expect(errored.join('\n')).toMatch(/not empty/);
    });

    it('refuses the active state root and anything inside it', async () => {
      const file = await archiveFile();

      expect(await backupRestoreCommand(file, { destination: omcRoot, execute: true, cwd, env })).toBe(1);
      expect(await backupRestoreCommand(file, { destination: join(omcRoot, 'inside'), execute: true, cwd, env })).toBe(1);
      expect(errored.join('\n')).toMatch(/active state root/);
    });

    it('refuses a destination that reaches the active state root through a symlink, writing nothing', async () => {
      const file = await archiveFile();
      const alias = join(root, 'alias');
      symlinkSync(omcRoot, alias);
      const destination = join(alias, 'sub');

      expect(await backupRestoreCommand(file, { destination, execute: true, cwd, env })).toBe(1);
      expect(existsSync(join(omcRoot, 'sub'))).toBe(false);
      expect(errored.join('\n')).toMatch(/active state root/);
    });

    it('refuses an archive that names a restore bookkeeping file, writing nothing', async () => {
      const text = encodeBackup(
        { createdAt: '2026-12-18T00:00:00.000Z', omcVersion: '0.0.0', projectId: 'p' },
        [{ path: 'restore-intent.json', mode: 0o644, data: Buffer.from('x') }],
      ).text;
      const file = join(root, 'reserved.ndjson');
      writeFileSync(file, text);
      const destination = join(root, 'reserved');

      expect(await backupRestoreCommand(file, { destination, execute: true, cwd, env })).toBe(1);
      expect(existsSync(destination)).toBe(false);
    });

    it('reports a directory without a receipt as incomplete or absent', async () => {
      const dir = join(root, 'partial');
      mkdirSync(dir);

      expect(await backupReceiptCommand(dir)).toBe(1);
      expect(logged).toContain('absent');
      write(join(dir, 'restore-intent.json'), '{}\n');
      expect(await backupReceiptCommand(dir)).toBe(1);
      expect(logged).toContain('incomplete');
    });
  });

  describe('compare', () => {
    const lastLog = (): string => logged[logged.length - 1] ?? '';

    it('lists what changed between an archive and a restored copy', async () => {
      const { file } = await exportTo('cmp.ndjson');
      const destination = join(root, 'cmp-restored');
      expect(await backupRestoreCommand(file, { destination, execute: true, cwd, env })).toBe(0);

      expect(await backupCompareCommand(file, destination)).toBe(0);
      expect(JSON.parse(lastLog())).toEqual({ added: [], removed: [], changed: [] });

      writeFileSync(join(destination, 'notepad.md'), 'edited\n');
      writeFileSync(join(destination, 'extra.md'), 'new\n');
      rmSync(join(destination, 'plans', 'p.md'));
      expect(await backupCompareCommand(file, destination)).toBe(0);
      expect(JSON.parse(lastLog())).toEqual({
        added: ['extra.md'],
        removed: ['plans/p.md'],
        changed: ['notepad.md'],
      });
    });

    it('compares two archives by their content', async () => {
      const first = await exportTo('first.ndjson');
      writeFileSync(join(omcRoot, 'notepad.md'), 'edited\n');
      const second = await exportTo('second.ndjson');

      expect(await backupCompareCommand(first.file, second.file)).toBe(0);
      expect(JSON.parse(lastLog())).toEqual({ added: [], removed: [], changed: ['notepad.md'] });
    });

    it('refuses an archive that fails verification', async () => {
      const bad = join(root, 'bad.ndjson');
      writeFileSync(bad, 'not an archive\n');

      expect(await backupCompareCommand(bad, bad)).toBe(1);
      expect(errored.join('\n')).toMatch(/backup compare failed/);
    });
  });
});

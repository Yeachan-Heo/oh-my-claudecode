// Repro for the export branch of the profile command (src/cli/commands/profile.ts, redactSettings).
// The export promises to drop credentials; these env values are credentials that the current
// SECRET_KEY_PATTERN and hasCredentials do not match.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { profileCommand } from '../commands/profile.js';

let work: string;
let savedRoot: string | undefined;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 's5964-n2-profile-'));
  savedRoot = process.env.OMC_PROFILES_DIR;
  process.env.OMC_PROFILES_DIR = join(work, 'profiles');
});

afterEach(() => {
  if (savedRoot === undefined) delete process.env.OMC_PROFILES_DIR;
  else process.env.OMC_PROFILES_DIR = savedRoot;
  rmSync(work, { recursive: true, force: true });
});

/** Exports profile "alpha" whose settings.json holds `settings`; returns the settings.json text from the archive. */
async function exportSettings(settings: unknown): Promise<string> {
  const profile = join(work, 'profiles', 'alpha');
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, 'settings.json'), JSON.stringify(settings));
  const archive = join(work, 'alpha.tgz');

  await profileCommand({ runSetup: () => 0 }).parseAsync(['export', 'alpha', archive], { from: 'user' });

  const unpacked = join(work, 'unpacked');
  mkdirSync(unpacked);
  execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
  return readFileSync(join(unpacked, 'alpha', 'settings.json'), 'utf8');
}

/** One PreToolUse hook group with `command`, plus a second, innocent hook in the same group. */
function hookSettings(command: string): unknown {
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [
            { type: 'command', command },
            { type: 'command', command: './format.sh' },
          ],
        },
      ],
    },
  };
}

describe('omc profile export drops webhook, DSN, PAT and cookie env values', () => {
  it.each([
    ['SLACK_WEBHOOK_URL', 'https://hooks.example/services/T000/B000/SECRET-WEBHOOK-VALUE'],
    ['SENTRY_DSN', 'https://pub-key@o1.ingest.example/1'],
    ['GITHUB_PAT', 'ghp_SECRET-PAT-VALUE'],
    ['SESSION_COOKIE', 'COOKIE-SECRET-VALUE'],
  ])('removes %s with its value from the exported settings.json', async (key, value) => {
    const settings = await exportSettings({ env: { [key]: value, MAX_OUTPUT_TOKENS: '4000' } });
    expect(settings).not.toContain(value);
    expect(settings).not.toContain(key);
    // Control: a non-secret env value survives the export.
    expect(settings).toContain('MAX_OUTPUT_TOKENS');
  });
});

describe('omc profile export drops env names that dev dropped without a separator', () => {
  it.each([
    ['apiKey', 'K1-APIKEY-CAMEL'],
    ['APIKEY', 'K1-APIKEY-UPPER'],
    ['OPENAI_APIKEY', 'K1-OPENAI-APIKEY'],
    ['PGPASSWORD', 'K1-PGPASSWORD'],
    ['GHTOKEN', 'K1-GHTOKEN'],
    ['accessToken', 'K1-ACCESS-TOKEN'],
    ['clientSecret', 'K1-CLIENT-SECRET'],
    ['LANGFUSE_SECRETKEY', 'K1-LANGFUSE-SECRETKEY'],
    ['npm_config__authToken', 'K1-NPM-AUTHTOKEN'],
  ])('removes %s with its value from the exported settings.json', async (key, value) => {
    const settings = await exportSettings({ env: { [key]: value, MAX_OUTPUT_TOKENS: '4000' } });
    expect(settings).not.toContain(value);
    expect(settings).not.toContain(key);
    // Control: a non-secret env value survives the export.
    expect(settings).toContain('MAX_OUTPUT_TOKENS');
  });
});

describe('omc profile export keeps env names that only contain a secret word', () => {
  it('keeps COOKIE_JAR_PATH and WEBHOOK_TIMEOUT_MS', async () => {
    const settings = await exportSettings({ env: { COOKIE_JAR_PATH: '/tmp/jar', WEBHOOK_TIMEOUT_MS: '5000' } });
    expect(settings).toContain('COOKIE_JAR_PATH');
    expect(settings).toContain('WEBHOOK_TIMEOUT_MS');
  });
});

describe('omc profile export drops secrets from hook commands', () => {
  it.each([
    [
      'bearer token in a curl header',
      'curl -sS -H "Authorization: Bearer HOOK-SECRET-BEARER-VALUE" https://hooks.example/notify',
      'HOOK-SECRET-BEARER-VALUE',
    ],
    [
      'webhook URL assigned inline',
      'SLACK_WEBHOOK_URL=https://hooks.example/services/HOOK-SECRET-WEBHOOK-VALUE ./notify.sh',
      'HOOK-SECRET-WEBHOOK-VALUE',
    ],
    [
      'webhook URL as an argument',
      'curl -sS -X POST -d @msg.json https://hooks.slack.com/services/ARG-WEBHOOK-SECRET/B0/XYZ',
      'ARG-WEBHOOK-SECRET',
    ],
    ['token as a flag value', './deploy.sh --token FLAG-TOKEN-SECRET', 'FLAG-TOKEN-SECRET'],
    ['api key as a flag value', './deploy.sh --api-key=FLAG-APIKEY-SECRET', 'FLAG-APIKEY-SECRET'],
    [
      'api key in a custom header',
      'curl -sS -H "X-API-Key: HEADER-APIKEY-SECRET" https://api.example/notify',
      'HEADER-APIKEY-SECRET',
    ],
    ['password for curl -u', 'curl -sS -u user:CURL-USER-SECRET https://api.example/notify', 'CURL-USER-SECRET'],
    ['password in the URL', 'curl -sS https://user:URL-PASSWORD-SECRET@api.example/notify', 'URL-PASSWORD-SECRET'],
    ['password for curl -su', 'curl -su admin:CURL-SU-SECRET https://api.example/notify', 'CURL-SU-SECRET'],
    ['password for curl -sSu', 'curl -sSu user:CURL-SSU-SECRET https://api.example/notify', 'CURL-SSU-SECRET'],
    ['password glued to curl -u', 'curl -uuser:CURL-GLUED-SECRET https://api.example/notify', 'CURL-GLUED-SECRET'],
    ['env assignment inside double quotes', 'docker run -e "API_KEY=ENV-QUOTED-SECRET" img', 'ENV-QUOTED-SECRET'],
    ['env flag with an assignment', 'docker run --env=API_TOKEN=ENV-FLAG-SECRET img', 'ENV-FLAG-SECRET'],
    ['assignment inside bash -c', 'bash -c "API_TOKEN=BASHC-SECRET ./x"', 'BASHC-SECRET'],
    ['token in a URL query', 'curl -sS "https://hooks.example/notify?token=QUERY-TOKEN-SECRET"', 'QUERY-TOKEN-SECRET'],
    ['api key in a URL query', 'curl -sS "https://api.example/notify?api_key=QUERY-APIKEY-SECRET"', 'QUERY-APIKEY-SECRET'],
    ['api key flag with an underscore', './deploy.sh --api_key=UNDERSCORE-SECRET', 'UNDERSCORE-SECRET'],
    ['camelCase token flag', './deploy.sh --accessToken=CAMEL-SECRET', 'CAMEL-SECRET'],
    ['curl -u after a quoted URL', 'curl "https://a?x=1&y=2" -u admin:QUOTED-URL-PW', 'QUOTED-URL-PW'],
    ['curl -u after a quoted header with a semicolon', 'curl -H "Accept: a; q=1" -u admin:SEMICOLON-PW u', 'SEMICOLON-PW'],
    ['curl -u after a continued line', 'curl -sS https://x \\\n  -u admin:CONTINUED-PW', 'CONTINUED-PW'],
    ['curl -u with a quoted password', 'curl -u admin:"QUOTED-PW" u', 'QUOTED-PW'],
    ['curl -u with a single-quoted password', "curl -u admin:'SINGLE-PW' u", 'SINGLE-PW'],
    ['curl -u after a command substitution user', 'curl -sS -u $(whoami):SUBST-PW https://api.example/notify', 'SUBST-PW'],
    ['numeric token flag', './deploy.sh --token 12345678', '12345678'],
    ['numeric api key flag', './deploy.sh --api-key 87654321', '87654321'],
    ['numeric password flag with equals', './deploy.sh --password=20251225', '20251225'],
    ['numeric quoted password flag', './deploy.sh --password="123456"', '123456'],
    ['numeric token assignment', 'TOKEN=24681012 ./x', '24681012'],
    ['wget header with an equals sign', 'wget --header=X-API-Key:HEADER-EQ-SECRET u', 'HEADER-EQ-SECRET'],
    ['Bearer with a default value', 'curl -sS -H "Authorization: Bearer ${T:-sk-live}" https://api.example/notify', 'sk-live'],
    ['discord webhook path', 'curl -sS https://discord.com/api/v10/webhooks/DISCORD-HOOK-SECRET/x', 'DISCORD-HOOK-SECRET'],
    ['slack trigger URL', 'curl -sS https://hooks.slack.com/triggers/TRIGGER-SECRET/abc', 'TRIGGER-SECRET'],
    ['bearer literal after the Authorization name', 'curl -H "Authorization: Bearer secret_AbC123xyz" "$URL"', 'secret_AbC123xyz'],
    ['X-API-Key literal with a variable after it', 'curl -H "X-API-Key: sb_secret_AbC123" "$URL"', 'sb_secret_AbC123'],
    ['literal token assigned before a variable', 'NOTION_TOKEN=secret_AbC123xyz "$CLAUDE_PROJECT_DIR"/sync.sh', 'secret_AbC123xyz'],
    ['password assigned before a variable', 'PGPASSWORD=password123 $PSQL -c x', 'password123'],
    ['password flag before a quoted variable', './deploy.sh --password mysecret "$HOST"', 'mysecret'],
    ['token flag with a literal and a variable', './x --token secret-abc $URL', 'secret-abc'],
    ['bearer literal before a variable', 'curl -H "Authorization: Bearer secret_abc $X" u', 'secret_abc'],
    ['literal glued after a variable in a bearer header', 'curl -H "Authorization: Bearer $A-literal" u', '$A-literal'],
    ['literal glued after a variable in a bearer header, dash', 'curl -H "Authorization: Bearer $P-literal" u', '$P-literal'],
    ['literal glued after a braced variable in a bearer header', 'curl -H "Authorization: Bearer ${PREFIX}sk-live-9f8e7d" u', 'sk-live-9f8e7d'],
    ['literal glued after a variable in a quoted flag', 'curl --token "${P}ghp_AbC123" u', 'ghp_AbC123'],
    ['literal glued after a variable in an assignment', 'TOKEN=$X"S3CRET" ./x', 'S3CRET'],
    ['auth assignment', 'REDIS_AUTH=s3cr3t ./x', 's3cr3t'],
    ['basic auth assignment', 'BASIC_AUTH=admin:hunter2 ./x', 'hunter2'],
    ['headers assignment', 'OTEL_EXPORTER_OTLP_HEADERS=x-honeycomb-team=abc123 claude', 'abc123'],
    ['double underscore auth assignment', 'NPM_CONFIG__AUTH=dXNlcjpwYXNz npm i', 'dXNlcjpwYXNz'],
    ['password for curl -u before a variable URL', 'curl -u admin:password123 "$URL"', 'password123'],
    ['password for curl -sS -u with a variable URL', 'curl -sS -u elastic:MySecretPw $ES_URL', 'MySecretPw'],
    ['token for curl --user before a variable URL', 'curl --user ci:tokenAbc123 "$URL"', 'tokenAbc123'],
    ['password for curl -u with a bare variable URL', 'curl -u admin:Pat2024 $URL', 'Pat2024'],
    ['literal glued after a variable in a psql password', 'PGPASSWORD="$PREFIX@2024" psql', '@2024'],
    ['literal glued after a variable in a curl token', 'curl --token "$P@S3CRET" u', '@S3CRET'],
  ])('removes the secret of a hook command (%s) and keeps the innocent hook', async (_label, command, secret) => {
    const settings = await exportSettings(hookSettings(command));
    expect(settings).not.toContain(secret);
    // Control: the second hook of the same group has no secret and survives.
    expect(settings).toContain('./format.sh');
  });

  it('reports the removed hook by event and matcher, without its command text', async () => {
    const secret = 'HOOK-SECRET-REPORT-VALUE';
    const command = `SLACK_WEBHOOK_URL=https://hooks.example/services/${secret} ./notify.sh`;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let printed = '';
    try {
      await exportSettings(hookSettings(command));
      printed = log.mock.calls.map((args) => args.join(' ')).join('\n');
    } finally {
      log.mockRestore();
    }
    expect(printed).toContain('hook PreToolUse matcher Bash');
    expect(printed).not.toContain(secret);
  });
});

describe('omc profile export finds a long run of secret words without delay', () => {
  it('removes the hook in under ten seconds', async () => {
    const started = performance.now();
    const settings = await exportSettings(hookSettings('secret-'.repeat(200)));
    expect(performance.now() - started).toBeLessThan(10000);
    expect(settings).not.toContain('secret-secret-');
  });
});

describe('omc profile export drops secrets from http hooks', () => {
  it.each([
    ['URL with a password', { url: 'https://user:HTTP-URL-PASSWORD@api.example/notify' }, 'HTTP-URL-PASSWORD'],
    ['webhook URL', { url: 'https://hooks.slack.com/services/HTTP-WEBHOOK-SECRET/B0/XYZ' }, 'HTTP-WEBHOOK-SECRET'],
    ['X-API-Key header', { headers: { 'X-API-Key': 'HTTP-HEADER-SECRET' } }, 'HTTP-HEADER-SECRET'],
    ['Authorization header', { headers: { Authorization: 'Bearer HTTP-BEARER-SECRET' } }, 'HTTP-BEARER-SECRET'],
  ])('removes the http hook whose %s carries the secret', async (_label, fields, secret) => {
    const settings = await exportSettings({
      hooks: {
        PostToolUse: [
          { hooks: [{ type: 'http', ...fields }, { type: 'command', command: './format.sh' }] },
        ],
      },
    });
    expect(settings).not.toContain(secret);
    // Control: the command hook of the same group survives.
    expect(settings).toContain('./format.sh');
  });
});

describe('omc profile export keeps hooks without a literal secret', () => {
  it.each([
    ['cookie jar path assigned inline', 'COOKIE_JAR_PATH=/tmp/jar ./notify.sh'],
    [
      'authorization header from a shell variable',
      'curl -sS -H "Authorization: Bearer $GH_TOKEN" https://hooks.example/notify',
    ],
    ['token assigned from a braced variable', 'SLACK_TOKEN=${SLACK_TOKEN} ./notify.sh'],
    ['date -u in an echoed timestamp', 'echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) done" >> hook.log'],
    ['date -u with a format', 'date -u +%H:%M'],
    ['variable concatenation in an assignment', 'TOKEN="$A$B" ./x'],
    ['variable concatenation in a curl bearer header', 'curl -H "Authorization: Bearer ${A}${B}" u'],
    ["quoted variable after a literal bearer prefix", "curl -H 'Authorization: Bearer '\"$T\" u"],
    ['api key variable in a curl header', 'curl -H "Authorization: ApiKey $ES_API_KEY" u'],
    ['docker run --user', 'docker run --user 1000:1000 img lint'],
    ['token variable with an empty default in a test', '[ -n "${SLACK_TOKEN:-}" ] && ./notify.sh'],
    ['token variable with an empty default before &&', 'test -n "${GITHUB_TOKEN:-}" && ./x.sh'],
    ['token variable with an empty default in a curl header', 'curl -sS -H "Authorization: Bearer ${GH_TOKEN:-}" https://hooks.example/notify'],
    ['git push URL whose user is a token name', 'git push https://x-access-token:${GITHUB_TOKEN}@github.com/o/r.git'],
    ['numeric max-token flag', './lint.sh --max-token 100'],
    ['keys inside names', 'grep "primaryKey=id" f && ./x --set partitionKey=id'],
    ['key= inside a flag value', './lint.sh --sort=key=name --filter="turkey=1"'],
    ['assignments that contain key-like words', 'MONKEY=1 HOTKEY=ctrl+a ./x'],
    ['date -u in a curl body', 'curl -s -d "t=$(date -u +%H:%M)" "$URL"'],
    ['date -u in a JSON curl body', 'curl -d "{\\"at\\":\\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\\"}" "$URL"'],
    ['curl -u with variables', 'curl -s -u $USER:"$PASS" https://api.example/notify'],
    ['curl --user-agent with a colon', 'curl --user-agent=Mozilla:5 https://api.example/notify'],
    ['DSN name with its own variable', 'SENTRY_DSN=$SENTRY_DSN ./x'],
    ['PAT name with a quoted variable', 'GITHUB_PAT="$T" ./x'],
    ['cookie name with a variable', 'SESSION_COOKIE=$C ./x'],
    ['cookie header with a variable', 'curl -H "Cookie: $C" u'],
  ])('keeps the hook (%s)', async (_label, command) => {
    const settings = JSON.parse(await exportSettings(hookSettings(command))) as {
      hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(settings.hooks.PreToolUse[0].hooks.map((hook) => hook.command)).toContain(command);
  });
});

describe('omc profile export omits a hook it cannot tell apart from one with a credential', () => {
  it.each([
    ['flag names that end in key', './lint.sh --sort-key=name --cache-key=x'],
    ['glob argument', './scan.sh --pat=*.ts'],
    ['webhook timeout assigned inline', 'WEBHOOK_TIMEOUT_MS=5000 ./notify.sh'],
    ['token assigned from a command substitution', 'SLACK_TOKEN=$(cat ~/.slack-token) ./notify.sh'],
    ['backtick command substitution as a flag value', './deploy.sh --token `cat ~/.deploy-token`'],
    ['backtick command substitution as an assignment', 'SLACK_TOKEN=`cat ~/.slack-token` ./notify.sh'],
    ['token read from a redirect', 'gh auth login --with-token < ~/.gh-token'],
    ['token in a docker volume path', 'docker run -v /run/secrets/token:/run/token:ro img lint'],
    ['no-password flag', 'psql --no-password -h localhost'],
    ['hide-password flag', 'x --hide-password -v'],
  ])('omits the hook (%s)', async (_label, command) => {
    const settings = JSON.parse(await exportSettings(hookSettings(command))) as {
      hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    const commands = settings.hooks.PreToolUse[0].hooks.map((hook) => hook.command);
    expect(commands).not.toContain(command);
    // Control: the second hook of the same group has no secret and survives.
    expect(commands).toContain('./format.sh');
  });
});

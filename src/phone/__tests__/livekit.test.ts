import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandResult, RunCommand } from '../python-env.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { phonePaths } from '../paths.js';
import { readSecrets, writeSecrets } from '../secrets.js';
import {
  installLivekit,
  isOwnLivekitUrl,
  keysForLivekit,
  type LivekitIo,
  livekitDir,
  livekitStatus,
  ownLivekitKeys,
  ownLivekitKeysFor,
  removeLivekit,
  renderTemplate,
  sipExposureFromUfw,
  startLivekit,
  stopLivekit,
  TEMPLATE_SYMBOLS,
  twilioFirewallRules,
} from '../livekit.js';

const ENV_KEYS = ['OMC_HOME', 'PATH'] as const;
const saved: Record<string, string | undefined> = {};
let root: string;
let templates: string;

interface Call {
  command: string;
  args: string[];
  cwd: string | undefined;
  env: NodeJS.ProcessEnv | undefined;
}

/** Records every command. Answers come from `answer`; an unanswered command succeeds with no output. */
class FakeRun {
  readonly calls: Call[] = [];
  /** Every container reads as exited until `up` runs, then as running; a test can say otherwise. */
  answer: (command: string, args: string[]) => Partial<CommandResult> = (command, args) =>
    command === 'docker' && args[0] === 'inspect'
      ? { stdout: this.calls.some((call) => call.args.includes('up')) ? 'running\n' : 'exited\n' }
      : {};

  readonly run: RunCommand = async (command, args, options) => {
    this.calls.push({ command, args: [...args], cwd: options?.cwd, env: options?.env });
    return { code: 0, stdout: '', stderr: '', ...this.answer(command, args) };
  };

  /** Every argument and environment value of every call, as one string. */
  allOutboundText(): string {
    return JSON.stringify(this.calls);
  }
}

function fakeIo(options: { platform?: NodeJS.Platform; busy?: string[]; run?: FakeRun } = {}): { io: LivekitIo; fake: FakeRun } {
  const fake = options.run ?? new FakeRun();
  const busy = new Set(options.busy ?? []);
  const io: LivekitIo = {
    platform: options.platform ?? 'linux',
    run: fake.run,
    portBusy: async (port, protocol) => busy.has(`${port}/${protocol}`),
    templateDir: templates,
  };
  return { io, fake };
}

/** Templates with the three symbols, as the real ones use them, plus a compose file. */
function writeTemplates(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'compose.yaml'), 'services:\n  redis:\n    container_name: omc-phone-redis\n');
  writeFileSync(join(dir, 'livekit.yaml.tpl'), 'keys:\n  {{API_KEY}}: "{{API_SECRET}}"\nredis:\n  password: "{{REDIS_PASSWORD}}"\n');
  writeFileSync(join(dir, 'sip.yaml.tpl'), 'api_key: {{API_KEY}}\napi_secret: {{API_SECRET}}\nredis_password: {{REDIS_PASSWORD}}\n');
  writeFileSync(join(dir, 'redis.conf.tpl'), 'bind 127.0.0.1\nrequirepass "{{REDIS_PASSWORD}}"\n');
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

/** The secret values a test must never see in output or arguments. */
function secretValues(): string[] {
  const own = ownLivekitKeys();
  const redis = /^requirepass "([^"]+)"$/m.exec(readFileSync(join(livekitDir(), 'redis.conf'), 'utf8'))?.[1] ?? '';
  return [own?.apiKey ?? '', own?.apiSecret ?? '', redis];
}

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-phone-livekit-')));
  process.env.OMC_HOME = join(root, 'omc');
  templates = join(root, 'templates');
  writeTemplates(templates);
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('platform', () => {
  it.each(['darwin', 'win32'] as const)('refuses on %s, names LiveKit Cloud, and touches nothing', async (platform) => {
    const { io, fake } = fakeIo({ platform });

    const install = await installLivekit(io);
    const start = await startLivekit(io);

    expect(install).toEqual({ ok: false, message: expect.stringContaining('LiveKit Cloud') });
    expect(start).toEqual({ ok: false, message: expect.stringContaining('LiveKit Cloud') });
    expect(fake.calls).toEqual([]);
    expect(existsSync(phonePaths().root)).toBe(false);
  });
});

describe('ports', () => {
  it.each(['5060/tcp', '5060/udp', '6379/tcp', '7880/tcp', '7881/tcp'])('stops the install when %s is busy, with no file written', async (busy) => {
    const { io } = fakeIo({ busy: [busy] });

    const result = await installLivekit(io);

    expect(result).toEqual({ ok: false, message: expect.stringContaining(busy) });
    expect(existsSync(phonePaths().root)).toBe(false);
    expect(existsSync(livekitDir())).toBe(false);
  });

  it('does not treat the own running sip container as a busy port', async () => {
    const { io, fake } = fakeIo({ busy: ['5060/tcp', '5060/udp'] });
    fake.answer = (command, args) =>
      command === 'docker' && args.includes('omc-phone-sip') ? { stdout: 'running\n' } : {};

    const result = await installLivekit(io);

    expect(result.ok).toBe(true);
  });
});

describe('installLivekit', () => {
  it('writes the files with mode 0600, the own keys included', async () => {
    const { io } = fakeIo();

    const result = await installLivekit(io);

    expect(result.ok).toBe(true);
    if (process.platform === 'win32') return;
    for (const path of [
      join(livekitDir(), 'livekit.yaml'),
      join(livekitDir(), 'sip.yaml'),
      join(livekitDir(), 'redis.conf'),
      join(livekitDir(), 'compose.yaml'),
      join(livekitDir(), 'keys.json'),
    ]) {
      expect(modeOf(path)).toBe(0o600);
    }
  });

  it('creates the Redis data folder with mode 0700 inside the LiveKit folder', async () => {
    const { io } = fakeIo();

    const result = await installLivekit(io);

    expect(result.ok).toBe(true);
    if (process.platform === 'win32') return;
    expect(statSync(join(livekitDir(), 'redis-data')).isDirectory()).toBe(true);
    expect(modeOf(join(livekitDir(), 'redis-data'))).toBe(0o700);
  });

  it('gives every compose call the owner ids in its environment', async () => {
    if (process.platform === 'win32') return;
    const { io, fake } = fakeIo();

    await installLivekit(io);
    await startLivekit(io);

    const composeCalls = fake.calls.filter((call) => call.args.includes('--file'));
    expect(composeCalls.length).toBeGreaterThan(0);
    for (const call of composeCalls) {
      expect(call.env).toMatchObject({
        OMC_PHONE_UID: String(process.getuid?.()),
        OMC_PHONE_GID: String(process.getgid?.()),
      });
    }
  });

  it('keeps keys and the Redis password out of the result, the arguments and the environment', async () => {
    const { io, fake } = fakeIo();

    const result = await installLivekit(io);

    expect(result.ok).toBe(true);
    const [apiKey, apiSecret, redis] = secretValues();
    const outbound = fake.allOutboundText();
    for (const value of [apiKey, apiSecret, redis]) {
      expect(value.length).toBeGreaterThan(0);
      expect(JSON.stringify(result)).not.toContain(value);
      expect(outbound).not.toContain(value);
    }
  });

  it('removes keys and the Redis password from failure messages', async () => {
    const { io, fake } = fakeIo();
    fake.answer = (command, args) => {
      if (command === 'docker' && args.includes('pull')) {
        const [apiKey, apiSecret, redis] = secretValues();
        return { code: 1, stderr: `pull refused ${apiKey} ${apiSecret} ${redis}\n` };
      }
      return {};
    };

    const result = await installLivekit(io);

    expect(result.ok).toBe(false);
    const [apiKey, apiSecret, redis] = secretValues();
    if (!result.ok) {
      expect(result.message).toContain('pull refused');
      for (const value of [apiKey, apiSecret, redis]) expect(result.message).not.toContain(value);
    }
  });

  it('keeps the LiveKit keys and the Redis password on a second install', async () => {
    const { io } = fakeIo();
    await installLivekit(io);
    const firstKeys = readFileSync(join(livekitDir(), 'keys.json'), 'utf8');
    const firstRedis = readFileSync(join(livekitDir(), 'redis.conf'), 'utf8');
    const firstLivekit = readFileSync(join(livekitDir(), 'livekit.yaml'), 'utf8');

    const second = await installLivekit(io);

    expect(second.ok).toBe(true);
    expect(readFileSync(join(livekitDir(), 'keys.json'), 'utf8')).toBe(firstKeys);
    expect(readFileSync(join(livekitDir(), 'redis.conf'), 'utf8')).toBe(firstRedis);
    expect(readFileSync(join(livekitDir(), 'livekit.yaml'), 'utf8')).toBe(firstLivekit);
  });

  it('refuses an unknown template symbol before writing anything', async () => {
    writeFileSync(join(templates, 'sip.yaml.tpl'), 'api_key: {{API_KEY}}\nother: {{UNKNOWN_THING}}\n');
    const { io } = fakeIo();

    const result = await installLivekit(io);

    expect(result).toEqual({ ok: false, message: 'unknown template symbol: UNKNOWN_THING' });
    expect(existsSync(livekitDir())).toBe(false);
    expect(existsSync(phonePaths().secretsFile)).toBe(false);
  });

  it('returns the Twilio firewall rules as text and applies none', async () => {
    const { io, fake } = fakeIo();

    const result = await installLivekit(io);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.firewallRules).toBe(twilioFirewallRules());
    expect(result.firewallRules).toContain('54.172.60.0/30');
    expect(result.firewallRules).toContain('177.71.206.192/30');
    expect(result.firewallRules).toContain('ufw allow from 54.172.60.0/30 to any port 5060 proto udp');
    expect(fake.calls.every((call) => call.command === 'docker')).toBe(true);
  });
});

describe('renderTemplate', () => {
  const values = { API_KEY: 'APIabc', API_SECRET: 'Sdef', REDIS_PASSWORD: 'Rghi' };

  it('fills the three symbols', () => {
    expect(renderTemplate('{{API_KEY}} {{API_SECRET}} {{REDIS_PASSWORD}}', values)).toBe('APIabc Sdef Rghi');
  });

  it.each(['{{ API_KEY }}', '{{NOPE}}', '{{API_KEY}', '{{}}'])('rejects %s', (text) => {
    expect(() => renderTemplate(text, values)).toThrow(/unknown template symbol|unclosed/);
  });

  it('lists exactly the three symbols', () => {
    expect([...TEMPLATE_SYMBOLS].sort()).toEqual(['API_KEY', 'API_SECRET', 'REDIS_PASSWORD']);
  });
});

describe('shipped templates', () => {
  it('use only the allowed symbols', () => {
    const dir = fileURLToPath(new URL('../../../scripts/phone/livekit', import.meta.url));
    for (const name of ['livekit.yaml.tpl', 'sip.yaml.tpl', 'redis.conf.tpl']) {
      const text = readFileSync(join(dir, name), 'utf8');
      for (const match of text.matchAll(/\{\{([^{}]*)\}\}/g)) {
        expect(TEMPLATE_SYMBOLS as readonly string[]).toContain(match[1]);
      }
    }
  });

  it('mounts the config files and the Redis data folder that the install writes', () => {
    const compose = readFileSync(fileURLToPath(new URL('../../../scripts/phone/livekit/compose.yaml', import.meta.url)), 'utf8');
    for (const mount of ['./redis.conf:', './livekit.yaml:', './sip.yaml:', './redis-data:/data']) {
      expect(compose).toContain(mount);
    }
  });
});

describe('sipExposureFromUfw', () => {
  it('reads an active firewall that allows port 5060 from anywhere as open', () => {
    const output = 'Status: active\n\nTo                         Action      From\n5060/udp                   ALLOW IN    Anywhere\n';
    expect(sipExposureFromUfw(output)).toBe('open');
  });

  it('reads a default-allow firewall as open', () => {
    expect(sipExposureFromUfw('Status: active\nDefault: allow (incoming), allow (outgoing)\n')).toBe('open');
  });

  it('reads a default-deny firewall without a port 5060 rule for everyone as restricted', () => {
    expect(sipExposureFromUfw('Status: active\nDefault: deny (incoming), allow (outgoing)\n\n22/tcp ALLOW Anywhere\n')).toBe('restricted');
  });

  it('reads an inactive or unreadable firewall as unknown', () => {
    expect(sipExposureFromUfw('Status: inactive\n')).toBe('unknown');
    expect(sipExposureFromUfw('')).toBe('unknown');
  });
});

describe('livekitStatus', () => {
  it('warns when port 5060 is open to all addresses', async () => {
    const { io, fake } = fakeIo();
    await installLivekit(io);
    fake.answer = (command, args) => {
      if (command === 'docker' && args[0] === 'inspect') return { stdout: 'exited\n' };
      if (command === 'ufw') return { stdout: 'Status: active\nDefault: deny (incoming)\n5060/tcp ALLOW Anywhere\n' };
      return {};
    };

    const status = await livekitStatus(io);

    expect(status.sip5060).toBe('open');
    expect(status.warnings.join('\n')).toMatch(/Port 5060 is open to all addresses/);
  });

  it('says it cannot tell when the firewall cannot be read', async () => {
    const { io, fake } = fakeIo();
    await installLivekit(io);
    fake.answer = (command) => (command === 'ufw' ? { code: 1, stderr: 'not found' } : {});

    const status = await livekitStatus(io);

    expect(status.sip5060).toBe('unknown');
    expect(status.warnings.join('\n')).toMatch(/Cannot tell whether the firewall lets port 5060 in/);
  });

  it('gives no firewall warning when port 5060 is restricted', async () => {
    const { io, fake } = fakeIo();
    await installLivekit(io);
    fake.answer = (command) =>
      command === 'ufw' ? { stdout: 'Status: active\nDefault: deny (incoming)\n' } : {};

    const status = await livekitStatus(io);

    expect(status.sip5060).toBe('restricted');
    expect(status.warnings).toEqual([]);
  });

  it('reports which containers run', async () => {
    const { io, fake } = fakeIo();
    await installLivekit(io);
    fake.answer = (command, args) =>
      command === 'docker' && args.includes('omc-phone-redis') ? { stdout: 'running\n' } : { stdout: 'exited\n' };

    const status = await livekitStatus(io);

    expect(status.running).toEqual({ livekit: false, sip: false, redis: true });
  });
});

describe('start, stop and remove', () => {
  it('refuses to start before an install', async () => {
    const { io, fake } = fakeIo();

    const result = await startLivekit(io);

    expect(result).toEqual({ ok: false, message: 'LiveKit is not installed. Run omc phone livekit install first.' });
    expect(fake.calls.some((call) => call.args.includes('up'))).toBe(false);
  });

  it('starts the containers detached from the LiveKit folder', async () => {
    const { io, fake } = fakeIo();
    await installLivekit(io);

    const result = await startLivekit(io);

    expect(result).toEqual({ ok: true });
    const up = fake.calls.find((call) => call.args.includes('up'));
    expect(up?.args).toEqual(expect.arrayContaining(['--detach']));
    expect(up?.cwd).toBe(livekitDir());
  });

  it('stops without removing the files', async () => {
    const { io, fake } = fakeIo();
    await installLivekit(io);

    expect(await stopLivekit(io)).toEqual({ ok: true });
    expect(fake.calls.some((call) => call.args.includes('stop'))).toBe(true);
    expect(existsSync(join(livekitDir(), 'redis.conf'))).toBe(true);
  });

  it('removes the containers with their volume, then the folder', async () => {
    const { io, fake } = fakeIo();
    await installLivekit(io);

    expect(await removeLivekit(io)).toEqual({ ok: true });
    const down = fake.calls.find((call) => call.args.includes('down'));
    expect(down?.args).toEqual(expect.arrayContaining(['--volumes']));
    expect(existsSync(livekitDir())).toBe(false);
  });

  it('keeps the files when the containers cannot be removed', async () => {
    const { io, fake } = fakeIo();
    await installLivekit(io);
    fake.answer = (command, args) => (args.includes('down') ? { code: 1, stderr: 'daemon gone' } : {});

    const result = await removeLivekit(io);

    expect(result).toEqual({ ok: false, message: expect.stringContaining('daemon gone') });
    expect(existsSync(join(livekitDir(), 'redis.conf'))).toBe(true);
  });

  it('removes the containers of a folder that has compose.yaml but not every file of an install', async () => {
    const { io, fake } = fakeIo();
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'compose.yaml'), 'services: {}\n');

    expect(await removeLivekit(io)).toEqual({ ok: true });
    const down = fake.calls.find((call) => call.args.includes('down'));
    expect(down?.args).toEqual(expect.arrayContaining(['--volumes']));
    expect(existsSync(livekitDir())).toBe(false);
  });

  it('names the container that is not running after the start', async () => {
    const { io, fake } = fakeIo();
    await installLivekit(io);
    fake.answer = (command, args) =>
      command === 'docker' && args.includes('omc-phone-sip') ? { stdout: 'restarting\n' } : { stdout: 'running\n' };

    const result = await startLivekit(io);

    expect(result).toEqual({ ok: false, message: expect.stringMatching(/omc-phone-sip not running/) });
  });

  it('reports a failed stop with an unreadable keys file in place, without its content', async () => {
    const { io, fake } = fakeIo();
    await installLivekit(io);
    writeFileSync(join(livekitDir(), 'keys.json'), '{"apiKey": "own-api-key-0001" "apiSecret": "own-api-secret-0001"}');
    fake.answer = (command, args) => (args.includes('stop') ? { code: 1, stderr: 'daemon gone' } : {});

    const result = await stopLivekit(io);

    expect(result).toEqual({ ok: false, message: expect.stringContaining('daemon gone') });
    expect(JSON.stringify(result)).not.toContain('own-api-key-0001');
  });

  it('refuses to stop when nothing is installed, and runs no stop', async () => {
    const { io, fake } = fakeIo();

    expect(await stopLivekit(io)).toEqual({
      ok: false,
      message: 'LiveKit is not installed. Run omc phone livekit install first.',
    });
    expect(fake.calls.some((call) => call.args.includes('stop'))).toBe(false);
  });
});

describe('own keys and the Cloud keys', () => {
  it('never gives the Cloud keys to the own server, and keeps them in secrets.env', async () => {
    writeSecrets({ LIVEKIT_API_KEY: 'CloudKey0001', LIVEKIT_API_SECRET: 'CloudSecret0001' });
    const { io, fake } = fakeIo();

    expect((await installLivekit(io)).ok).toBe(true);

    const configs = ['livekit.yaml', 'sip.yaml'].map((name) => readFileSync(join(livekitDir(), name), 'utf8')).join('\n');
    expect(configs).not.toContain('CloudKey0001');
    expect(configs).not.toContain('CloudSecret0001');
    expect(readSecrets()).toEqual({ LIVEKIT_API_KEY: 'CloudKey0001', LIVEKIT_API_SECRET: 'CloudSecret0001' });
    expect(fake.allOutboundText()).not.toContain('CloudSecret0001');
  });

  it('keeps the own keys out of secrets.env, so a Cloud setup still asks for its own keys', async () => {
    const { io } = fakeIo();

    await installLivekit(io);

    expect(readSecrets()).not.toHaveProperty('LIVEKIT_API_KEY');
    expect(readSecrets()).not.toHaveProperty('LIVEKIT_API_SECRET');
    expect(ownLivekitKeys()).toEqual({ apiKey: expect.any(String), apiSecret: expect.any(String) });
  });

  it('names no content of a keys file that is not JSON', () => {
    mkdirSync(livekitDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(livekitDir(), 'keys.json'), '{"apiKey": "own-api-key-0001" "apiSecret": "own-api-secret-0001"}');

    let message = '';
    try {
      ownLivekitKeys();
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }

    expect(message).toContain('The own LiveKit keys file is not valid JSON');
    expect(message).not.toContain('own-api-key-0001');
    expect(message).not.toContain('own-api-secret-0001');
  });

  it('hands the own pair only to a loopback address', async () => {
    const { io } = fakeIo();
    await installLivekit(io);
    const own = ownLivekitKeys();

    expect(ownLivekitKeysFor('ws://127.0.0.1:7880')).toEqual(own);
    expect(ownLivekitKeysFor('ws://localhost:7880')).toEqual(own);
    expect(ownLivekitKeysFor('wss://project.livekit.cloud')).toBeUndefined();
    expect(ownLivekitKeysFor('not a url')).toBeUndefined();
    expect(isOwnLivekitUrl('ws://[::1]:7880')).toBe(true);
    expect(isOwnLivekitUrl('wss://project.livekit.cloud')).toBe(false);
  });
});

describe('keysForLivekit', () => {
  it('gives the own server its own pair and never the Cloud pair', async () => {
    writeSecrets({ LIVEKIT_API_KEY: 'CloudKey0001', LIVEKIT_API_SECRET: 'CloudSecret0001', OPENAI_API_KEY: 'sk-test-0001' });
    const { io } = fakeIo();
    expect((await installLivekit(io)).ok).toBe(true);
    const own = ownLivekitKeys();

    const keys = keysForLivekit('ws://127.0.0.1:7880', readSecrets());

    expect(keys).toEqual({ LIVEKIT_API_KEY: own?.apiKey, LIVEKIT_API_SECRET: own?.apiSecret, OPENAI_API_KEY: 'sk-test-0001' });
    expect(JSON.stringify(keys)).not.toContain('CloudKey0001');
  });

  it('gives a loopback address the secrets.env pair before the install', () => {
    const keys = { LIVEKIT_API_KEY: 'CloudKey0001', LIVEKIT_API_SECRET: 'CloudSecret0001', OPENAI_API_KEY: 'sk-test-0001' };

    expect(keysForLivekit('ws://localhost:7880', keys)).toEqual(keys);
    expect(isOwnLivekitUrl('ws://localhost:7880')).toBe(false);
  });

  it('gives a LiveKit Cloud address the keys unchanged', async () => {
    const { io } = fakeIo();
    expect((await installLivekit(io)).ok).toBe(true);
    const cloud = { LIVEKIT_API_KEY: 'CloudKey0001', LIVEKIT_API_SECRET: 'CloudSecret0001' };

    expect(keysForLivekit('wss://project.livekit.cloud', cloud)).toBe(cloud);
  });
});

describe('shipped files', () => {
  it('installs the shipped templates with the API bound to loopback and the images pinned by digest', async () => {
    const shipped = fileURLToPath(new URL('../../../scripts/phone/livekit', import.meta.url));
    const { io } = fakeIo();

    const result = await installLivekit({ ...io, templateDir: shipped });

    expect(result.ok).toBe(true);
    expect(readFileSync(join(livekitDir(), 'livekit.yaml'), 'utf8')).toMatch(/^bind_addresses:\n  - 127\.0\.0\.1\n/m);
    expect(readFileSync(join(livekitDir(), 'sip.yaml'), 'utf8')).toMatch(/^sip_port_listen: 5060$/m);
    const compose = readFileSync(join(livekitDir(), 'compose.yaml'), 'utf8');
    for (const image of ['redis:8.2.13-alpine', 'livekit/livekit-server:v1.14.1', 'livekit/sip:v1.30.0']) {
      expect(compose).toMatch(new RegExp(`image: ${image.replace(/[./]/g, '\\$&')}@sha256:[0-9a-f]{64}\n`));
    }
  });
});

describe('sipExposureFromUfw rules', () => {
  const deny = 'Status: active\nDefault: deny (incoming)\n\n';

  it.each([
    ['a port range that holds 5060', '5000:6000/udp'],
    ['a list that holds 5060', '5060,5061/tcp'],
    ['an IPv6 rule', '5060/tcp (v6)'],
    ['a rule for every port', 'Anywhere'],
  ])('reads %s open to all addresses as open', (_label, to) => {
    expect(sipExposureFromUfw(`${deny}${to} ALLOW IN Anywhere\n`)).toBe('open');
  });

  it.each([
    ['a range without 5060', '6000:6100/udp'],
    ['a list without 5060', '5061,5062/tcp'],
  ])('reads %s open to all addresses as restricted', (_label, to) => {
    expect(sipExposureFromUfw(`${deny}${to} ALLOW IN Anywhere\n`)).toBe('restricted');
  });

  it('reads a rule for 5060 from one address only as restricted', () => {
    expect(sipExposureFromUfw(`${deny}5060/tcp ALLOW IN 54.172.60.0/30\n`)).toBe('restricted');
  });

  it('reads an application profile open to all addresses as unknown, since its ports are not in the output', () => {
    expect(sipExposureFromUfw(`${deny}OpenSSH ALLOW IN Anywhere\n`)).toBe('unknown');
  });
});

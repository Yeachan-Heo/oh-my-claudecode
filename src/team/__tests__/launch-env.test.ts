import { describe, it, expect } from 'vitest';
import { getWorkerEnv, recordableLaunchEnv } from '../model-contract.js';
import { isValidWorkerLaunchEnv } from '../types.js';

describe('isValidWorkerLaunchEnv', () => {
  it('accepts a record without the launch fields, as written before they existed', () => {
    expect(isValidWorkerLaunchEnv({ name: 'worker-1' })).toBe(true);
  });

  it('accepts an empty launch environment, which is what Codex without an account records', () => {
    expect(isValidWorkerLaunchEnv({ launch_env: {}, launch_env_missing_names: [] })).toBe(true);
  });

  it('accepts names with values of up to 4096 characters', () => {
    const worker = {
      launch_env: { ANTHROPIC_BASE_URL: 'x'.repeat(4096), CLAUDE_CODE_USE_BEDROCK: '1' },
      launch_env_missing_names: ['AWS_PROFILE'],
    };
    expect(isValidWorkerLaunchEnv(worker)).toBe(true);
  });

  it('rejects a key that is not an environment variable name', () => {
    expect(isValidWorkerLaunchEnv({ launch_env: { 'BAD-NAME': '1' } })).toBe(false);
    expect(isValidWorkerLaunchEnv({ launch_env: { '1X': '1' } })).toBe(false);
  });

  it('rejects a value longer than 4096 characters', () => {
    expect(isValidWorkerLaunchEnv({ launch_env: { ANTHROPIC_BASE_URL: 'x'.repeat(4097) } })).toBe(false);
  });

  it('rejects a value that is not a string', () => {
    expect(isValidWorkerLaunchEnv({ launch_env: { CLAUDE_CODE_USE_BEDROCK: 1 } })).toBe(false);
  });

  it('rejects a launch_env that is not a plain object', () => {
    expect(isValidWorkerLaunchEnv({ launch_env: null })).toBe(false);
    expect(isValidWorkerLaunchEnv({ launch_env: ['AWS_PROFILE'] })).toBe(false);
  });

  it('rejects a missing-names list with an entry that is not a variable name', () => {
    expect(isValidWorkerLaunchEnv({ launch_env_missing_names: ['AWS PROFILE'] })).toBe(false);
    expect(isValidWorkerLaunchEnv({ launch_env_missing_names: 'AWS_PROFILE' })).toBe(false);
  });

  it('rejects a worker that is not an object', () => {
    expect(isValidWorkerLaunchEnv(undefined)).toBe(false);
    expect(isValidWorkerLaunchEnv(null)).toBe(false);
  });
});

describe('recordableLaunchEnv', () => {
  it('records nothing for Codex without an account and without a listed variable', () => {
    expect(recordableLaunchEnv('codex', {})).toEqual({ stored: {}, namesOnly: [] });
  });

  it('stores a listed model variable for every provider and a Claude-only variable for Claude alone', () => {
    const env = { CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CONFIG_DIR: '/home/tester/.claude-team' };
    expect(recordableLaunchEnv('claude', env).stored).toEqual(env);
    expect(recordableLaunchEnv('codex', env).stored).toEqual({ CLAUDE_CODE_USE_BEDROCK: '1' });
  });

  it('never stores a passthrough value and records its name instead', () => {
    const env = {
      OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'AWS_PROFILE, ANTHROPIC_MODEL',
      AWS_PROFILE: 'prod-secret-profile',
      ANTHROPIC_MODEL: 'model-from-passthrough',
    };
    const result = recordableLaunchEnv('claude', env);
    expect(result.stored).not.toHaveProperty('AWS_PROFILE');
    expect(result.stored).not.toHaveProperty('ANTHROPIC_MODEL');
    expect(result.namesOnly).toEqual(['AWS_PROFILE', 'ANTHROPIC_MODEL']);
    expect(JSON.stringify(result)).not.toContain('prod-secret-profile');
    expect(JSON.stringify(result)).not.toContain('model-from-passthrough');
  });

  it('names a passthrough variable only when it is set here', () => {
    const result = recordableLaunchEnv('claude', { OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'AWS_PROFILE' });
    expect(result).toEqual({ stored: { OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'AWS_PROFILE' }, namesOnly: [] });
  });

  it('ignores passthrough entries that cannot be variable names', () => {
    const result = recordableLaunchEnv('claude', { OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'BAD-NAME,', 'BAD-NAME': 'v' });
    expect(result).toEqual({ stored: {}, namesOnly: [] });
  });

  it('stores the passthrough list as the trimmed variable names it holds, without the entries that cannot be names', () => {
    const result = recordableLaunchEnv('claude', { OMC_TEAM_WORKER_ENV_PASSTHROUGH: ' AWS_PROFILE , BAD-NAME,ANTHROPIC_MODEL, ' });
    expect(result).toEqual({ stored: { OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'AWS_PROFILE,ANTHROPIC_MODEL' }, namesOnly: [] });
  });

  it('records the gateway header by name only and never its value', () => {
    const env = {
      OMC_ACCOUNT_POOL: 'anthropic',
      ANTHROPIC_CUSTOM_HEADERS: 'x-omc-accounts-token: client-token-0123',
    };
    const result = recordableLaunchEnv('claude', env);
    expect(result.namesOnly).toEqual(['ANTHROPIC_CUSTOM_HEADERS']);
    expect(JSON.stringify(result)).not.toContain('client-token-0123');
  });

  it.each([
    ['a Claude lead outside the account pool', 'claude', { ANTHROPIC_CUSTOM_HEADERS: 'x-omc-accounts-token: client-token-0123' }],
    ['a Codex lead in the account pool', 'codex', { OMC_ACCOUNT_POOL: 'anthropic', ANTHROPIC_CUSTOM_HEADERS: 'x-omc-accounts-token: client-token-0123' }],
  ] as const)('names the gateway header only where getWorkerEnv passes it to the worker (%s)', (_label, agentType, extra) => {
    const env: NodeJS.ProcessEnv = { ...extra };
    const worker = getWorkerEnv('team-a', 'worker-1', agentType, env, undefined, false);
    expect(worker).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS');
    expect(recordableLaunchEnv(agentType, env)).toEqual({ stored: {}, namesOnly: [] });
  });

  it('names the gateway header exactly when getWorkerEnv passes it to the account-pool Claude worker', () => {
    const env: NodeJS.ProcessEnv = { OMC_ACCOUNT_POOL: 'anthropic', ANTHROPIC_CUSTOM_HEADERS: 'x-omc-accounts-token: client-token-0123' };
    const worker = getWorkerEnv('team-a', 'worker-1', 'claude', env, undefined, false);
    expect(worker.ANTHROPIC_CUSTOM_HEADERS).toBe(env.ANTHROPIC_CUSTOM_HEADERS);
    expect(recordableLaunchEnv('claude', env).namesOnly).toEqual(['ANTHROPIC_CUSTOM_HEADERS']);
  });

  it('does not store a base URL that carries a password', () => {
    const result = recordableLaunchEnv('claude', { ANTHROPIC_BASE_URL: 'https://user:hunter2@gateway.example/anthropic' });
    expect(result.stored).not.toHaveProperty('ANTHROPIC_BASE_URL');
    expect(result.namesOnly).toEqual(['ANTHROPIC_BASE_URL']);
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('does not store a base URL that carries a username', () => {
    const result = recordableLaunchEnv('claude', { ANTHROPIC_BASE_URL: 'https://token@gateway.example/anthropic' });
    expect(result.stored).not.toHaveProperty('ANTHROPIC_BASE_URL');
    expect(result.namesOnly).toEqual(['ANTHROPIC_BASE_URL']);
  });

  it('stores a base URL without credentials', () => {
    const env = { ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic' };
    expect(recordableLaunchEnv('claude', env)).toEqual({ stored: env, namesOnly: [] });
  });

  it('records neither the value nor the name of a transparent proxy address, which does not survive a restart', () => {
    const env = {
      OMC_PROXY_TRANSPARENT: '1',
      OMC_ALLOW_LOOPBACK_PROXY_PORT: '18787',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:18787',
    };
    expect(recordableLaunchEnv('claude', env)).toEqual({ stored: {}, namesOnly: [] });
  });

  it('stores a loopback address that is not the transparent proxy port', () => {
    const env = {
      OMC_PROXY_TRANSPARENT: '1',
      OMC_ALLOW_LOOPBACK_PROXY_PORT: '18787',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999',
    };
    expect(recordableLaunchEnv('claude', env).stored).toEqual({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999' });
  });

  it('never stores the transparent proxy marker itself', () => {
    const env = { OMC_PROXY_TRANSPARENT: '1' };
    expect(recordableLaunchEnv('claude', env)).toEqual({ stored: {}, namesOnly: [] });
  });

  it('stores the passthrough list and the work point switches for every provider', () => {
    const env = { OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'AWS_PROFILE', OMC_PRESERVE_DIRTY: '0', OMC_AUTO_CHECKPOINT: '0' };
    expect(recordableLaunchEnv('claude', env)).toEqual({ stored: env, namesOnly: [] });
    expect(recordableLaunchEnv('codex', env)).toEqual({ stored: env, namesOnly: [] });
  });

  it('keeps a work point switch that the passthrough list names out of the record, and records only its name', () => {
    const env = { OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'OMC_PRESERVE_DIRTY', OMC_PRESERVE_DIRTY: 'require' };
    const result = recordableLaunchEnv('claude', env);
    expect(result).toEqual({ stored: { OMC_TEAM_WORKER_ENV_PASSTHROUGH: 'OMC_PRESERVE_DIRTY' }, namesOnly: ['OMC_PRESERVE_DIRTY'] });
    expect(JSON.stringify(result)).not.toContain('require');
  });

  it('leaves a loopback base URL on the account pool port out of the record, without the transparent marker', () => {
    for (const url of ['http://127.0.0.1:18787', 'http://localhost:18787']) {
      const env = { OMC_ACCOUNT_POOL: 'anthropic', OMC_ALLOW_LOOPBACK_PROXY_PORT: '18787', ANTHROPIC_BASE_URL: url };
      expect(recordableLaunchEnv('claude', env)).toEqual({ stored: {}, namesOnly: [] });
    }
  });

  it('stores a loopback base URL that is not on the account pool port, or with no port set', () => {
    const otherPort = { OMC_ACCOUNT_POOL: 'anthropic', OMC_ALLOW_LOOPBACK_PROXY_PORT: '18787', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999' };
    expect(recordableLaunchEnv('claude', otherPort).stored).toEqual({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999' });
    const noPort = { OMC_ACCOUNT_POOL: 'anthropic', ANTHROPIC_BASE_URL: 'http://127.0.0.1:18787' };
    expect(recordableLaunchEnv('claude', noPort).stored).toEqual({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:18787' });
  });

  it('names a value over the record limit instead of storing it', () => {
    const env = { ANTHROPIC_BASE_URL: `https://gateway.example/${'a'.repeat(4096)}` };
    expect(recordableLaunchEnv('claude', env)).toEqual({ stored: {}, namesOnly: ['ANTHROPIC_BASE_URL'] });
  });

  it('stores the check queue switch and slot count for every provider', () => {
    const env = { OMC_CHECK_QUEUE: '1', OMC_CHECK_QUEUE_SLOTS: '2' };
    expect(recordableLaunchEnv('claude', env)).toEqual({ stored: env, namesOnly: [] });
    expect(recordableLaunchEnv('codex', env)).toEqual({ stored: env, namesOnly: [] });
  });

  // The failed-turn alert of a Claude worker reads the lead's chat switches from one recorded value; the chat token and chat id stay out.
  it('records the chat switches of a Claude lead as one value, without the chat token or chat id', () => {
    const env = { OMC_TELEGRAM: '1', OMC_TELEGRAM_BOT_TOKEN: 'chat-token-0123456789', OMC_TELEGRAM_CHAT_ID: 'chat-id-987654' };
    const result = recordableLaunchEnv('claude', env);
    expect(JSON.parse(result.stored.OMC_WORKER_ALERT_LEAD ?? '')).toMatchObject({ OMC_TELEGRAM: '1' });
    expect(JSON.stringify(result)).not.toContain('chat-token-0123456789');
    expect(JSON.stringify(result)).not.toContain('chat-id-987654');
  });

  it('never records the chat settings of a Codex lead', () => {
    const result = recordableLaunchEnv('codex', { OMC_TELEGRAM: '1', OMC_TELEGRAM_BOT_TOKEN: 'chat-token-0123456789' });
    expect(result).toEqual({ stored: {}, namesOnly: [] });
  });

  it('records no chat settings for a Claude lead without a chat switch, or with notifications off', () => {
    expect(recordableLaunchEnv('claude', { OMC_TELEGRAM_BOT_TOKEN: 'chat-token-0123456789' })).toEqual({ stored: {}, namesOnly: [] });
    expect(recordableLaunchEnv('claude', { OMC_TELEGRAM: '1', OMC_NOTIFY: '0' }).stored).not.toHaveProperty('OMC_WORKER_ALERT_LEAD');
  });

  it('names the chat settings instead of storing them when they exceed the record limit', () => {
    const result = recordableLaunchEnv('claude', { OMC_TELEGRAM: '1', OMC_NOTIFY_PROFILE: 'p'.repeat(4096) });
    expect(result.stored).not.toHaveProperty('OMC_WORKER_ALERT_LEAD');
    expect(result.namesOnly).toEqual(['OMC_WORKER_ALERT_LEAD']);
  });

  it('records the team worker reports switch only at 1', () => {
    expect(recordableLaunchEnv('claude', { OMC_TEAM_WORKER_REPORTS: '1' }).stored).toEqual({ OMC_TEAM_WORKER_REPORTS: '1' });
    for (const value of ['0', 'true']) {
      expect(recordableLaunchEnv('claude', { OMC_TEAM_WORKER_REPORTS: value }).stored).toEqual({});
    }
  });
});

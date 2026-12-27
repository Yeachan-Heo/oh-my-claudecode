/**
 * The environment an adapter gets: Windows env names are not case-sensitive (the process env holds `Path`), so its base names and its
 * envAllow names match in any case there; POSIX names stay case-sensitive.
 */
import { describe, expect, it } from 'vitest';
import { adapterEnv } from '../client.js';

describe('adapterEnv', () => {
  it('passes the Windows base names under their original case, and drops the rest', () => {
    const env = {
      Path: 'C:\\bin',
      SystemRoot: 'C:\\Windows',
      PATHEXT: '.COM;.EXE',
      USERPROFILE: 'C:\\Users\\u',
      APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
      SECRET_TOKEN: 'x',
    };

    expect(adapterEnv([], env, 'win32')).toEqual({
      Path: 'C:\\bin',
      SystemRoot: 'C:\\Windows',
      PATHEXT: '.COM;.EXE',
      USERPROFILE: 'C:\\Users\\u',
      APPDATA: 'C:\\Users\\u\\AppData\\Roaming',
    });
  });

  it('matches an envAllow name case-insensitively on Windows', () => {
    expect(adapterEnv(['api_key'], { API_KEY: 'k' }, 'win32')).toEqual({ API_KEY: 'k' });
  });

  it.each(['CLAUDE_CODE_OAUTH_TOKEN', 'MY_OAUTH_TOKEN', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK'])(
    'does not pass the credential %s from envAllow',
    (name) => {
      expect(adapterEnv([name], { [name]: 'secret-value' }, 'linux')).toEqual({});
    },
  );

  it('still passes an ordinary name from envAllow', () => {
    expect(adapterEnv(['AWS_REGION'], { AWS_REGION: 'eu-central-1' }, 'linux')).toEqual({ AWS_REGION: 'eu-central-1' });
  });

  it('keeps POSIX names case-sensitive', () => {
    expect(adapterEnv([], { Path: 'x', PATH: '/bin' }, 'linux')).toEqual({ PATH: '/bin' });
  });
});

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

  it('keeps POSIX names case-sensitive', () => {
    expect(adapterEnv([], { Path: 'x', PATH: '/bin' }, 'linux')).toEqual({ PATH: '/bin' });
  });
});

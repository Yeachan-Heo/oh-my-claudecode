import { describe, expect, it, vi } from 'vitest';
import { loadDiscordLibs } from '../discord-voice.js';

// This test file must stay separate from discord-voice.test.ts. loadDiscordLibs imports the four Discord packages
// with Promise.all, so rejecting one import leaves the other three in flight. Vitest's manual mocks share the
// importer's callstack array across those concurrent imports, so an in-flight mocked import from this test makes the
// next test in the same file resolve the real package instead of its mock.
vi.mock('@discordjs/voice', () => {
  throw new Error("Cannot find package '@discordjs/voice'");
});
vi.mock('@discordjs/ws', () => ({}));
vi.mock('@discordjs/rest', () => ({}));
vi.mock('opusscript', () => ({}));

describe('Discord voice channel missing package', () => {
  it('names the install command and Node 22.12 when @discordjs/voice is missing', async () => {
    await expect(loadDiscordLibs()).rejects.toThrow(
      /needs @discordjs\/voice 0\.19 on Node 22\.12 or newer.*npm install @discordjs\/voice@0\.19\.2 @discordjs\/ws@2\.0\.4 @discordjs\/rest@2\.6\.3 opusscript@0\.1\.1/,
    );
  });
});

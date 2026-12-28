import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isLiveMode, readCallsConfig, voiceCallEnabled } from '../config.js';

describe('calls.json', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-calls-config-'));
    file = join(root, 'calls.json');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const write = (value: unknown) => writeFileSync(file, JSON.stringify(value));

  it('refuses a calls.json that is not valid JSON, and quotes none of the file in the error', () => {
    // Made-up marker: the parser would quote the text next to the bad token.
    writeFileSync(file, '{"language":Sekret-Zdanie}');
    expect(() => readCallsConfig(file)).toThrow(/^calls\.json is not valid JSON$/);
  });

  it('defaults to the mock provider, no calls placed, when the file is absent', () => {
    const config = readCallsConfig(file);
    expect(config.provider).toBe('mock');
    expect(config.defaultPolicy).toBe('none');
    expect(config.staleCallReaperSeconds).toBe(600);
    expect(config.realtimeModel).toBe('gpt-live-1.2');
  });

  it('calls are classic by default, over the Haiku model, with no transcription provider named', () => {
    write({});
    const config = readCallsConfig(file);
    expect(config.defaultMode).toBe('classic');
    expect(config.fastModel).toBe('haiku');
    expect(config.fastTranscriptionProvider).toBeUndefined();
    expect(readCallsConfig(join(root, 'absent.json')).defaultMode).toBe('classic');
  });

  it('takes the fast mode and its settings from the file, and refuses unknown modes by name', () => {
    write({ defaultMode: 'fast', fastModel: 'sonnet', fastTranscriptionProvider: 'Google' });
    expect(readCallsConfig(file)).toMatchObject({ defaultMode: 'fast', fastModel: 'sonnet', fastTranscriptionProvider: 'Google' });
    write({ defaultMode: 'turbo' });
    expect(() => readCallsConfig(file)).toThrow(/defaultMode must be one of classic, realtime, fast/);
    write({ fastModel: '' });
    expect(() => readCallsConfig(file)).toThrow(/fastModel must be a non-empty string/);
  });

  it('has no owner number by default, and takes one only with twilio, a from, a policy other than none, and a mode other than realtime', () => {
    write({});
    expect(readCallsConfig(file).ownerNumber).toBeUndefined();
    const twilio = {
      provider: 'twilio',
      publicBaseUrl: 'https://voice.example.com',
      accountId: 'AC1',
      from: '+48500000000',
      defaultPolicy: 'safe-read-only',
    };
    write({ ...twilio, ownerNumber: '+48500000001' });
    expect(readCallsConfig(file).ownerNumber).toBe('+48500000001');
    write({ ...twilio, ownerNumber: '0500000001' });
    expect(() => readCallsConfig(file)).toThrow(/ownerNumber must be an E\.164 number/);
    write({ ...twilio, ownerNumber: '+48500000001', defaultPolicy: 'none' });
    expect(() => readCallsConfig(file)).toThrow(/ownerNumber needs defaultPolicy other than none/);
    write({ ...twilio, ownerNumber: '+48500000001', from: undefined });
    expect(() => readCallsConfig(file)).toThrow(/ownerNumber needs from/);
    write({ provider: 'mock', ownerNumber: '+48500000001', defaultPolicy: 'safe-read-only' });
    expect(() => readCallsConfig(file)).toThrow(/ownerNumber needs provider twilio/);
    write({ ...twilio, ownerNumber: '+48500000001', defaultMode: 'realtime' });
    expect(() => readCallsConfig(file)).toThrow(/ownerNumber does not take defaultMode realtime/);
  });

  it('has no fast instructions file by default, takes an absolute path from the file, and refuses a relative one by name', () => {
    write({});
    expect(readCallsConfig(file).fastInstructionsFile).toBeUndefined();
    const absolute = join(root, 'instrukcje.txt');
    write({ fastInstructionsFile: absolute });
    expect(readCallsConfig(file).fastInstructionsFile).toBe(absolute);
    write({ fastInstructionsFile: 'instrukcje.txt' });
    expect(() => readCallsConfig(file)).toThrow(/fastInstructionsFile must be an absolute path/);
  });

  it('requires a public https base for a real provider and drops a trailing slash', () => {
    write({ provider: 'twilio', accountId: 'AC1', from: '+48500000000' });
    expect(() => readCallsConfig(file)).toThrow(/publicBaseUrl is required/);
    write({ provider: 'twilio', publicBaseUrl: 'http://example.com', from: '+48500000000' });
    expect(() => readCallsConfig(file)).toThrow(/must be https/);
    write({ provider: 'twilio', publicBaseUrl: 'https://voice.example.com/', from: '+48500000000' });
    expect(readCallsConfig(file).publicBaseUrl).toBe('https://voice.example.com');
  });

  it('accepts loopback http for a receiver tested on the same machine', () => {
    write({ provider: 'plivo', publicBaseUrl: 'http://127.0.0.1:9000' });
    expect(readCallsConfig(file).publicBaseUrl).toBe('http://127.0.0.1:9000');
  });

  it('refuses unknown values by name', () => {
    write({ provider: 'skype' });
    expect(() => readCallsConfig(file)).toThrow(/provider must be one of/);
    write({ defaultPolicy: 'everything' });
    expect(() => readCallsConfig(file)).toThrow(/defaultPolicy must be one of/);
    write({ from: '0048500000000' });
    expect(() => readCallsConfig(file)).toThrow(/E\.164/);
    write({ port: 70000 });
    expect(() => readCallsConfig(file)).toThrow(/port/);
    write({ staleCallReaperSeconds: 0 });
    expect(() => readCallsConfig(file)).toThrow(/staleCallReaperSeconds/);
  });

  it('defaults the Twilio voice of a pl-PL call to a Standard Polish voice, and keeps a voice the file names', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const file = join(mkdtempSync(join(tmpdir(), 'omc-calls-voice-')), 'calls.json');
    const twilio = { provider: 'twilio', publicBaseUrl: 'https://voice.example.com', from: '+48500000000', language: 'pl-PL' };
    writeFileSync(file, JSON.stringify(twilio));
    expect(readCallsConfig(file).voice).toBe('Polly.Ewa');
    writeFileSync(file, JSON.stringify({ ...twilio, voice: 'Polly.Jacek' }));
    expect(readCallsConfig(file).voice).toBe('Polly.Jacek');
    writeFileSync(file, JSON.stringify({ provider: 'mock' }));
    expect(readCallsConfig(file).voice).toBeUndefined();
  });

  it('keeps the settings of a file without the stream keys, and takes the default Fish model', () => {
    write({});
    expect(readCallsConfig(file)).toEqual({
      provider: 'mock',
      port: 8787,
      language: 'en-US',
      defaultPolicy: 'none',
      defaultMode: 'classic',
      fastModel: 'haiku',
      staleCallReaperSeconds: 600,
      realtimeModel: 'gpt-live-1.2',
      consultModel: 'gpt-6-luna',
      fishModel: 's3-pro',
    });
  });

  it('refuses a stream default mode without a Fish voice, by the key name, and takes the voice the file names', () => {
    write({ defaultMode: 'stream' });
    expect(() => readCallsConfig(file)).toThrow(/fishVoiceId/);
    write({ defaultMode: 'stream', fishVoiceId: 'test-voice', fishModel: 's2' });
    expect(readCallsConfig(file)).toMatchObject({ defaultMode: 'stream', fishVoiceId: 'test-voice', fishModel: 's2' });
    write({ defaultMode: 'classic', fishVoiceId: 'test-voice' });
    expect(readCallsConfig(file)).toMatchObject({ defaultMode: 'classic', fishVoiceId: 'test-voice' });
  });

  it('counts the fast and stream modes as live, and the classic and realtime modes as not live', () => {
    expect(isLiveMode('fast')).toBe(true);
    expect(isLiveMode('stream')).toBe(true);
    expect(isLiveMode('classic')).toBe(false);
    expect(isLiveMode('realtime')).toBe(false);
  });

  it('turns voice calls on only with OMC_VOICE_CALL=1', () => {
    expect(voiceCallEnabled({ OMC_VOICE_CALL: '1' })).toBe(true);
    expect(voiceCallEnabled({ OMC_VOICE_CALL: 'true' })).toBe(false);
    expect(voiceCallEnabled({})).toBe(false);
  });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCallsConfig, voiceCallEnabled } from '../config.js';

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

  it('turns voice calls on only with OMC_VOICE_CALL=1', () => {
    expect(voiceCallEnabled({ OMC_VOICE_CALL: '1' })).toBe(true);
    expect(voiceCallEnabled({ OMC_VOICE_CALL: 'true' })).toBe(false);
    expect(voiceCallEnabled({})).toBe(false);
  });
});

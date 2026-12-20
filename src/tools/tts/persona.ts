/**
 * Personas of tts: a named set of voice and model per speech provider, read from `voice.personas` of .omc-config.json
 * (the file of the voice settings). A call names a persona, or takes `voice.persona` from the same file.
 * The persona model follows the TTS personas page of openclaw (docs/tools/tts/personas.md, MIT licence).
 */

import { readVoiceConfig } from '../../voice/config.js';
import { TTS_PROVIDERS, type TtsProviderName } from './chain.js';

export interface PersonaBinding {
  voice?: string;
  model?: string;
}

export interface Persona {
  /** The provider the persona prefers: it is tried first among the candidates of the request. */
  provider?: TtsProviderName;
  /** The voice and model for each provider the persona names. */
  bindings: Partial<Record<TtsProviderName, PersonaBinding>>;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProvider(value: string): value is TtsProviderName {
  return (TTS_PROVIDERS as readonly string[]).includes(value);
}

function bindingOf(name: string, provider: string, value: unknown): PersonaBinding {
  if (!isObject(value)) throw new Error(`Persona "${name}": the binding of ${provider} must be an object`);
  const binding: PersonaBinding = {};
  for (const field of ['voice', 'model'] as const) {
    const text = value[field];
    if (text === undefined) continue;
    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error(`Persona "${name}": ${provider}.${field} must be a non-empty string`);
    }
    binding[field] = text.trim();
  }
  return binding;
}

/**
 * The persona a call uses: the named one, else `voice.persona` from the configuration, else none. A persona that is
 * named but not defined, or defined wrongly, is an error that names it.
 */
export function resolvePersona(requested: string | undefined): Persona | undefined {
  const voice = readVoiceConfig();
  const configured = typeof voice.persona === 'string' && voice.persona.trim() !== '' ? voice.persona.trim() : undefined;
  const name = requested ?? configured;
  if (name === undefined) return undefined;

  const personas = voice.personas;
  const entry = isObject(personas) ? personas[name] : undefined;
  if (!isObject(entry)) {
    throw new Error(`Unknown persona "${name}": define it under voice.personas in .omc-config.json`);
  }
  if (!isObject(entry.providers)) throw new Error(`Persona "${name}" needs a providers object in voice.personas`);

  const bindings: Partial<Record<TtsProviderName, PersonaBinding>> = {};
  for (const [provider, value] of Object.entries(entry.providers)) {
    if (!isProvider(provider)) throw new Error(`Persona "${name}": unknown provider "${provider}"`);
    bindings[provider] = bindingOf(name, provider, value);
  }

  let preferred: TtsProviderName | undefined;
  if (entry.provider !== undefined) {
    if (typeof entry.provider !== 'string' || !isProvider(entry.provider)) {
      throw new Error(`Persona "${name}": provider must be one of ${TTS_PROVIDERS.join(', ')}`);
    }
    preferred = entry.provider;
  }
  return { provider: preferred, bindings };
}

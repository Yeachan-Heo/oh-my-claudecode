/**
 * Settings of the OpenAI-compatible speech endpoint, read from the environment when a call runs. A missing or wrong
 * setting throws an error that names the variable; the chain reads it as "this candidate is not configured".
 */

import { assertAddressNotFromProject } from '../../../scripts/lib/project-env.mjs';
import { validateServiceUrl } from '../../utils/ssrf-guard.js';

export const OPENAI_SPEECH_BASE_URL = 'https://api.openai.com/v1';

export interface OpenAiSpeechConfig {
  apiKey: string;
  model: string;
  /** The base URL without a trailing slash. */
  baseUrl: string;
}

/** The endpoint settings. `modelOverride` is the model of a persona; without it OMC_TTS_MODEL is used. */
export function openAiSpeechConfig(modelOverride?: string): OpenAiSpeechConfig {
  const apiKey = process.env.OMC_TTS_API_KEY?.trim();
  if (!apiKey) throw new Error('No API key for the OpenAI-compatible speech endpoint: set OMC_TTS_API_KEY');

  const model = modelOverride?.trim() || process.env.OMC_TTS_MODEL?.trim();
  if (!model) throw new Error('OMC_TTS_MODEL is not set: set it to the speech model id of the endpoint');

  const override = process.env.OMC_TTS_BASE_URL?.trim();
  if (override) {
    const check = validateServiceUrl(override, { allowLoopbackHttp: true });
    if (!check.allowed) throw new Error(`OMC_TTS_BASE_URL ${check.reason}`);
    assertAddressNotFromProject('OMC_TTS_BASE_URL', 'OMC_TTS_API_KEY', process.env, [OPENAI_SPEECH_BASE_URL]);
  }

  return {
    apiKey,
    model,
    baseUrl: (override || OPENAI_SPEECH_BASE_URL).replace(/\/+$/, ''),
  };
}

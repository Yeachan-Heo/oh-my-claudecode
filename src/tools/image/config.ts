/**
 * Settings of the image tool, read from the environment when a call runs: the provider, its model, the key and an
 * optional base URL. A missing or wrong setting is an error that names the variable.
 */

import { validateServiceUrl } from '../../utils/ssrf-guard.js';

export const IMAGE_PROVIDERS = ['openai', 'gemini', 'openrouter', 'alibaba'] as const;
export type ImageProviderName = (typeof IMAGE_PROVIDERS)[number];

/** The variable each provider's own key comes from, used when OMC_IMAGE_API_KEY is not set. */
const PROVIDER_KEY_VARIABLE: Record<ImageProviderName, string> = {
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  alibaba: 'DASHSCOPE_API_KEY',
};

export interface ImageConfig {
  provider: ImageProviderName;
  model: string;
  apiKey: string;
  /** The base URL from OMC_IMAGE_BASE_URL without a trailing slash, or undefined for the provider's default. */
  baseUrl: string | undefined;
}

function isImageProvider(value: string): value is ImageProviderName {
  return (IMAGE_PROVIDERS as readonly string[]).includes(value);
}

export function loadImageConfig(): ImageConfig {
  const provider = process.env.OMC_IMAGE_PROVIDER?.trim();
  if (!provider) {
    throw new Error(`OMC_IMAGE_PROVIDER is not set: set it to one of ${IMAGE_PROVIDERS.join(', ')}`);
  }
  if (!isImageProvider(provider)) {
    throw new Error(`OMC_IMAGE_PROVIDER "${provider}" is not supported: use one of ${IMAGE_PROVIDERS.join(', ')}`);
  }

  const model = process.env.OMC_IMAGE_MODEL?.trim();
  if (!model) {
    const hint =
      provider === 'openai'
        ? 'use gpt-image-2.6-sunburst or gpt-image-2.6-flare with openai'
        : `set it to a ${provider} image model id`;
    throw new Error(`OMC_IMAGE_MODEL is not set: ${hint}`);
  }

  const keyVariable = PROVIDER_KEY_VARIABLE[provider];
  const apiKey = process.env.OMC_IMAGE_API_KEY?.trim() || process.env[keyVariable]?.trim();
  if (!apiKey) {
    // The default alibaba host is the pay-as-you-go DashScope international host. Token Plan keys are not interchangeable with it.
    const hint =
      provider === 'alibaba'
        ? '; the default base URL is the DashScope international host for pay-as-you-go keys, so set OMC_IMAGE_BASE_URL to the API host of a Token Plan key'
        : '';
    throw new Error(`No API key for ${provider}: set OMC_IMAGE_API_KEY or ${keyVariable}${hint}`);
  }

  const override = process.env.OMC_IMAGE_BASE_URL?.trim();
  if (override) {
    const check = validateServiceUrl(override, { allowLoopbackHttp: true });
    if (!check.allowed) throw new Error(`OMC_IMAGE_BASE_URL ${check.reason}`);
    // Checked by name only: the value itself is never repeated, since it holds the password.
    const { username, password } = new URL(override);
    if (username || password) {
      throw new Error('OMC_IMAGE_BASE_URL must not carry a user name or password: set the key in OMC_IMAGE_API_KEY.');
    }
  }

  return {
    provider,
    model,
    apiKey,
    baseUrl: override ? override.replace(/\/+$/, '') : undefined,
  };
}

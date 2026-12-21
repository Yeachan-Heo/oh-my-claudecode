/* global process, fetch */
// Letta Cloud video provider of video_generate, used only with OMC_VIDEO_PROVIDER=letta. A job is three requests: POST
// /v1/videos, GET /v1/videos/{id} until the status is completed, and GET /v1/videos/{id}/content?index=0 with the key. Before
// the submit, when the call sets a duration, resolution or aspect_ratio, the model's capabilities are read from
// /v1/videos/models, and only the values that the model lists are sent. The routes and fields follow the
// video-generation skill of letta-code (src/skills/builtin/shared/video-generation/SKILL.md); its text is not copied.
// Letta charges the organization's credits.

import { lettaSettings, lettaUrl } from './letta-client.mjs';

/** The model of a request when the configuration does not name one. */
export const LETTA_VIDEO_MODEL = 'bytedance/seedance-2.5';

const PARAM_SETS = {
  duration: 'supported_durations',
  resolution: 'supported_resolutions',
  aspect_ratio: 'supported_aspect_ratios',
};
const FAILED_STATES = ['failed', 'cancelled', 'expired'];

// One request ends after this long, as the requests of the other media providers do.
const REQUEST_TIMEOUT_MS = 300_000;

/**
 * An HTTP failure with its status only, so no part of the request (the key included) reaches a message. A failed POST is
 * never retryable: a repeat of POST /v1/videos after a 429 or 5xx could create a second paid video for one job.
 */
function httpError(message, status, method) {
  return Object.assign(new Error(message), { status, retryable: method !== 'POST' && (status === 429 || status >= 500) });
}

async function lettaRequest(settings, method, path, body, signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(lettaUrl(settings, path), {
    method,
    headers: {
      authorization: `Bearer ${settings.apiKey}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    // The caller's signal stops the request when the job is interrupted.
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw httpError(`Letta video request failed (${response.status})`, response.status, method);
  try {
    return await response.json();
  } catch {
    throw new Error('Letta returned a reply that is not JSON');
  }
}

function videoRoute(id) {
  return `/v1/videos/${encodeURIComponent(id)}`;
}

/** The parameters the request sends: only the ones the caller set, and each one from the model's own set. */
async function checkedParams(settings, model, params, signal) {
  const sent = {};
  const requested = Object.keys(PARAM_SETS).filter((key) => params[key] !== undefined);
  if (requested.length === 0) return sent;
  const list = await lettaRequest(settings, 'GET', '/v1/videos/models', undefined, signal);
  const entry = Array.isArray(list.data) ? list.data.find((item) => item?.id === model) : undefined;
  if (!entry) throw new Error(`Letta does not list the video model ${model}`);
  for (const key of requested) {
    const allowed = entry[PARAM_SETS[key]];
    if (!Array.isArray(allowed) || !allowed.includes(params[key])) {
      throw new Error(`${key} ${JSON.stringify(params[key])} is not supported by ${model}: use one of ${JSON.stringify(allowed ?? [])}`);
    }
    sent[key] = params[key];
  }
  return sent;
}

export const lettaVideoAdapter = {
  name: 'letta',
  available(kind, config, env) {
    if (kind !== 'video' || env.OMC_VIDEO_PROVIDER !== 'letta') return false;
    try {
      lettaSettings(env);
      return true;
    } catch {
      return false;
    }
  },
  async start({ kind, prompt, params = {}, config, env, signal }) {
    if (kind !== 'video') throw new Error('letta provides video only');
    if (env.OMC_VIDEO_PROVIDER !== 'letta') throw new Error('letta is used only with OMC_VIDEO_PROVIDER=letta');
    const settings = lettaSettings(env);
    const model = config.models.video.letta ?? LETTA_VIDEO_MODEL;
    const sent = await checkedParams(settings, model, params, signal);
    const reply = await lettaRequest(settings, 'POST', '/v1/videos', { model, prompt, ...sent }, signal);
    if (typeof reply.id !== 'string' || reply.id === '') throw new Error('Letta reply has no id');
    return { base: settings.baseUrl, id: reply.id };
  },
  async poll(handle, { env, signal }) {
    const settings = { baseUrl: handle.base, apiKey: lettaSettings(env).apiKey };
    const reply = await lettaRequest(settings, 'GET', videoRoute(handle.id), undefined, signal);
    if (reply.status === 'completed') return { state: 'done' };
    if (FAILED_STATES.includes(reply.status)) {
      return { state: 'failed', error: typeof reply.error === 'string' ? reply.error : String(reply.status) };
    }
    return { state: 'running' };
  },
  async download(handle, { env }) {
    const { apiKey } = lettaSettings(env);
    return {
      url: lettaUrl({ baseUrl: handle.base, apiKey }, `${videoRoute(handle.id)}/content?index=0`),
      trustedBase: handle.base,
      headers: { authorization: `Bearer ${apiKey}` },
    };
  },
};

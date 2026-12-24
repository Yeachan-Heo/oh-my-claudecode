/* global process, fetch */
// Letta Cloud video provider of video_generate, used only with OMC_VIDEO_PROVIDER=letta. A job is three requests: POST
// /v1/videos, GET /v1/videos/{id} until the status is completed, and GET /v1/videos/{id}/content?index=0 with the key. When
// the call sets a duration, resolution or aspect_ratio, the model's capabilities are read from /v1/videos/models before the
// job is created (checkVideoParams), and only the values that the model lists are sent. The routes and fields follow the
// video-generation skill of letta-code (src/skills/builtin/shared/video-generation/SKILL.md); its text is not copied.
// Letta charges the organization's credits.

import { lettaSettings, lettaUrl } from './letta-client.mjs';
import { statusFailure, transportFailure } from './media-request.mjs';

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
 * The provider that OMC_VIDEO_PROVIDER names for video: undefined when it is unset, 'letta', or an error for any other value.
 * Every reader of the switch calls this function, so a value with surrounding spaces is read the same way everywhere.
 */
export function videoProviderSwitch(env) {
  const value = (env.OMC_VIDEO_PROVIDER ?? '').trim();
  if (value === '') return undefined;
  if (value !== 'letta') throw new Error(`OMC_VIDEO_PROVIDER "${value}" is not supported: use letta`);
  return 'letta';
}

/** One request to Letta. A failure is classified by media-request.mjs; no part of the request (the key included) reaches a message. */
async function lettaRequest(settings, method, path, body, signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(lettaUrl(settings, path), {
      method,
      // A start (POST) does not follow a redirect: a 3xx reply ends the job (media-request.mjs).
      redirect: method === 'POST' ? 'manual' : 'follow',
      headers: {
        authorization: `Bearer ${settings.apiKey}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // The caller's signal stops the request when the job is interrupted.
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    throw transportFailure(`Letta video request failed (${method}): no reply`, error);
  }
  if (!response.ok) throw statusFailure(`Letta video request failed (${response.status})`, response);
  try {
    return await response.json();
  } catch (error) {
    // A 2xx reply that is not JSON: the provider answered, so the video may exist. A body cut off on the way is a lost reply: a poll
    // (GET) repeats it, a start (POST) is not repeated, since it may have created the video.
    if (error instanceof SyntaxError) throw Object.assign(new Error('Letta returned a reply that is not JSON'), { paid: true });
    throw Object.assign(new Error(`Letta reply was cut off: ${error?.name ?? 'error'}`), { paid: true, transient: method === 'GET' });
  }
}

function videoRoute(id) {
  return `/v1/videos/${encodeURIComponent(id)}`;
}

/** The model of a request: the configured Letta video model, or the default. */
function modelOf(config) {
  return config.models.video.letta ?? LETTA_VIDEO_MODEL;
}

/** The parameters the request sends: only the ones the caller set, and each one from the model's own set. */
async function checkedParams(settings, model, { duration, resolution, aspectRatio }, signal) {
  // The job's options under Letta's field names.
  const params = { duration, resolution, aspect_ratio: aspectRatio };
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

/**
 * Checks the video parameters of a call against the model's lists before any job is created, so a wrong value is refused
 * without a paid request. Returns the values the request would send.
 */
export function checkVideoParams(config, env, options, signal) {
  return checkedParams(lettaSettings(env), modelOf(config), options, signal);
}

export const lettaVideoAdapter = {
  name: 'letta',
  available(kind, config, env) {
    try {
      if (kind !== 'video' || videoProviderSwitch(env) !== 'letta') return false;
      lettaSettings(env);
      return true;
    } catch {
      return false;
    }
  },
  async start({ kind, prompt, options = {}, config, env, signal }) {
    if (kind !== 'video') throw new Error('letta provides video only');
    if (videoProviderSwitch(env) !== 'letta') throw new Error('letta is used only with OMC_VIDEO_PROVIDER=letta');
    const settings = lettaSettings(env);
    const model = modelOf(config);
    // The model list is read before the POST: a failure there created no video, so it never marks the job as paid.
    const sent = await checkedParams(settings, model, options, signal).catch((error) => {
      throw Object.assign(error, { paid: false });
    });
    // lettaRequest classifies a failed POST: a 5xx may have created the video, a refusal did not.
    const reply = await lettaRequest(settings, 'POST', '/v1/videos', { model, prompt, ...sent }, signal);
    if (typeof reply?.id !== 'string' || reply.id === '') throw Object.assign(new Error('Letta reply has no id'), { paid: true });
    return { base: settings.baseUrl, id: reply.id };
  },
  async poll(handle, { env, signal }) {
    const settings = { baseUrl: handle.base, apiKey: lettaSettings(env).apiKey };
    let reply;
    try {
      reply = await lettaRequest(settings, 'GET', videoRoute(handle.id), undefined, signal);
    } catch (error) {
      // A 429, a 5xx or a lost reply is transient: the render goes on, and the attempt's deadline ends the wait.
      if (error.noReply || error.transient || error.status === 429 || error.status >= 500) return { state: 'running' };
      throw error;
    }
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

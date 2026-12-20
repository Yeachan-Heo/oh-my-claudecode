# Video with `video_generate` (Letta)

Written for this plugin. The API facts come from the video-generation skill of letta-code; the advice below is our own.

## Flow

1. `video_generate` with `action: "generate"`, a `prompt`, and the `model` argument set to `letta` (or left out while `OMC_VIDEO_PROVIDER=letta` is set). It returns a `job_id` at once. Naming `letta` in `model` or in `media.models.video.primary` works only with `OMC_VIDEO_PROVIDER=letta` set too: without it the worker fails the job with `provider_error` and sends no request.
2. A detached worker submits the job to Letta, polls it until it completes, and saves the MP4 under `.omc/media/`.
3. `video_generate` with `action: "status"` and the `job_id` reports the state: `queued`, `running`, `succeeded` or `failed`, with `outputPath` once it succeeds.

A failed Letta job reports `provider_error`. The Letta error text is not kept in the job file, so tell the user the job failed and suggest a changed prompt or model.

## Parameters

- `duration`, `resolution`, `aspect_ratio`: optional. The provider sends them only when the chosen model lists the value. A value outside the list stops the job before any submit. Other providers ignore these fields.
- `idempotency_key`: a repeated `generate` with the same key and prompt returns the same job.

## Models

The model id is set in `.omc-config.json` as `media.models.video.letta`. When the call sets `duration`, `resolution` or `aspect_ratio`, the provider reads `/v1/videos/models` before it submits and refuses a model that the list does not contain; a call with only a prompt makes no such check. Model lists change often, so do not reuse an id from memory without checking. Some providers filter prompts more strictly than others; if one refuses a prompt, a different listed model can be tried instead of rewording to get around the filter.

## Writing the prompt

- Name one subject and one action. Give the camera (framing, movement) and the light.
- For several shots, list them in order with timestamps and end on the payoff shot.
- Describe sound only when the chosen model supports audio.

## Errors

- 402: the organization lacks credits for the video. Tell the user; do not resubmit.
- 400, 404, 500: the body carries a `message`; show it.
- Expired or cancelled jobs are reported as `failed`.

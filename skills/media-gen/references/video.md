# Video with `video_generate` (Letta)

Written for this plugin. The API facts come from the video-generation skill of letta-code; the advice below is our own.

## Flow

1. `video_generate` with `action: "generate"`, a `prompt`, and the `model` argument set to `letta` (or left out while `OMC_VIDEO_PROVIDER=letta` is set). It returns a `job_id` at once. Naming `letta` in `model` or in `media.models.video.primary` works only with `OMC_VIDEO_PROVIDER=letta` set too: without it the worker fails the job with `provider_error` and sends no request.
2. A detached worker submits the job to Letta, polls it until it completes, and saves the MP4 under `.omc/media/`.
3. `video_generate` with `action: "status"` and the `job_id` reports the state: `queued`, `running`, `succeeded` or `failed`, with `outputPath` once it succeeds.

## Parameters

- `duration`, `resolution`, `aspect_ratio`: optional. Setting any of them limits the call to letta: without letta in the provider chain the call is refused before a job exists. The values are checked against the model's lists (`/v1/videos/models`) before the job is created; a value outside the list is refused with the allowed values, and nothing is sent. Other providers never receive these fields.
- `idempotency_key`: a repeated `generate` with the same key, prompt, parameters and providers returns the same job. A failed job is not reused: a new `generate` starts a new job.

## Models

The model id is set in `.omc-config.json` as `media.models.video.letta`. Model lists change often, so do not reuse an id from memory without checking. Some providers filter prompts more strictly than others; if one refuses a prompt, a different listed model can be tried instead of rewording to get around the filter.

## Writing the prompt

- Name one subject and one action. Give the camera (framing, movement) and the light.
- For several shots, list them in order with timestamps and end on the payoff shot.
- Describe sound only when the chosen model supports audio.

## Output

- `--out <file>` is not a field of `video_generate`. After `status` reports `succeeded`, copy the file at `outputPath` to `<file>`.

## Errors

The job's `error` is a code, and the Letta error text is not kept in the job file. Codes:

- `provider_error`: Letta refused the request or the render failed. The status and message are not visible here, so say the job failed and suggest a changed prompt or model. A 402 (not enough credits) also arrives as `provider_error`: tell the user to check the organization credits.
- `timeout`: the job did not finish within the timeout (300 s by default).
- `too_large`: the video is over `maxMb` (16 MB by default).
- `cancelled`, `worker_lost`: the job was stopped, or its worker stopped without a result.
- `no_provider`, `config_error`, `worker_error`: the configuration or the worker is broken; check the settings.

Do not call `generate` again for the same request without the user's consent: a repeat after a paid job starts another paid video. A `provider_error` after a request was sent is not retried on another provider.

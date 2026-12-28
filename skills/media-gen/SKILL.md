---
name: media-gen
description: Generate speech audio, a song, or a video through Letta Cloud with the tts, generate_music and video_generate tools. Use only when the user explicitly asks for speech, music, or a video.
argument-hint: "<speech|music|video> <description> [--out <file>]"
level: 2
disable-model-invocation: true
---

# Media Generation (Letta Cloud)

Routes one request to one of three generation paths. Runs only when the user invokes it by name.

## Preflight

1. `LETTA_BASE_URL` and `LETTA_API_KEY` must be set. If either is missing, stop and tell the user to authenticate with Letta Cloud. Do not ask for a speech, music, or video provider key.
2. Enable the group for the path, then check that the tool is listed:
   - speech: `OMC_ENABLE_TOOLS=tts` and `letta` in `OMC_TTS_CHAIN`.
   - music: `OMC_ENABLE_TOOLS=music`.
   - video: `OMC_ENABLE_TOOLS=media` and `OMC_VIDEO_PROVIDER=letta`.
   If the tool is missing, name the variable that is not set.
3. Letta charges the organization's credits. Do not state credit amounts unless the user asks about cost.

## Route

| Kind | Tool | Read first |
| --- | --- | --- |
| `speech` | `tts` with `output_path` ending in `.mp3` or `.wav` | `references/speech.md` |
| `music` | `generate_music` with `output_path` ending in `.mp3` | `references/music.md` |
| `video` | `video_generate` (`action: generate`), then `status` | `references/video.md` |

Read the reference for the chosen kind before the first call. Use `--out <file>` as `output_path` for speech and music; without it choose a name in the project from the description. `video_generate` has no output path: for `--out` with video, copy the file at `outputPath` to `<file>` after `status` reports `succeeded`.

## Output

- Speech and music return when the file is written. Report the path and size.
- Video returns a `job_id` at once. Report that the job was submitted and check it with `status` when the user asks. Do not poll in a loop.
- Never paste audio or video content into the reply. Share the saved path.

## Failures

- 402 (credits): tell the user the organization needs more Letta credits. Do not retry.
- 400: show the message. Correct the field it names and try once.
- 500: the tool retries once for speech and music only. Report the failure.
- Video: the job's `error` is a code, not a message. `provider_error` means Letta refused or failed the job (the text is not kept): suggest a changed prompt or model. Also `timeout`, `too_large`, `cancelled`, `worker_lost`, `no_provider`, `config_error`, `worker_error`. Do not call `generate` again without the user's consent: each new job is a new paid video.
- Never print the key, put it in a file name, or pass it on a command line.

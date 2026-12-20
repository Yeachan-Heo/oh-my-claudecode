# Speech with the `tts` tool (Letta)

Adapted from the speech-generation skill of letta-code (MIT, copyright ElevenLabs; see docs/CREDITS.md). Letta forwards the request to ElevenLabs with its own key.

## Arguments

- `text`: 1 to 15000 characters.
- `output_path`: relative to the project root. `.wav` requests WAV (`wav_44100`); any other suffix requests MP3 (`mp3_44100_128`).
- `voice_id`: required for `letta`. Use a voice the user names, or a premade voice from the list below.
- `language`: sent as `language_code`. Use an ISO code such as `fr`. Not supported by every model; unsupported codes are ignored.
- `with_timestamps`: `true` also writes the word timings to a `.json` file beside the audio, with `words`, `alignment` and `normalized_alignment`.
- `persona`: optional name from `voice.personas`. A persona can set the voice and model for `letta`.
- `sample_rate` and `bit_rate` are not sent to `letta`; the candidate is skipped when either is set.

## Models

The default model is `eleven_v4`. The persona can name another model.

| Model | Use |
| --- | --- |
| `eleven_v4` | Default. Highest quality, audio tags, voice-setting support for stability and similarity. |
| `eleven_v4_turbo` | Faster v4 for short, time-sensitive replies. |
| `eleven_flash_v2_5` | Lowest latency, 32 languages. |
| `eleven_flash_v2` | Lowest latency, English only. |
| `eleven_multilingual_v2` | Previous generation; most stable on very long text. |
| `eleven_v3` | Previous generation expressive model. |

`eleven_turbo_v2_5` and `eleven_turbo_v2` are superseded by the Flash models.

## Premade voices

- `JBFqnCBsd6RMkjVDRZzb`: George (male, warm storyteller)
- `EXAVITQu4vr4xnSDxMaL`: Sarah (female, mature, reassuring)
- `cgSgspJ2msm6clMCkdW9`: Jessica (female, playful, conversational)
- `onwK4e9ZLuTAKqWW03F9`: Daniel (male, steady broadcaster)
- `SAz9YHcvj6GT2YYXdXww`: River (neutral, relaxed)

Cloned or designed voices from another ElevenLabs account are rejected by Letta with 400.

## Delivery

With `eleven_v4`, bracketed cues in the text act as stage directions, for example `[whispers] ...` or `[pause]`. Use one emotion per clause and pair tags with punctuation. Other models ignore them.

## Errors

- 400 "Voice ... is not available": pick a premade voice.
- 400 with an ElevenLabs message: a parameter is invalid for the model, or the text is too long.
- 402: out of Letta credits. Tell the user; do not retry.
- 500: retried once by the tool; report.

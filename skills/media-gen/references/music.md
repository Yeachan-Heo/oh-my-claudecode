# Music with the `generate_music` tool (Letta)

Adapted from the music-generation skill of letta-code (MIT, copyright ElevenLabs; see docs/CREDITS.md). Letta streams the song from its music endpoint and charges its credits.

## Arguments

- Exactly one of `prompt` or `composition_plan`.
- `prompt`: what to play. Optional `music_length_ms` from 3000 to 600000. Without it the model picks a length.
- `composition_plan`: `{ chunks: [...] }`, up to 30 chunks. Each chunk has `text` (up to 6132 characters), `duration_ms` (3000 to 120000), optional `positive_styles`, `negative_styles` and `context_adherence` (`low`, `medium`, `high`). The song length is the sum of the chunk durations, so do not send `music_length_ms` with a plan. The total must not exceed 600000 ms.
- `output_path`: must end in `.mp3`. The format is `mp3_48000_192`.

The model is `music_v2_5`.

## Prompting

Write the way a producer briefs a session:

- Genre and mood: "melancholic indie folk", "triumphant orchestral trailer".
- Instruments and vocals: "fingerpicked acoustic guitar, soft female vocals".
- Tempo and key when they matter: "90 BPM", "D minor".
- Structure: "starts sparse, builds into a big chorus".
- Lyrics: in `prompt` for short songs, or in the plan's chunk `text` to place lines in a section.

Describe styles, not artists. Do not name bands or artists, and do not quote copyrighted lyrics. Put broad traits such as genre and instrumentation in the chunk styles, not in the chunk text. The first chunk's styles set the overall tone, so give it 6 or 7 styles.

## Composition plan example

```json
{
  "chunks": [
    {
      "text": "[Verse]\nWalking down an empty street",
      "duration_ms": 15000,
      "positive_styles": ["pop", "upbeat", "acoustic guitar", "120 BPM", "polished production"],
      "negative_styles": ["dark", "slow"],
      "context_adherence": "high"
    },
    {
      "text": "[Chorus]\nThis is my moment",
      "duration_ms": 15000,
      "positive_styles": ["powerful vocals", "full band"],
      "negative_styles": []
    }
  ]
}
```

## Errors

- 400 with a `bad_prompt` detail: the prompt was rejected; use the `prompt_suggestion` it returns and retry once.
- 400 `bad_composition_plan`: use the `composition_plan_suggestion` it returns.
- 402: the organization lacks credits for the longest song the request allows. A shorter `music_length_ms` lowers the requirement. Otherwise tell the user; do not retry.
- 500: retried once by the tool; report.
- A dropped connection leaves a truncated file. The tool writes only a complete reply, so retry the request.

# Intake: discovery questions

Discovery is adaptive. Ask only what the brief needs. Always start with three baseline questions, then pick the follow-ups for the style. Ask 2 to 4 questions per turn. Make a reasonable assumption when the user already implies the answer, and state it.

## Baseline (always ask first)

1. **What is the video?** One-sentence pitch.
2. **How long?** For example 5 to 30 s teaser, 30 to 90 s short, 90 s to 3 min explainer, 3 to 10 min film.
3. **Aspect ratio and platform?** 16:9, 9:16, or 1:1; YouTube, social, internal, and so on.

Do not start the brief until these three are answered.

## Style classification

Map the answer to one archetype, or to a dominant archetype with modifiers:

| Archetype | Signs |
|-----------|-------|
| Narrative film | Plot, characters, dialogue, locations |
| Product or marketing | A product or feature shown or sold, a call to action |
| Music video | A track exists; visuals follow its beat |
| Explainer | A concept taught with narration |
| Tutorial or demo | Software or terminal shown step by step |
| Abstract loop | Generative visuals, no plot, often a seamless loop |
| Real-time or installation | Audio-reactive output for a space or a live screen |

If the category is unclear, ask which one fits. Do not guess.

## Follow-ups by style

### Narrative film
- Setting and period?
- How many characters, and who speaks?
- Is there a script, a beat list, or only a premise?
- Visual approach: text-to-image then image-to-video, 3D, 2D animation, procedural, or a mix?
- Voice: TTS (which voice), recorded voiceover, or no dialogue?
- Music: provided track, commissioned, or silent?

### Product or marketing
- Product name, what it does, the one feature to show?
- Audience, and what they care about?
- Call to action: URL, install, sign-up?
- Tone: serious, playful, technical, premium?
- Brand assets: logo, palette, fonts, existing footage?
- Voiceover: which voice and language, or text only?

### Music video
- Track file path (needed to derive beats and tempo).
- Which section of the song to use?
- Genre and energy, which sets visual density?
- Lyrics on screen, or purely visual?
- Reference videos or artists?
- Performer footage: none, or clips the user will provide?

### Explainer
- The one concept and its key takeaway.
- Audience level: beginner, intermediate, expert?
- Diagram density: formulas, code, or abstract ideas?
- Narration: TTS, recorded, or on-screen text only?
- Pacing: fast and dense, or slow?

### Tutorial or demo
- Software and what it does.
- The demo script: which commands or screens, in what order?
- Terminal only, or GUI too?
- Narration?

### Abstract loop
- Mood in one word.
- Motion: zoom into itself, particle drift, waves, geometry?
- Perfect loop, or a satisfying ending?
- Audio: silent, ambient pad, or beat-synced?

### Real-time or installation
- Output: gallery wall, projector, screen, web embed?
- Audio source: live input, a file, or both?
- Reactivity: mood level or tight beat sync?
- Tool: a real-time visual tool the user has, or a web canvas?

## Always ask near the end

- Brand asset location.
- Output format: codec preference, size limit, vertical or GIF cut?
- Deadline. It sets how many tasks are realistic.
- Quality bar: rough draft, polished, or archival?
- Existing footage or assets that must appear, not only inform.

## Defaults when the user does not say

| Question | Default |
|----------|---------|
| Frame rate | 30 fps for social, 60 fps for tutorials, 24 fps for narrative |
| Resolution | 1080x1080 square, 1920x1080 for 16:9, 1080x1920 for 9:16 |
| Video codec | H.264, yuv420p, CRF 18 |
| Audio codec | AAC 192 kbps |
| Voice | The provider's neutral voice |
| Music | Silent until the user asks for music |
| Captions | On for explainers and tutorials, off otherwise |
| Quality bar | Polished final |

State every assumption in one line before the brief is written.

## Anti-patterns

- Asking ten questions in one turn.
- Asking what the brief already states.
- Drilling into style questions before classifying the style.
- Treating "make a video" as enough to start.

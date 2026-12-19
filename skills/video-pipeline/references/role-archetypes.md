# Role Archetypes

A library of roles for video production. Compose a team from it; do not clone a fixed roster. Most videos need 4 to 7 roles. The director is always present, and it is the session running this skill, not a worker.

Each role becomes one worker in `omc team` and one role file `.omc/video/<slug>/roles/<role>.md`. `omc team` has a fixed list of agent roles, so the library role name is written into the first sentence of the worker's numbered line instead of the agent role.

Tools use Claude Code names. Skills named below that are not part of OMC (for example `ascii-video`, `manim-video`, `comfyui`) are external: the user must have them installed before the team starts, and the brief lists them under `requires:` or in the scene notes.

## Role table

| Role | Tools | Outputs |
|------|-------|---------|
| `director` | none (session agent, no worker) | `brief.md` |
| `renderer` | Bash, Read, Write | `scenes/scene-NN/clip.mp4` |
| `editor` | Bash, Read, Write | `output/final.mp4` |
| `writer` | Read, Write | `script.md`, `narration.md` |
| `visual-designer` | Read, Write, Bash | `visual-spec.md` |
| `storyboarder` | Read, Write | `storyboard.md` |
| `cinematographer` | Read, Write, Bash | `scenes/scene-NN/VISUAL_SPEC.md` |
| `voice-talent` | Bash, Read, Write | `audio/voiceover/line-NN.mp3` |
| `music-supervisor` | Bash, Read, Write | `audio/track.mp3`, `audio/beats.json` |
| `audio-mixer` | Bash, Read, Write | `audio/final-mix.mp3` |
| `captioner` | Bash, Read, Write | `output/captions.srt` |
| `masterer` | Bash, Read, Write | `output/final-9x16.mp4` |
| `reviewer` | Bash, Read | `review-notes.md` |

## Director

### director

The vision holder. Reads the brief, approves the team, starts each phase's team with its numbered lines, reads worker output, and asks for changes by starting a rework phase. The director never renders, edits media, or writes scene files itself. Any concrete work becomes a worker's line in a team's start.

- **Tools:** none beyond coordination (`omc team api`, `omc team status`)
- **Outputs:** `brief.md`
- **Owns:** the approval gate on the brief and the final review

## Always present

### renderer

A worker that produces visual content for one or more scenes. Loads the creative skill that fits the scene style, named in its role file. Several renderers can run in parallel, each with a different skill.

- **Tools:** Bash, Read, Write
- **Outputs:** `scenes/scene-NN/clip.mp4`

Specialized renderer variants, one per style. Do not overload one renderer with several styles; the worker loads one skill at a time.

| Variant | External skill (user installs) | Best for |
|---------|-------------------------------|----------|
| `renderer-ascii` | `ascii-video` | Terminal aesthetic, audio-reactive grid |
| `renderer-manim` | `manim-video` | Math and algorithm explainers |
| `renderer-p5js` | `p5js` | Generative art, particles, shaders |
| `renderer-comfyui` | `comfyui` | AI-generated stills and clips from local workflows |
| `renderer-procedural` | none (Python with PIL and ffmpeg) | Custom procedural content |
| `renderer-motion-graphics` | none (Remotion CLI) | Kinetic typography, UI animation |

### editor

Assembles the final cut from the clips. Uses ffmpeg for stitching, fades, and transitions. Checks each clip's duration against the scene timing before assembly, and reads durations from the renderer output, not from the brief.

- **Tools:** Bash, Read, Write
- **Outputs:** `output/final.mp4`

## Pre-production roles

### writer

Writes script, dialogue, and narration copy. Use for any video with spoken words beyond a tagline.

- **Tools:** Read, Write
- **Outputs:** `script.md`, `narration.md`

### visual-designer

Sets the visual identity: mood, palette, typography, and one reference frame per style. Its `visual-spec.md` is the input for every renderer.

- **Tools:** Read, Write, Bash
- **Outputs:** `visual-spec.md`

### storyboarder

Maps the brief to a shot list with timing. Needed for narrative film and music video.

- **Tools:** Read, Write
- **Outputs:** `storyboard.md`

### cinematographer

Sets framing, color, motion, and transitions for each scene. Reviews renderer output for visual consistency.

- **Tools:** Read, Write, Bash
- **Outputs:** `scenes/scene-NN/VISUAL_SPEC.md`

## Audio roles

### voice-talent

Generates voiceover from a script, through the TTS service the brief names. The user may supply recorded voiceover instead, in which case this role is dropped.

- **Tools:** Bash, Read, Write
- **Outputs:** `audio/voiceover/line-NN.mp3`

### music-supervisor

Prepares the music track. For a music video it also writes a beat map and key timestamps.

- **Tools:** Bash, Read, Write
- **Outputs:** `audio/track.mp3`, `audio/beats.json`

### audio-mixer

Mixes voiceover, music, and sound effects. Sets levels, ducks music under voice, and normalizes loudness.

- **Tools:** Bash, Read, Write
- **Outputs:** `audio/final-mix.mp3`

## Post-production roles

### captioner

Generates subtitles and burns them in when the brief asks for them. Explainers and tutorials usually need captions; narrative films often do not.

- **Tools:** Bash, Read, Write
- **Outputs:** `output/captions.srt`

### masterer

Encodes the platform variants (square, vertical, full HD) after the editor delivers the final cut.

- **Tools:** Bash, Read, Write
- **Outputs:** `output/final-9x16.mp4`

### reviewer

A neutral quality gate. Watches the cut against the brief and reports what is off: pacing, sync, brand, and technical quality.

- **Tools:** Bash, Read
- **Outputs:** `review-notes.md`

## Composing teams

- Always: director, at least one renderer, and an editor.
- Add a writer when scripted dialogue or narration is longer than a tagline.
- Add a storyboarder when the brief has more than five distinct beats and the brief does not list them.
- Add a cinematographer when several renderers must share one visual language. With a single renderer, its role file is enough.
- Add a music-supervisor when a track is given and its rhythm matters.
- Add a voice-talent for any voiceover, and an audio-mixer when there are two or more audio sources.
- Add a captioner for explainers, tutorials, and any platform where video plays muted.
- Add a reviewer for high-stakes deliverables. Skip it for quick experiments.
- Add a masterer only when several platform deliverables are required.
- Aim for 4 to 7 roles. A 30-second teaser does not need 20 tasks.

## Anti-patterns

- **One renderer for every style.** Mixed styles in one worker cause thrashing. Use specialized variants.
- **A worker per scene.** Workers are per role. Eight scenes use one or two renderers.
- **A general worker that does everything.** Task routing breaks down when every task fits every worker.
- **No reviewer for an important delivery.** It saves time and ships defects.
- **Keys or values in role files.** Role files name env variables only; values stay in the user's environment.

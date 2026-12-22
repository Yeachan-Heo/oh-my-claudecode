---
name: ui-design-qa
description: "Design contract for UI, web, dashboard, and TUI work: pick one design branch and write DESIGN.md before code, showcase components before screens, and finish only with fresh full-surface visual evidence."
level: 2
disable-model-invocation: true
---

<!-- Adapted from gajae-code docs/ui-design-visual-qa.md (MIT, Copyright 2025-2026 Yeachan-Heo and Gajae Code Contributors). -->

<Purpose>
Use this skill before writing broad UI code and again before calling UI work done. It fixes the design source, the component harness, and the visual QA evidence the work must carry.
</Purpose>

<Use_When>
- Building or changing a web page, dashboard, desktop surface, terminal UI, or TUI
- A plan or PR touches layout, styling, or component states
- Completing a UI task that needs visual evidence
</Use_When>

## Required branch before implementation

Before writing broad UI code, choose and record exactly one branch in the plan, issue update, PR body, or local `DESIGN.md`:

1. **Existing design system** - the product already has a `DESIGN.md`, component system, theme, or comparable visual grammar. Read it first and update it when the change extends the system.
2. **Greenfield selected references** - no usable system exists. Pick a small shortlist of public design references before implementation, record the references you loaded, and translate them into first-party project guidance. Do not copy raw vendor files into the repository.
3. **Extract existing system first** - the surface exists but its rules are implicit. The first deliverable is a minimal `DESIGN.md` that extracts the current tokens, layout grammar, component anatomy, and state rules before new screens are built.

A UI task that skips this branch selection is not ready for implementation.

## DESIGN.md source material

Create or update the nearest product `DESIGN.md` before broad product-screen work. It must be first-party source material for the implementation, not a screenshot dump or mood board. Use this template:

```markdown
# DESIGN.md

## Tokens
Colors, typography, spacing, radii, borders, iconography, density, terminal color roles, and contrast constraints.

## Layout grammar
Grids, page regions, navigation, hierarchy, rhythm, empty space, alignment, and composition rules.

## Component anatomy
Named parts, slots, content rules, affordances, constraints, and when not to use each component.

## States
Default, hover, active, focus, disabled, loading, empty, error, selected, expanded or collapsed, and permission or connection failure states where relevant.

## Motion and depth
Timing, easing, transitions, shadows or elevation, overlays, focus movement, and reduced-motion behavior.

## Responsive behavior
Mobile, tablet, desktop, narrow and wide terminal, font scaling, wrapping, overflow, and high-density layouts.
```

For greenfield selected references, `DESIGN.md` names each selected reference and explains what was translated from it. It never embeds raw third-party text as the system of record.

## Component showcase before product screens

Build or update a component showcase or state harness before broad product screens. The harness may be Storybook, a local route, a CLI or TUI fixture, a docs page with runnable examples, or a purpose-built screenshot fixture, but it must expose every state the surface needs.

The harness covers:
- every state in `DESIGN.md` that the component supports;
- realistic content, including long strings, empty content, error copy, and text where localization matters;
- mobile, tablet, and desktop widths, or narrow, medium, and wide terminal sizes, as applicable;
- keyboard focus and other accessibility-visible states for interactive components.

Product screens follow only after the harness shows that the component vocabulary is stable enough to reuse.

## Visual QA contract

Visual QA is completion evidence. A UI change is not done until it has fresh full-surface evidence from the current branch.

Required evidence:
- **Fresh capture** - generated after the current implementation, never reused from an older branch, a design reference, or an unrelated run.
- **Full-surface coverage** - every page, route, modal, drawer, tab, breakpoint, component state, and error, empty, or loading state in scope. A few sampled screenshots are not enough.
- **No hidden tails** - scrollable surfaces need evidence for the top, middle, bottom, sticky regions, overflow behavior, and any virtualized content boundary.
- **CJK semantic line breaks block completion** (surfaces with CJK copy only) - Korean, Japanese, Chinese, and mixed CJK and Latin copy must not wrap in semantically broken or visually misleading ways. Bad CJK line breaks are blocking defects, not cosmetic polish.
- **Independent review before done** - a reviewer that did not write the implementation inspects the full evidence set against `DESIGN.md`, the component harness, and the acceptance criteria.
- **Evidence references** - PRs link or attach the current evidence instead of describing it only in prose.

## Terminal and TUI evidence

Terminal and TUI work must keep terminal semantics. Capture the pane with the OMC command:

```bash
omc capture-terminal --pane <id> --out <dir>
omc capture-terminal --from-file <ansi-text-file> --out <dir>
```

`--pane` reads a tmux, cmux, or herdr pane. `--from-file` reads ANSI text saved earlier. The command writes:
- `terminal.txt` - readable plain text;
- `terminal-ansi.txt` - text with ANSI SGR color and style sequences kept for replay and review. When the multiplexer gives plain text only, or when secret masking changed the text, this file equals `terminal.txt` (`ansi` is then `false`);
- `terminal.html` - the ANSI styles rendered as HTML for browser review. It shows only colours, bold and reverse video; underline, italic and dim codes are not rendered there, so read them in `terminal-ansi.txt`;
- `metadata.json` - `cols`, `rows`, `capturedAt`, `command`, `source` (`live` or `fixture`), and `ansi`.

Add `terminal.png` from the styled rendering when image evidence helps. Reject flattened text evidence when the change depends on color, emphasis, cursor state, layout, wrapping, or other ANSI behavior.

## Provenance boundary

Do not copy third-party design corpora, screenshots, brand guides, prompt packs, or critique material into the repository. Write first-party `DESIGN.md` guidance, cite public sources by link, and keep a short reference index that records why each source was consulted. Raw corpus files, copied design-system text, screenshots, or asset packs need an explicit design and provenance review before they are added.

## PR checklist

For UI work, put this checklist in the PR body or the equivalent review artifact:

- [ ] UI workflow branch selected: existing `DESIGN.md`, greenfield selected references, or extract existing system first.
- [ ] `DESIGN.md` created or updated with tokens, layout grammar, component anatomy, states, motion and depth, and responsive behavior.
- [ ] Component showcase or state harness exists before broad product screens.
- [ ] Fresh full-surface visual evidence covers every in-scope page, state, and breakpoint, with no sampling.
- [ ] If the surface has CJK copy: CJK semantic line breaks were checked, and defects were fixed before completion.
- [ ] Terminal or TUI evidence keeps ANSI semantics (`omc capture-terminal`).
- [ ] An independent review inspected the evidence before the work was marked done.

Task: {{ARGUMENTS}}

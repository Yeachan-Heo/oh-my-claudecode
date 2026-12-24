# Visual parity

Native owner: [visual-verdict](../../visual-verdict/SKILL.md). Pixel equivalence is the contract. Selection returns instructions, not a screenshot or a parity verdict.

## Procedure

1. Before migration, capture an immutable visual baseline across the component's relevant states. When matching two implementations, capture both under the same viewport, fonts, data, scale, and rendering conditions. A missing baseline blocks a parity claim.
2. Freeze the screenshot procedure, comparison settings, and baseline. Do not edit the procedure, tamper with a baseline, or restructure a component merely to hide a difference. If the baseline itself looks wrong, stop for the owner's decision rather than replacing it.
3. Migrate shared components first as a blocking phase. Then move one component at a time through an authorized [execute](../../execute/SKILL.md) pass. Independent components may use isolated native [team](../../team/SKILL.md) work only under explicit mode authorization. Shared writes never race.
4. Drive the actual component states with available browser or UI controls. Compare screenshots using the fixed image-diff procedure. Locate the script first, because a compact install sets only `OMC_PLUGIN_ROOT`: `for H in "${CLAUDE_PLUGIN_ROOT:-}/skills/visual-qa" "${OMC_PLUGIN_ROOT:-}/skills/visual-qa"; do [ -f "$H/scripts/visual-qa.mjs" ] && break; H=; done; [ -n "$H" ] || exit 1; node "$H/scripts/visual-qa.mjs" image-diff <a.png> <b.png> --json`. Parity holds only at `diffPixels: 0`. Any nonzero pixel delta fails exact parity. Diagnose the delta and rerun the component check before starting the next. Do not silently add a tolerance or mask.
5. Use a separate [review](../../review/SKILL.md) pass and [verify](../../verify/SKILL.md) evidence. No image-diff tool or no reproducible capture means parity is unverified, even when the page looks right by eye.
6. If publishing is authorized, use [opening a PR](opening-a-pr.md) per component or safe batch. Do not start a recurring loop to repeat the comparisons.

## Availability and boundaries

Browser controls and image comparison depend on the host. The visual-verdict owner can assess screenshots but does not replace a deterministic image diff. Disclose absent controls, fonts, baseline states, or comparison tooling. Do not install tools, change permission policy, rewrite the baseline, or publish from selection.

Return each migrated component and its exact diff result, baseline and screenshot locations, fixed comparison command, and remaining components.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/visual-parity.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).

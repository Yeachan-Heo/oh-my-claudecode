# Prototype

Native owner: [architect](../../architect/SKILL.md). The output is a design decision and a throwaway artifact. Selection does not create production code or authorize external requests.

## Procedure

1. State the decision that an experiment can settle, such as interaction, layout density, behavior, timing, or implementation approach. With no decision to settle, route to [feature](feature.md).
2. When the direction is open, gather allowed references and summarize the available directions. Ask for a genuine product preference only when a local experiment cannot settle it. Skip reference gathering when the direction is already fixed. Do not send project or personal details to outside services without authorization.
3. Build in an isolated scratch directory, away from production source. Use the lightest already available stack. For a visual choice, use plain HTML, CSS, and JavaScript with a local preview. For behavior or timing, use the smallest script that exercises the question. Do not add production abstractions, a test framework, or polish that does not affect the decision.
4. Compare at least the plausible alternatives. For visual variants, put labeled choices behind one switcher when practical. Try and discard approaches cheaply instead of defending the first one.
5. Observe the deciding behavior directly. Capture each visual state and drive its interaction with an available browser. For timing or behavior, record output, event order, or timing under the conditions that matter. The observation is the experiment's check, not proof that the prototype is production-ready.
6. Present alternatives, evidence, tradeoffs, and a recommendation. Give the scratch path and say plainly that the code is throwaway. Hand the selected design to [feature](feature.md) for an authorized production build.

## Availability and boundaries

The source's CDN imports and hot-reload server are conveniences, not prerequisites or authority to install dependencies or use the network. Prefer local tools already present. If browser control or a timing probe is unavailable, name the missing observation and leave the decision unverified. Do not start a persistent watcher, paid API, or deployment.

Return the variants, screenshots or observed output, recommendation, tradeoffs, and throwaway-artifact path.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/prototype.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).

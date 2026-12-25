# Visual QA checklist (A to J)

Give each item exactly one verdict: PASS, FAIL, UNVERIFIED, or N/A. Name the capture that supports it. Use N/A only when the surface has no such element. When the capture needed to judge an item is missing, the verdict is UNVERIFIED with reason `blocked_capability`.

## A. Layout
- A1 Every captured surface fits its frame at every captured size; nothing is clipped, overlapped, or pushed off screen.
- A2 Spacing repeats on one grid; equal elements have equal gaps and aligned edges.

## B. Hierarchy
- B1 The primary action or message is the most prominent element; secondary items are visibly weaker.
- B2 Headings, labels, and body text form distinct levels; no two levels look alike.

## C. Text
- C1 Text is readable at every captured size; truncation shows an ellipsis or a wrap, never a cut glyph.
- C2 Copy is complete: no placeholder text, no raw key name, no empty label.

## D. Touch and click targets
- D1 Every interactive target meets the minimum size of the design system (44 by 44 points on touch surfaces).
- D2 Adjacent targets are separated enough that one tap or click hits one target.

## E. Contrast and themes
- E1 Text and icons meet the contrast ratio set by the design system (4.5:1 for body text) in every captured theme.
- E2 Light and dark themes show the same content; no element disappears in one theme.

## F. Consistency
- F1 Components with the same role look and behave the same across surfaces; a new variant is recorded in `DESIGN.md`.
- F2 Icons, corner radii, and elevation come from the same tokens as the rest of the surface.

## G. Motion
- G1 Transitions are short, purposeful, and do not hide content; reduced-motion settings are respected where the platform has one.
- G2 Nothing flashes or moves while the surface is idle.

## H. States
- H1 Empty, loading, error, and disabled states each exist and differ from the normal state.
- H2 Every state in scope has a capture; a missing state is UNVERIFIED, not PASS.

## I. Keyboard and accessibility
- I1 Every control is reachable by keyboard in a logical order, and focus is visible.
- I2 Controls have accessible names, and status is not conveyed by color alone.

## J. Platform conventions
- J1 Navigation, dialogs, and system controls follow the conventions of the captured platform (web, terminal, or native).
- J2 Terminal surfaces restore the cursor and colors on exit and handle resize without corruption.

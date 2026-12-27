<!-- Adapted from loopx (Apache-2.0): capabilities/manager_context/templates/REPORTING.md. Rewritten for OMC. -->

# Reporting

Read this before writing any report from `scripts/report.mjs`. A report explains; it does not create goals,
change tasks, merge or publish.

## Window

- Say the window in the report: start and end, with the zone. The default is the previous local midnight to the
  reading time. Do not call it a rolling 24 hours.
- A periodic report covers one fixed half-open window `[start, end)`. Events exactly at `end` belong to the next window.
- A window with no events still gets a report. Say "no completed items in this period" and list what is still open.
- Events after the window end belong to the next window; a periodic report does not list them.

## Read everything the window needs

- Read every root the owner gave. A root that was not read is a coverage gap, never "no progress".
- Read the plan inventory in full. The script pages through `listPlanInventory`; do not report from the first page alone.
- Read the ledger events of each plan in the window. A ledger line that cannot be parsed is a gap, not an empty period.
- Link each delivery to its plan and goal. Do not show only the latest entry when earlier entries in the window matter.

## Separate the stages

For each item name the stage it has reached, in this order: planned, committed, requested, received, adopted,
executed, independently verified, delivered to the owner. A commit, a file on disk or a read receipt does not
replace an end-to-end result check.

## Evidence levels

Mark every claim with its level:

- **Observed now**: read by this report, with the source and its time.
- **Recorded**: a ledger or receipt entry. Say when it was written, which is not always when the work finished.
- **Inferred**: a conclusion drawn from the above. Say what it rests on.

Claims in a session's own records (self-reported status, checkpoint reasons) are recorded, not observed.

## Coverage gaps

List, in one place:

- roots with no state of their own (`no_omc_dir`: missing, not a directory, outside git and workspaces, or a repository with no `.omc` directory yet),
  roots whose state root another root already reads (`shares_state_root`), and roots that could not be read,
- plans whose files could not be read (`plans_unreadable`),
- ledgers that could not be read or parsed (`ledger_unreadable`, `ledger_unparsed`),
- missed cadence windows (`missed_cadence`), with their count,
- inventory errors (`inventory_unavailable`) when the report could not run at all.

A gap changes the conclusion's scope. State the scope in the first paragraph.

## Costs

Give budget limits, observed spend and unknown parts as three separate numbers. Do not estimate a bill from
context size, test results or call counts.

## Structure

Use these sections in this order. Skip a section only when it is empty, and say so.

1. **Window and judgment**: the window, zone and coverage in two or three sentences. Then the most important conclusion.
2. **Delivered and its effect**: what changed, where to see it, what problem it solves, and the verification level.
3. **Still owed**: the stage each open item has reached, the exact missing step, the owning session, and the path that can continue.
4. **Owner decisions**: blocking decisions first, with each option's effect and a suggested order. Non-blocking items
   next. If nothing new needs a decision, write "No new items need a decision in this window."
5. **Evidence and coverage**: sources with their read time, the window again, and the gaps.

Put the owed items together by subject. Do not list bare task ids or counts instead of content.

## Clickable references

Every public PR, issue, release, commit or workflow run is a full link. Private material stays described by role,
record date and topic. Never invent a link.

Keep under length limits: when a structured field has a character limit, split the linked items across several
entries instead of dropping the links.

---
name: superpowers
description: How Arachnest works beside the Superpowers plugin's workflow (brainstorming, writing-plans, executing-plans, subagent-driven-development). Use when a question asks what was decided on a topic, whether an option is allowed, or what work is open, in a repository with docs/superpowers specs and plans; when brainstorming or planning starts on a topic; when a design spec is approved; when an implementation plan is saved; and when a plan's execution finishes or is abandoned, in a project with an Arachnest memory.
---

# Arachnest with Superpowers

Superpowers keeps its own record in the repository: a design spec from brainstorming (`docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`, or `docs/specs/` in older versions), an implementation plan from writing-plans (`docs/superpowers/plans/YYYY-MM-DD-<feature>.md`, or `docs/plans/`), then executing-plans or subagent-driven-development carrying it out. Those files stay as they are. Arachnest keeps the short answer beside them: which decision on each topic is current, and which work is still open, so a later session needn't re-read every old spec to find out.

The topic of a fact is the question it answers ("session storage"). Reuse a topic exactly as `brain_latest_state` or `brain_search` shows it, so a new decision lands beside the one it changes.

## Questions about what was decided

"What do we use for X now?", "is Y still allowed?", "what's left on Z?": `brain_latest_state` with the project and the topic (or `brain_search` with the question's words) answers from the current decision, the ones it replaced, pending proposals and the open plan items. A spec or plan is worth opening after that, for the detail Arachnest doesn't carry, such as which of a plan's steps are still unticked, or for a topic it has nothing on. That spares reading every spec on a topic to work out which one is newest.

## Before brainstorming or planning on a topic

`brain_latest_state` with the project and the topic (or `brain_search` with the topic's words) gives the current decisions with their reasons and the open work. Starting from that, the brainstorm builds on what was decided, and only the specs it names need reading.

## When a design spec is approved

One `brain_remember` per decision in the spec, each on the topic of the question it answers (an existing topic when there is one):
- `reasoning` names the spec file and, once it's committed, the commit (`docs/superpowers/specs/2026-03-02-session-storage-design.md`, `a1b2c3d`), and why the spec decided it;
- `cite` with the user's approving words, copied exactly, when they said something ("Approved, go with cookies"), with the session id;
- a decision that changes an earlier one on the same topic passes `supersedes` with that fact's id, from `brain_latest_state`.

Approaches the spec considered and turned down aren't decisions to record; the chosen one is.

## When a plan is saved

One open work item for the plan as a whole, not one per task or step: `brain_remember` with `kind: "task"`, `objectValue` naming the plan and its file (`Carry out the plan "Session cookies" (docs/superpowers/plans/2026-03-03-session-cookies.md)`), on the topic of the decision it carries out, `confirmed: true`. Keep the id it returns: it's the one to close.

## When the plan's execution finishes or is abandoned

Close that item with a reason: `brain_update` with its id, `workState: "done"` (or `"dropped"` for an abandoned plan) and a `reason` such as "all tasks complete, merged in 4f5e6d7" or "replaced by the 2026-04 plan". Or, when there's a fact worth keeping about the result, `brain_remember` with `factType: "event"` and `closes: [its id]`. Work the plan left undone goes on as its own open item, on the same topic.

## Existing specs and plans

`/arachnest:import-docs` reads a repository's existing specs, plans and ADRs, oldest first, and records their decisions and open work after a dry run the user approves.

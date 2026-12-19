---
name: superpowers
description: How Arachnest works beside the Superpowers plugin's workflow (brainstorming, writing-plans, executing-plans, subagent-driven-development). Use when a question asks what was decided on a topic, whether an option is allowed, or what work is open, in a repository with docs/superpowers specs and plans; when brainstorming or planning starts on a topic; when a design spec is approved; when an implementation plan is saved; and when a plan's execution finishes or is abandoned, in a project with an Arachnest memory.
---

# Arachnest with Superpowers

Superpowers keeps its own record in the repository: a design spec from brainstorming (`docs/superpowers/specs/YYYY-MM-DD-<topic>-design.md`, or `docs/specs/` in older versions), an implementation plan from writing-plans (`docs/superpowers/plans/YYYY-MM-DD-<feature>.md`, or `docs/plans/`), then executing-plans or subagent-driven-development carrying it out. Those files stay as they are. Arachnest keeps the short answer beside them: which decision on each topic is current, and which work is still open, so a later session needn't re-read every old spec to find out.

The topic of a fact is the question it answers ("session storage"). Reuse a topic exactly as `brain_latest_state` or `brain_search` shows it, so a new decision lands beside the one it changes.

## Questions about what was decided

"What do we use for X now?", "is Y still allowed?", "what's left on Z?": `brain_latest_state` with the project and the topic (or `brain_search` with the question's words) answers from the current decision, the ones it replaced, pending proposals and the open plan items. A spec or plan is worth opening after that, for the detail Arachnest doesn't carry, such as which of a plan's steps are still unticked, or for a topic it has nothing on. That spares reading every spec on a topic to work out which one is newest. A topic name that doesn't match comes back as `topicNotFound` with the project's topics ranked best first. When `strong` is above 0, the first of them, then the second, is usually the topic meant (three calls in all). When `strong` is 0, none is a close match: go straight to `brain_search` with the question's words, which also covers the rest.

## Before brainstorming or planning on a topic

`brain_latest_state` with the project and the topic (or `brain_search` with the topic's words) gives the current decisions with their reasons and the open work. Starting from that, the brainstorm builds on what was decided, and only the specs it names need reading.

## When a design spec is approved

One `brain_remember` per decision in the spec, each on the topic of the question it answers (an existing topic when there is one):
- `reasoning` names the spec file and, once it's committed, the commit (`docs/superpowers/specs/2026-03-02-session-storage-design.md`, `a1b2c3d`), and why the spec decided it;
- `cite` with the user's approving words, copied exactly, when they said something ("Approved, go with cookies"), with the session id;
- a decision that changes an earlier one on the same topic passes `supersedes` with that fact's id, from `brain_latest_state`.

Approaches the spec considered and turned down aren't decisions to record; the chosen one is.

## When a plan is saved

One open work item per task of the plan (its `### Task N:` headings; the steps under a task are not items): `brain_remember` with `kind: "task"`, `objectValue` the task's title exactly as the plan writes it (`Remove localStorage tokens`), `reasoning` naming the plan file, on the topic of the decision it carries out, `confirmed: true`. Keep the ids it returns: they're the ones to close.

## When a task is finished, or the plan is abandoned

When a task's boxes are all ticked, close its item: `brain_update` with its id, `workState: "done"` and a `reason` such as "ticked in the plan, merged in 4f5e6d7". Or, when there's a fact worth keeping about the result, `brain_remember` with `factType: "event"` and `closes: [its id]` (up to 10 ids in one call). When the plan is abandoned or replaced, drop its open items: `workState: "dropped"` with a reason such as "replaced by the 2026-04 plan".

## Existing specs and plans

`/arachnest:import-docs` reads a repository's existing specs, plans and ADRs, oldest first, and records their decisions and open work after a dry run the user approves.

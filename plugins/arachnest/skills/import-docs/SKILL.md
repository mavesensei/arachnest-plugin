---
name: import-docs
description: Import a repository's existing design specs, implementation plans and ADRs (Superpowers' docs/superpowers/specs and plans, docs/specs, docs/plans, docs/adr, docs/decisions, decisions/) into Arachnest as decisions and open work, oldest first, after a dry run the user approves. Skips files imported before.
argument-hint: "[path]"
disable-model-invocation: true
---

# Import specs, plans and ADRs into Arachnest

This reads the repository's own decision documents on this machine and records what they decided, and the work still open, with `brain_remember`. Files are read here, by this session; their content reaches Arachnest only through the `brain_remember` calls below, as facts and reasoning. Nothing is written until the user agrees to the dry run. It works the same on any Git host (GitHub, GitLab, Bitbucket), because it reads local files.

The helper script only reads and writes local files: it finds the files, orders them oldest first, hashes them and drafts the facts. Run it with Node:

```bash
node "${CLAUDE_SKILL_DIR}/import-docs.mjs" scan $ARGUMENTS
```

With a path, only the files under it (or that one file) are scanned; without one, the folders `docs/superpowers/specs`, `docs/superpowers/plans`, `docs/specs`, `docs/plans`, `docs/adr`, `docs/decisions` and `decisions/` of the repository.

## 1. Scan and dry run

1. Run the scan. Its JSON lists each file with `kind` (spec, plan or adr), `date`, `sha256` (its first 12 characters), `skip` (already imported, same content), `changed` (imported before, content changed since), `drafts`: the facts it proposes, and `excerpt`: the document's own words on why (`why`), what it chose (`chosen`, `proposal`), the options it weighed (`options`) and what it replaces (`replaces`). A plan also has `status` (open, finished, abandoned or superseded) and `tasks` (how many are open and done). An ADR (any decision record: ADR, PEP, TEP, RFC) has `status` (accepted, superseded, withdrawn, rejected, deprecated, proposed, deferred, or unknown), read from its own metadata wherever it keeps it (front matter, a PEP-style header, a `Status:` line or bullet, a metadata table, the "## Status" section), `statusText` as written, `supersededBy` when a later record in this import replaces it, and `issues`: what is missing or contradictory in its metadata.
2. Find the project: `brain_context`, or the linked project the session start names. Then `brain_latest_state` for that project, so topics already in Arachnest are reused exactly as they are spelled there, and so you know each topic's current decision.
3. For every file that isn't skipped, turn its drafts and excerpt into the facts you would record. The excerpt usually carries what a fact needs; open the file itself only when it doesn't (the choice or its reason isn't there), and then once: the dry run and the recording both work from what was read.
   - a spec: one fact per decision it makes. A draft with `needsReading: true` came from a spec without a "Decisions" section: write its decisions yourself from the excerpt (the approach chosen, the constraints settled), each on the topic of the question it answers;
   - an ADR: its draft as it stands. An accepted ADR is a decision, on its topic. A proposed or draft one is an open question that names the option it proposes, in the ADR's words (the draft does: "Proposed, not decided: We propose moving billing from no cache to in-process LRU …"); a deferred one too ("Deferred, not decided: …"). A superseded, withdrawn, rejected or deprecated ADR is history, never the current decision: its draft is an event (`factType: "event"`), "Rejected, not in force: …", naming its successor when there is one (`replacedBy`);
   - a chain of ADRs, each replaced by the next (the scan follows `Superseded-By`, `Replaces`, `Supersedes` and "superseded by ADR-0012" to the records they name): the scan drafts them on one topic, the topic of the record in force, oldest first, each draft's `supersedes` naming the one before, so the newest is current and each older one replaced. Keep that topic for the whole chain;
   - an ADR's `issues`: say each in the dry run, with the file. A draft with `unsure` (no status line, a template placeholder, a status that says two things, status lines that disagree) is recorded tentative (`confirmed: false`) unless the user confirms it in the dry run; a status that says both in force and not in force was already drafted as not in force;
   - a plan: one open work item per unticked task (`kind: "task"`), its title exactly as the plan writes it, on the topic of the decision the plan carries out. Its steps are not items of their own. Finished tasks record nothing. An abandoned plan (marked so in its status line) and a superseded one (a later spec or ADR records a different decision on its topic; one that only restates the plan's decision replaces nothing) record no open items, whatever boxes are unticked; when the scan can't tell (a later decision on a differently named topic), the topic's current decision in `brain_latest_state` can: a plan that carries out a replaced decision is superseded;
   - a plan imported before: a task ticked since has a draft that closes its item (`factType: "event"`, `closes`), with the file and its hash as the evidence; a task removed from the plan, or left in a plan now abandoned or superseded, has a `drop` draft. An earlier version recorded one item for the whole plan; a finished plan's item gets a draft that closes it, any other's a `drop` draft, and each open task its own item;
   - a draft's `supersedes` (`"<path>#<n>"`) points at an earlier draft on the same topic: the newer document replaces the older decision. A `changed` file lists `previousFacts`, the ids its earlier import recorded: a new decision on the same topic replaces the one among them.
   - When the topic's current decision in Arachnest is newer than the document, leave that decision out: Arachnest already has a later answer. Say so in the summary.
4. Show the dry run, and ask before writing anything:
   - files found, already imported (skipped), to import;
   - per file, the facts you'd record: topic, the decision or the open item, and which earlier decision it replaces or which item it closes;
   - each ADR's `issues`, and which facts would be recorded tentative because of them;
   - the total number of facts;
   - that `.arachnest/imported-docs.json` will be written in the repository, so a later run skips these files (it can be committed, so teammates' runs skip them too).

If the user doesn't agree, stop: nothing was written.

## 2. Record, oldest first

In the scan's order. Facts on different topics can go out together, several `brain_remember` calls in one message; a fact that replaces another waits for the id of the one it replaces.

1. One `brain_remember` per fact, with `subjectName` the project, the topic (an existing one exactly when the question is the same), `predicate` (`decided` for a decision), `objectValue` the decision or the work item, `title` one readable sentence, and `confirmed: true` for a spec or an ADR in the repository and for a plan's open item (`confirmed: false` for a draft marked `unsure` that the user didn't confirm). `reasoning` names where it came from: `Imported from <path> (sha256 <the scan's 12 characters>)`, the commit that last changed it when you know it (`git log -1 --format=%h -- <path>`), and why it was decided, as the document says. No `cite`: the words are the document's, not this session's.
   - a decision that replaces an earlier one: `supersedes` with the id that earlier `brain_remember` returned (or one of `previousFacts`, or the topic's current fact from `brain_latest_state`);
   - an open item: `kind: "task"`, on the topic of its decision;
   - an ADR's event draft (superseded, withdrawn, rejected, deprecated): `factType: "event"`, the draft's value as `objectValue`; it replaces nothing;
   - closing a ticked task's item: `factType: "event"`, `closes: [<id>]`, the draft's value as `objectValue`, reasoning `Imported from <path> (sha256 …): the task is ticked`. The item then shows who closed it, when, and the plan file as the reason, as it would after Mark done;
   - a `drop` draft: `brain_update` with its id, `workState: "dropped"` and the draft's `reason`. `brain_update` changes only items you recorded (or any, for the project's owner); one a teammate recorded is left open and named in the summary.
2. When every fact of a file was recorded, mark the file, with the ids `brain_remember` returned and, for a plan, `tasks`: each still-open task's title and its item's id (`{}` when none is open). For a plan imported before, that is the scan's `recordedTasks`, less the items closed or dropped, plus the new ones. Several files go in one call:

   ```bash
   node "${CLAUDE_SKILL_DIR}/import-docs.mjs" mark '[{"path": "<path>", "sha256": "<the scan's sha256>", "facts": ["<id>", "..."], "tasks": {"<task title>": "<id>"}}, ...]'
   ```

   The helper hashes each file itself and refuses the whole call if a file changed since the scan. It runs as written, one plain `node` command with the JSON inline, without shell variables, functions, pipes or temporary files, so a permission rule for `node` covers it.

   A plan with no new fact (its open tasks recorded already) is still marked, with the same `tasks`. A file with a failed call is not marked, so the next run tries it again.
3. A `topic_similar` or `needs_review` answer says what to do: follow it, or ask the user.

At the end, say what was recorded (decisions, replaced decisions, open items, closed and dropped items, records kept as history, facts recorded tentative), what was skipped and why, and that `.arachnest/imported-docs.json` changed.

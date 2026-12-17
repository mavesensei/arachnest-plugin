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

1. Run the scan. Its JSON lists each file with `kind` (spec, plan or adr), `date`, `sha256` (its first 12 characters), `skip` (already imported, same content), `changed` (imported before, content changed since), `drafts`: the facts it proposes, and `excerpt`: the document's own words on why (`why`), what it chose (`chosen`, `proposal`), the options it weighed (`options`) and what it replaces (`replaces`).
2. Find the project: `brain_context`, or the linked project the session start names. Then `brain_latest_state` for that project, so topics already in Arachnest are reused exactly as they are spelled there, and so you know each topic's current decision.
3. For every file that isn't skipped, turn its drafts and excerpt into the facts you would record. The excerpt usually carries what a fact needs; open the file itself only when it doesn't (the choice or its reason isn't there), and then once: the dry run and the recording both work from what was read.
   - a spec: one fact per decision it makes. A draft with `needsReading: true` came from a spec without a "Decisions" section: write its decisions yourself from the excerpt (the approach chosen, the constraints settled), each on the topic of the question it answers;
   - an ADR: its decision, on its topic; a proposed ADR is an open question, a rejected one records nothing;
   - a plan: one open work item for the whole plan (`kind: "task"`), never one per step, on the topic of the decision it carries out. A finished plan (every checkbox ticked) records no open item; if an earlier import recorded one, the draft closes it;
   - a draft's `supersedes` (`"<path>#<n>"`) points at an earlier draft on the same topic: the newer document replaces the older decision. A `changed` file lists `previousFacts`, the ids its earlier import recorded: a new decision on the same topic replaces the one among them.
   - When the topic's current decision in Arachnest is newer than the document, leave that decision out: Arachnest already has a later answer. Say so in the summary.
4. Show the dry run, and ask before writing anything:
   - files found, already imported (skipped), to import;
   - per file, the facts you'd record: topic, the decision or the open item, and which earlier decision it replaces or which item it closes;
   - the total number of facts;
   - that `.arachnest/imported-docs.json` will be written in the repository, so a later run skips these files (it can be committed, so teammates' runs skip them too).

If the user doesn't agree, stop: nothing was written.

## 2. Record, oldest first

In the scan's order. Facts on different topics can go out together, several `brain_remember` calls in one message; a fact that replaces another waits for the id of the one it replaces.

1. One `brain_remember` per fact, with `subjectName` the project, the topic (an existing one exactly when the question is the same), `predicate` (`decided` for a decision), `objectValue` the decision or the work item, `title` one readable sentence, and `confirmed: true` for a spec or an accepted ADR in the repository and for a plan's open item. `reasoning` names where it came from: `Imported from <path> (sha256 <the scan's 12 characters>)`, the commit that last changed it when you know it (`git log -1 --format=%h -- <path>`), and why it was decided, as the document says. No `cite`: the words are the document's, not this session's.
   - a decision that replaces an earlier one: `supersedes` with the id that earlier `brain_remember` returned (or one of `previousFacts`, or the topic's current fact from `brain_latest_state`);
   - an open item: `kind: "task"`, on the topic of its decision;
   - closing a finished plan's item: `factType: "event"`, `closes: [<id>]`, reasoning saying the plan was carried out.
2. When every fact of a file was recorded, mark the file, with the ids `brain_remember` returned and the plan's open item id (or `null` once closed). Several files go in one call:

   ```bash
   node "${CLAUDE_SKILL_DIR}/import-docs.mjs" mark '[{"path": "<path>", "sha256": "<the scan's sha256>", "facts": ["<id>", "..."], "open": "<id or null>"}, ...]'
   ```

   The helper hashes each file itself and refuses the whole call if a file changed since the scan. It runs as written, one plain `node` command with the JSON inline, without shell variables, functions, pipes or temporary files, so a permission rule for `node` covers it.

   A file whose plan has no new fact (open and recorded already) is still marked. A file with a failed call is not marked, so the next run tries it again.
3. A `topic_similar` or `needs_review` answer says what to do: follow it, or ask the user.

At the end, say what was recorded (decisions, replaced decisions, open items, closed items), what was skipped and why, and that `.arachnest/imported-docs.json` changed.

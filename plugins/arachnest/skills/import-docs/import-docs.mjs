#!/usr/bin/env node
// /arachnest:import-docs helper. Reads a repository's spec, plan and ADR
// files and drafts what Claude records with brain_remember. It only reads
// and writes local files (no network): the contents go to Arachnest only
// through the brain_remember calls Claude makes after the user agrees.
//
//   node import-docs.mjs scan [--root DIR] [PATH]
//       JSON on stdout: the files found, oldest first, each with its
//       sha256 (first 12), whether it was imported already (skip), draft
//       facts, and an excerpt (why, what was chosen, options weighed).
//   node import-docs.mjs mark [--root DIR] '[{"path", "sha256", "facts": [ids], "tasks": {"<task title>": id}}, ...]'
//       records imported files in DIR/.arachnest/imported-docs.json, after
//       their brain_remember calls succeeded (one entry also works, or stdin).
//       tasks: a plan's open work items, one per unticked task, by title.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const DIRS = ["docs/specs", "docs/plans", "docs/superpowers/specs", "docs/superpowers/plans", "docs/adr", "docs/decisions", "decisions"];
export const LEDGER = ".arachnest/imported-docs.json";
const RANK = { adr: 0, spec: 1, plan: 2 };

export function findRoot(from) {
  for (let d = resolve(from); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return resolve(from);
  }
}

export function readLedger(root) {
  const f = join(root, LEDGER);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf-8")) : { version: 1, files: {} };
}

const walk = (dir) =>
  existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).map((f) => join(dir, f)).filter((f) => f.endsWith(".md") && statSync(f).isFile()) : [];

const kindOf = (rel) => (/(^|\/)plans\//.test(rel) ? "plan" : /(^|\/)specs\//.test(rel) ? "spec" : "adr");
const words = (s) => s.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

// "2026-01-10-session-storage-design.md" -> "session storage"
const fileTopic = (rel) => words(rel.split("/").pop().replace(/\.md$/, "").replace(/^\d{4}-\d{2}-\d{2}-?/, "").replace(/-design$/, ""));

// The lines of the first "## <heading>" section whose heading matches re.
function section(text, re) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^##\s/.test(l) && re.test(l));
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && /^#{1,2}\s/.test(l));
  return lines.slice(at + 1, end < 0 ? undefined : end);
}
const firstPara = (lines) => (lines ?? []).join("\n").trim().split(/\n\s*\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

// Whether two decisions on a topic say the same thing: a later spec or ADR
// that restates a plan's decision doesn't replace the plan. Most content
// words shared (Jaccard 0.5 or more), or the whole of a longer decision
// (3 words or more) inside the other.
// ponytail: wording only; a restatement in other words counts as a different
// decision (the plan then shows as superseded in the dry run, with
// supersededBy naming the document, for the agent and the user to check).
const STOP = new Set("a an and are as be by for from in is it of on our the this that to we will with use uses used using".split(" "));
const norm = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const content = (s) => norm(s).split(" ").filter((w) => w && !STOP.has(w));
export function sameDecision(a, b) {
  const x = new Set(content(a)), y = new Set(content(b));
  if (!x.size || !y.size) return false;
  const shared = [...x].filter((w) => y.has(w)).length;
  if (shared / (x.size + y.size - shared) >= 0.5) return true;
  const [short, long] = norm(a).length <= norm(b).length ? [a, b] : [b, a];
  return content(short).length >= 3 && ` ${norm(long)} `.includes(` ${norm(short)} `);
}

// A plan's tasks: "### Task N: <title>" sections with their checkboxes, or,
// in a plan without such headings, each checkbox line is a task. A task is
// done when it has boxes and every one is ticked.
export function planTasks(text) {
  const lines = text.split("\n");
  const box = (l) => l.match(/^\s*[-*]\s\[([ xX])\]\s*(.*)$/);
  const heads = lines.map((l, i) => [i, l.match(/^#{2,4}\s+Task\s+\d+\s*[:.)-]\s*(.+?)\s*$/i)]).filter(([, m]) => m);
  if (!heads.length)
    return lines.map(box).filter(Boolean).map((m) => ({ title: m[2].replace(/\*\*/g, "").trim(), done: m[1] !== " " }));
  return heads.map(([at, m], k) => {
    const end = k + 1 < heads.length ? heads[k + 1][0] : lines.findIndex((l, i) => i > at && /^#{1,2}\s/.test(l));
    const boxes = lines.slice(at + 1, end < 0 ? undefined : end).map(box).filter(Boolean);
    return { title: m[1], done: boxes.length > 0 && boxes.every((b) => b[1] !== " ") };
  });
}
// "**Status:** Abandoned …", "Status: abandoned", or a "## Status" section saying so.
const abandonedPlan = (text) =>
  /^\s*\*{0,2}status:?\*{0,2}:?\s*(abandoned|dropped|cancell?ed|superseded)\b/im.test(text) ||
  /^(abandoned|dropped|cancell?ed|superseded)\b/i.test(firstPara(section(text, /^##\s+status/i)));

// What a fact needs from a document, so the whole file needn't be read: why
// (the context), what was chosen, and the options it weighed.
function excerpt(text, full) {
  const x = {};
  const why = firstPara(section(text, /^##\s+(context|background|problem|motivation)/i));
  if (why) x.why = clip(why, 400);
  if (!full) return x;
  const chosen = section(text, /^##\s+(approach|decisions?|solution|chosen|recommendation|proposal|proposed)/i);
  // No such section (an older free-form spec): its opening text.
  const body = (chosen ?? text.split("\n").filter((l) => !/^#/.test(l) && !/^\s*\*\*\w+:\*\*/.test(l))).join("\n").replace(/\s+/g, " ").trim();
  if (body) x.chosen = clip(body, 600);
  const options = (section(text, /^##\s+(options|alternatives|considered)/i) ?? []).filter((l) => /^###\s/.test(l)).map((l) => l.replace(/^###\s+(option\s*\d+[.:]?\s*)?/i, "").trim());
  if (options.length) x.options = options;
  const replaces = text.split("\n").find((l) => /\b(supersedes|replaces)\b/i.test(l));
  if (replaces) x.replaces = clip(replaces.replace(/\s+/g, " ").trim(), 300);
  return x;
}


// ---- FIX-3: decision records' own metadata -------------------------------
// A record's status and supersede links, from wherever it keeps them: YAML
// front matter, a PEP-style header block ("Status: Final", "Superseded-By:
// 566"), header lines or bullets before the first "## " ("- Status: …",
// "**Status:** …"), a metadata table ("| Status | Accepted |"), the
// "## Status" section, and supersede lines in a "## Changelog". Body text is
// never read for links: "X will be replaced by Y" in a design section is not
// one.
const META_KEYS = [
  ["status", /^status$/],
  ["supersededBy", /^(superseded|replaced)[\s_-]*by$/],
  ["supersedes", /^(supersedes|replaces)$/],
  ["title", /^title$/],
  ["number", /^(pep|tep|adr|rfc|kep)$/],
  ["date", /^(date|created|creation[\s_-]*date)$/],
];
const metaKey = (k) => META_KEYS.find(([, re]) => re.test(k.trim().toLowerCase().replace(/\*+/g, "")))?.[0];
const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
function isoDate(v) {
  const iso = v.match(/(\d{4}-\d{2}-\d{2})/)?.[1];
  if (iso) return iso;
  const m = v.match(/\b(\d{1,2})[-\s]([A-Za-z]{3})[a-z]*[-\s](\d{4})\b/); // PEP: "12-Mar-2001"
  const mo = m && MONTHS.indexOf(m[2].toLowerCase());
  return m && mo >= 0 ? `${m[3]}-${String(mo + 1).padStart(2, "0")}-${m[1].padStart(2, "0")}` : null;
}

export function recordMeta(text) {
  const found = []; // [key, value, where]
  let rest = text;
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (fm) {
    rest = text.slice(fm[0].length);
    let key = null;
    for (const line of fm[1].split(/\r?\n/)) {
      const kv = line.match(/^([A-Za-z][\w\s-]*?)\s*:\s*(.*)$/);
      if (kv) {
        key = metaKey(kv[1]);
        const v = kv[2].trim().replace(/^\[(.*)\]$/, "$1").replace(/^['"]|['"]$/g, "");
        if (key && v) found.push([key, v, "front matter"]);
      } else if (key && /^\s*-\s+/.test(line)) found.push([key, line.replace(/^\s*-\s+/, "").replace(/^['"]|['"]$/g, ""), "front matter"]);
      else if (!/^\s/.test(line)) key = null;
    }
  }
  // the head of the record: everything before its first "## " heading, an
  // .rst section underline (a PEP copied as .md has no "## ") or a code fence
  const head = rest.split(/\r?\n(?=##\s|[=~^-]{3,}\s*(?:\r?\n|$)|```)/)[0];
  for (const line of head.split(/\r?\n/)) {
    const row = line.match(/^\s*\|\s*\**([^|*]+?)\**\s*\|\s*(.+?)\s*\|\s*$/);
    const kv = row ?? line.match(/^\s*(?:[-*+]\s+)?\**([A-Za-z][A-Za-z -]*?)\**\s*:\s*\**\s*(.+?)\s*$/);
    const key = kv && metaKey(kv[1]);
    if (key && kv[2].replace(/[*\s]/g, "")) found.push([key, kv[2].replace(/\*+/g, "").trim(), row ? "table" : "header"]);
  }
  const statusHead = rest.match(/^##+\s*status\s*:\s*(.+)$/im)?.[1];
  const sec = section(rest, /^##+\s*status\b/i);
  const para = statusHead ?? (sec ?? []).join("\n").split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !/^(>|<!--)/.test(p));
  if (para) found.push(["status", para.replace(/\s+/g, " ").replace(/\*+/g, "").trim(), "## Status"]);
  for (const line of section(rest, /^##+\s*change\s*log\b/i) ?? [])
    if (LINK_RE.test(line)) found.push(["changelog", line.replace(/^\s*[-*+]\s*/, "").trim(), "## Changelog"]);
  const get = (k) => found.filter(([key]) => key === k);
  const status = get("status").map(([, value, where]) => ({ value, where }));
  // links: the dedicated keys (a bare number there is a record of this repository), then the status and changelog wording
  const links = { supersededBy: [], supersedes: [], inFavourOf: [] };
  for (const [k, v] of found) {
    if (k === "supersededBy" || k === "supersedes") links[k].push(...refs(v, true));
    if (k === "status" || k === "changelog") for (const [kind, r] of phraseLinks(v)) links[kind].push(r);
  }
  for (const k of Object.keys(links)) links[k] = [...new Map(links[k].map((r) => [JSON.stringify(r), r])).values()];
  const number = get("number")[0]?.[1];
  const title = get("title")[0]?.[1];
  const dateLine = get("date").map(([, v]) => isoDate(v)).find(Boolean);
  return {
    status,
    links,
    // PEP-style: "PEP: 345" + "Title: …" -> "PEP 345: …"; a "# " heading wins over a front-matter title
    title: /^#\s+/m.test(rest) ? null : title ? (number ? `PEP ${number.trim()}: ${title}` : title) : null,
    date: dateLine ?? null,
  };
}

const LINK_RE = /\b(superseded|replaced)[\s-]*by\b|\bsupersedes\b|\breplaces\b|\bin\s+favou?r\s+of\b/i;
// "superseded by ADR-045", "Rejected in favour of ADR 111", "Supersedes [ADR 3](0003-x.md)"
function phraseLinks(text) {
  const out = [];
  const re = /\b((?:superseded|replaced)[\s-]*by|supersedes|replaces|in\s+favou?r\s+of)\b([^.;]*)/gi;
  for (const m of text.matchAll(re)) {
    const kind = /by$/i.test(m[1].replace(/\s+/g, "")) ? "supersededBy" : /favou?r/i.test(m[1]) ? "inFavourOf" : "supersedes";
    for (const r of refs(m[2], false)) out.push([kind, r]);
  }
  return out;
}
// Record references in a value: a markdown link's file, "ADR-0012", "TEP 0138", "PEP 566", and,
// where the key itself names a link ("Superseded-By: 566, 723"), a bare number.
function refs(v, bare) {
  const out = [];
  for (const m of v.matchAll(/\]\(([^)\s]+\.md)\)/g)) out.push({ file: m[1].split("/").pop() });
  const plain = v.replace(/\[[^\]]*\]\([^)]*\)/g, " ");
  for (const m of plain.matchAll(/(?<![\w.-])(adr|tep|pep|rfc|kep)[\s#_-]*0*(\d+)\b/gi)) out.push({ prefix: m[1].toLowerCase(), n: Number(m[2]) });
  if (bare && !out.length) for (const m of plain.matchAll(/(?<![\w.#-])0*(\d+)\b/g)) out.push({ n: Number(m[1]) });
  return out;
}

// A status line's meaning. The first word decides; a second decision word
// ("proposed … accepted", "PROPOSED Implemented") or a template placeholder
// makes it contradictory, and no status line at all is missing: both are
// said in the dry run (issues) and the record's drafts are marked unsure.
const STATUS_WORDS = [
  ["superseded", /^(superseded|replaced|obsolete)$/],
  ["withdrawn", /^withdrawn$/],
  ["rejected", /^(rejected|declined)$/],
  ["deprecated", /^(deprecated|abandoned|archived|retired|reverted)$/],
  ["deferred", /^(deferred|postponed)$/],
  ["proposed", /^(proposed|draft|pending|review|wip|rfc)$/],
  ["accepted", /^(accepted|approved|final|active|implemented|implementable|implementing|adopted|agreed|decided|done|provisional)$/],
];
const IMPLEMENTATION = /^(implemented|implementable|implementing|implementation)$/;
const wordStatus = (w) => STATUS_WORDS.find(([, re]) => re.test(w))?.[0];
function statusOf(lines) {
  if (!lines.length) return { status: "unknown", issues: ["no status line: recorded as tentative unless you confirm it"] };
  const read = (value) => {
    const t = value.toLowerCase().replace(/[`_]/g, "");
    if (/[{[|]/.test(t) && (t.match(/\b(proposed|accepted|rejected|deprecated|superseded)\b/g) ?? []).length > 1) return { status: "unknown", issue: `status is a template placeholder ("${clip(value, 80)}")` };
    // "in review", "under discussion"
    const w = t.replace(/^\W+/, "").replace(/^(in|under)\s+(review|discussion)\b/, "review").match(/[a-z]+/g) ?? [];
    const first = wordStatus(w[0] ?? "");
    if (!first) return { status: "unknown", issue: `status "${clip(value, 80)}" is not one I know` };
    // the words of its first sentence, before a link names another record
    const lead = t.split(/[.;(]|\b(?:by|of|in favou?r)\b/)[0].match(/[a-z]+/g) ?? [];
    const others = new Set(lead.slice(1).filter((x) => !IMPLEMENTATION.test(x) && wordStatus(x) && wordStatus(x) !== first).map(wordStatus));
    if ((first === "proposed" || first === "deferred") && lead.slice(1).some((x) => /^implemented$/.test(x)) && !lead.includes("not")) others.add("accepted");
    return others.size ? { status: first, others: [...others], issue: `status "${clip(value, 80)}" says both ${first} and ${[...others].join(", ")}` } : { status: first };
  };
  const all = lines.map((l) => ({ ...l, ...read(l.value) }));
  const issues = all.filter((x) => x.issue).map((x) => x.issue);
  const known = all.filter((x) => x.status !== "unknown");
  if (new Set(known.map((x) => x.status)).size > 1) issues.push(`status lines disagree: ${known.map((x) => `${x.status} (${x.where})`).join(" vs ")}`);
  // Where the record says two things, the one that is not in force wins: a
  // record that says rejected, withdrawn, deprecated or superseded anywhere
  // is never drafted as current ("accepted … superseded", front matter vs
  // "## Status"). Proposed against accepted stays proposed: pending.
  const said = known.flatMap((x) => [x.status, ...(x.others ?? [])]);
  const notInForce = said.find((x) => ["superseded", "withdrawn", "rejected", "deprecated"].includes(x));
  const status = (known[0] ?? all[0]).status;
  return { status: notInForce && (status === "accepted" || status === "proposed" || status === "deferred") ? notInForce : status, issues };
}

function describe(root, abs, ledger) {
  const rel = relative(root, abs).split(sep).join("/");
  const buf = readFileSync(abs);
  const text = buf.toString("utf-8");
  const sha256 = sha(buf);
  const kind = kindOf(rel);
  const title = (text.match(/^#\s+(.+)$/m)?.[1] ?? rel).trim();
  const date = rel.split("/").pop().match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? text.match(/^\s*\*{0,2}date:?\*{0,2}:?\s*(\d{4}-\d{2}-\d{2})/im)?.[1] ?? statSync(abs).mtime.toISOString().slice(0, 10);
  const seen = ledger.files[rel];
  // sha256: the first 12 characters, as the reasoning cites it; mark hashes the file itself.
  const out = { path: rel, kind, date, title, sha256: sha256.slice(0, 12), topic: fileTopic(rel), drafts: [] };
  // Unchanged files are skipped, except a plan an earlier version imported as
  // one item for the whole plan: it moves to one item per open task.
  const skip = seen?.sha256 === sha256 && !(kind === "plan" && typeof seen.open === "string" && !seen.tasks);
  if (seen) out.changed = true;
  // Changed since its import: its new decisions replace these on the same topic.
  if (out.changed && seen.facts?.length) out.previousFacts = seen.facts;

  if (kind === "spec") {
    // A "Decisions" section: one draft per top-level bullet, "**Topic:** text".
    const bullets = (section(text, /decision|decided/i) ?? []).filter((l) => /^[-*]\s/.test(l));
    for (const b of bullets) {
      const m = b.match(/^[-*]\s+\*\*(.+?):?\*\*:?\s*(.+)$/);
      out.drafts.push(m ? { topic: words(m[1]), value: m[2].trim() } : { topic: out.topic, value: b.replace(/^[-*]\s+/, "").trim() });
    }
    // No such section: Claude writes the decisions itself, from the excerpt (or the file).
    if (!out.drafts.length) out.drafts.push({ topic: out.topic, value: title, needsReading: true });
    out.excerpt = excerpt(text, !bullets.length);
  } else if (kind === "adr") {
    // FIX-3: status and links come from the record's own metadata, in any of
    // the common forms; scan() drafts the facts, once it knows the other
    // records (a supersede link names one of them).
    const meta = recordMeta(text);
    if (meta.title) out.title = meta.title;
    out.topic = words(out.title.replace(/^((adr|tep|pep|rfc|kep|madr)[\s#_-]*)?\d+[.:]?\s*/i, ""));
    const st = statusOf(meta.status);
    out.status = st.status;
    if (meta.status.length) out.statusText = clip(meta.status[0].value, 200);
    out.issues = st.issues;
    out.links = meta.links;
    out.value = firstPara(section(text, /^##\s+decision/i)) || out.title;
    out.excerpt = excerpt(text, false);
    if (out.status === "proposed" || out.status === "deferred") out.excerpt.proposal = clip(out.value, 600);
    if (meta.date && !rel.split("/").pop().match(/^\d{4}-\d{2}-\d{2}/)) out.date = meta.date;
    // provisional, for a skipped file's "decides"; scan() drafts every ADR again
    if (out.status === "accepted") out.drafts.push({ topic: out.topic, value: out.value });
  } else {
    const spec = text.match(/^\s*\*\*Spec:\*\*\s*`?([^`\s]+\.md)`?/m)?.[1];
    if (spec) (out.topic = fileTopic(spec)), (out.spec = spec);
    const tasks = planTasks(text);
    const open = (text.match(/^\s*[-*]\s\[ \]/gm) ?? []).length;
    const done = (text.match(/^\s*[-*]\s\[[xX]\]/gm) ?? []).length;
    out.progress = `${done}/${open + done}`;
    out.tasks = { open: tasks.filter((t) => !t.done).length, done: tasks.filter((t) => t.done).length };
    out.status = abandonedPlan(text) ? "abandoned" : open + done > 0 && open === 0 ? "finished" : "open";
    out.excerpt = { title };
    // Drafts are completed in scan(), which knows whether a later decision
    // replaced this plan's (then its unticked tasks aren't open work either).
    out.planTasks = tasks;
    out.recorded = seen?.tasks ?? {};
    if (typeof seen?.open === "string") out.legacyOpen = seen.open; // 0.1.5: one item for the whole plan
  }
  // A skipped file shows only that; scan() still needs the topics a skipped
  // spec or ADR decides, to tell a plan it replaced.
  if (skip) return { path: rel, kind, date: out.date, skip: true, decides: decisions(out), ...(kind === "adr" ? { status: out.status, links: out.links, title: out.title } : {}) };
  return out;
}

// The decisions a spec or ADR records, as [{topic, value}].
const decisions = (f) => f.decides ?? (f.drafts ?? []).filter((d) => !d.kind && !d.factType && !d.drop && !d.needsReading).map(({ topic, value }) => ({ topic, value }));

// A plan's drafts: one open item per unticked task (title as written); a task
// recorded open before and ticked now is closed, with the file and its hash
// as the evidence; a recorded task no longer in the plan, or in a plan now
// abandoned or superseded, is dropped. Nothing is closed without a draft the
// dry run shows.
function planDrafts(f) {
  const live = f.status === "open";
  const evidence = `${f.path} (sha256 ${f.sha256})`;
  for (const t of f.planTasks) {
    const id = f.recorded[t.title];
    if (!id && live && !t.done) f.drafts.push({ kind: "task", topic: f.topic, value: t.title, task: t.title });
    if (id && t.done) f.drafts.push({ factType: "event", topic: f.topic, value: `Task "${t.title}" ticked in ${evidence}`, closes: [id], task: t.title });
    if (id && !t.done && !live) f.drafts.push({ drop: id, topic: f.topic, reason: `The plan is ${f.status}${f.supersededBy ? ` by ${f.supersededBy}` : ""}: ${evidence}`, task: t.title });
  }
  const titles = new Set(f.planTasks.map((t) => t.title));
  for (const [title, id] of Object.entries(f.recorded))
    if (!titles.has(title)) f.drafts.push({ drop: id, topic: f.topic, reason: `Task "${title}" is no longer in ${evidence}`, task: title });
  // 0.1.5's item for the whole plan: done when the plan is, else replaced.
  if (f.legacyOpen && f.status === "finished") f.drafts.push({ factType: "event", topic: f.topic, value: `Plan "${f.excerpt.title}" carried out: every task ticked in ${evidence}`, closes: [f.legacyOpen] });
  else if (f.legacyOpen) f.drafts.push({ drop: f.legacyOpen, topic: f.topic, reason: `Replaced by one open item per unticked task of ${evidence}` });
  delete f.planTasks;
  // what mark's tasks starts from: minus the closed and dropped, plus the new
  if (Object.keys(f.recorded).length) f.recordedTasks = f.recorded;
  delete f.recorded;
  delete f.legacyOpen;
}


// ---- FIX-3: decision records, drafted together -----------------------------
// Supersede links are resolved to the records in this scan. A chain of
// records each replaced by the next (PEP 241 -> 314 -> 345 -> 566) is drafted
// on ONE topic, the record in force's, oldest first, so recording it as the
// skill says leaves the newest current and each older one replaced (Arachnest
// replaces facts within a topic). A record off that line (a second record
// replaced by the same one), a rejected, withdrawn or deprecated one, and one
// replaced by a record that was itself dropped become events: history, never
// current. Proposed and deferred records are open questions. Whatever is
// missing or contradictory is listed in the record's issues, never guessed.
const IN_FORCE = new Set(["accepted", "superseded"]); // was decided and in force at some point
const EVENT_LABEL = {
  superseded: "Superseded, no longer in force",
  rejected: "Rejected, not in force",
  withdrawn: "Withdrawn, never in force",
  deprecated: "Deprecated, no longer in force",
  proposed: "Proposed, then superseded",
  deferred: "Deferred, then superseded",
  accepted: "Superseded, no longer in force",
  unknown: "Superseded, no longer in force",
};
const STATUS_ISSUE = /^(no status line|status )/;
function draftRecords(sorted) {
  const adrs = sorted.filter((f) => f.kind === "adr");
  const idOf = (p) => {
    const m = p.split("/").pop().match(/^(?:([a-z]+)[-_]?)?0*(\d+)/i);
    return m ? { prefix: (m[1] ?? "").toLowerCase(), n: Number(m[2]) } : null;
  };
  const named = (r) => r.file ?? `${r.prefix ? `${r.prefix.toUpperCase()} ` : ""}${r.n}`;
  const resolve = (r, from) => {
    const hit = r.file
      ? adrs.filter((g) => g.path.split("/").pop() === r.file)
      : (() => {
          const withN = adrs.filter((g) => g !== from && idOf(g.path)?.n === r.n);
          const pre = r.prefix ?? idOf(from.path)?.prefix ?? "";
          const exact = withN.filter((g) => idOf(g.path).prefix === pre);
          return exact.length ? exact : withN.filter((g) => !idOf(g.path).prefix || !r.prefix);
        })();
    return hit.length === 1 ? hit[0] : hit.length ? "several" : null;
  };
  const note = (f, msg) => f.skip || f.issues.push(msg);
  for (const f of adrs) {
    f.issues ??= [];
    f._own = [];
    for (const r of f.links?.supersededBy ?? []) {
      const g = resolve(r, f);
      if (g && g !== "several") f._own.includes(g) || f._own.push(g);
      else note(f, `superseded by ${named(r)}, which ${g ? "matches more than one record" : "is not in this import"}`);
    }
  }
  for (const g of adrs)
    for (const r of g.links?.supersedes ?? []) {
      const f = resolve(r, g);
      if (!f || f === "several") note(g, `replaces ${named(r)}, which ${f ? "matches more than one record" : "is not in this import"}`);
      else if (f._own.length && !f._own.includes(g)) note(g, `replaces ${f.path}, but that record names ${f._own.map((x) => x.path).join(", ")} as its successor: its own word is followed`);
      else if (!f._own.includes(g)) (f._claimed ??= []).push(g);
    }
  for (const f of adrs) {
    const all = [...new Set([...f._own, ...(f._claimed ?? [])])];
    if (all.length > 1) note(f, `superseded by several records (${all.map((x) => x.path).join(", ")}): recorded as history, no chain`);
    f._succ = all.length === 1 ? all[0] : null;
    f._several = all.length > 1;
  }
  // the record in force at the top of f's line, following links into records that were in force
  const top = (f) => {
    const seen = new Set([f]);
    let x = f;
    while (x._succ && IN_FORCE.has(x._succ.status) && !seen.has(x._succ)) seen.add((x = x._succ));
    return x;
  };
  const replaced = (f) => f._succ && IN_FORCE.has(f._succ.status) && (IN_FORCE.has(f.status) || f.status === "unknown");
  // lines of records with an accepted record on top: the primary line runs back
  // through the predecessor each record names itself, else its latest one
  const order = new Map(adrs.map((f, i) => [f, i]));
  const line = new Map(); // record -> [topic, index on the line]
  for (const head of adrs.filter((h) => h.status === "accepted" && !h._succ && !h._several)) {
    const chain = [head];
    for (let x = head; ; ) {
      const preds = adrs.filter((p) => p._succ === x && replaced(p) && !chain.includes(p));
      if (!preds.length) break;
      const own = (x.links?.supersedes ?? []).map((r) => resolve(r, x));
      x = preds.find((p) => own.includes(p)) ?? preds.sort((a, b) => order.get(b) - order.get(a))[0];
      chain.unshift(x);
    }
    if (chain.length > 1) chain.forEach((f, i) => line.set(f, [head.topic, i, head]));
    if (chain.length > 1 && chain.some((f) => f.skip) && chain.some((f) => !f.skip))
      chain.filter((f) => !f.skip).forEach((f) => note(f, `on one line with ${chain.filter((g) => g.skip).map((g) => g.path).join(", ")}, imported before: check that its fact is the one replaced`));
  }
  for (const f of adrs) {
    if (f.skip) continue;
    const unsure = f.issues.filter((i) => STATUS_ISSUE.test(i));
    const s = f._succ;
    const succText = s ? `; replaced by ${s.title} (${s.path})` : "";
    const event = (label, extra = "", topic = f.topic) => ({ factType: "event", topic, value: `${label}: ${clip(f.value, 300)}${extra} (${f.path})`, ...(s ? { replacedBy: s.path } : {}) });
    let d;
    if (line.has(f)) {
      d = { topic: line.get(f)[0], value: f.value };
      if (s) f.supersededBy = s.path;
      if (s && f.status === "accepted") note(f, `its status line says ${f.statusText ? `"${clip(f.statusText, 60)}"` : "accepted"}, but ${s.path} supersedes it: recorded as replaced`);
    } else if (replaced(f)) {
      // replaced, but off the line of the record now in force (or that line has no accepted record on top)
      f.supersededBy = s.path;
      const t = top(f);
      d = event(EVENT_LABEL.superseded, succText, line.get(t)?.[0] ?? t.topic);
    } else if (s && (f.status === "proposed" || f.status === "deferred")) {
      d = IN_FORCE.has(s.status) ? event(EVENT_LABEL[f.status], succText) : null;
    } else if (s && !IN_FORCE.has(s.status) && f.status !== "rejected" && f.status !== "withdrawn") {
      // replaced by a record that was itself dropped (ADR-10 -> ADR-45, abandoned): nothing of it is in force
      f.supersededBy = s.path;
      d = event(EVENT_LABEL.superseded, `${succText}, itself ${(s.statusText?.match(/[A-Za-z]+/)?.[0] ?? s.status).toLowerCase()}`);
    } else if (f.status === "proposed" || f.status === "deferred") {
      // A proposed ADR's open question names what it proposes, in the ADR's own
      // words: "Decide: Billing read cache" alone loses the option (BENCH-2).
      d = { kind: "open_question", topic: f.topic, value: `${f.status === "deferred" ? "Deferred" : "Proposed"}, not decided: ${clip(f.value, 300)} (${f.path})` };
    } else if (f.status === "accepted" && !f._several && !f.links?.supersededBy?.length) {
      // (a superseded-by naming a record not in this import still means not current)
      d = { topic: f.topic, value: f.value };
    } else if (f.status === "unknown") {
      d = { topic: f.topic, value: f.value };
    } else {
      const fav = (f.links?.inFavourOf ?? []).map((r) => resolve(r, f)).filter((g) => g && g !== "several");
      const favText = !s && fav.length === 1 ? `; in favour of ${fav[0].title} (${fav[0].path})` : "";
      if (f._several || f.status === "superseded" || f.status === "accepted") {
        if (f.status === "superseded" && !s && !f._several) note(f, "superseded, but its successor isn't named or isn't in this import: recorded as history");
        d = event(EVENT_LABEL.superseded, f._several ? `; replaced by ${[...new Set([...f._own, ...(f._claimed ?? [])])].map((x) => x.path).join(", ")}` : "");
      } else d = event(EVENT_LABEL[f.status], succText || favText);
    }
    f.drafts = d ? [unsure.length ? { ...d, unsure: unsure.join("; ") } : d] : [];
  }
  // a line's records next to each other, oldest first, where its first record stands
  const out = [];
  const placed = new Set();
  for (const f of sorted) {
    if (placed.has(f)) continue;
    const l = line.get(f);
    const group = l ? adrs.filter((g) => line.get(g)?.[2] === l[2]).sort((a, b) => line.get(a)[1] - line.get(b)[1]) : [f];
    for (const g of group) placed.has(g) || (placed.add(g), out.push(g));
  }
  for (const f of adrs) {
    for (const k of ["_own", "_claimed", "_succ", "_several", "links", "value", ...(f.skip ? ["status", "title"] : [])]) delete f[k];
    if (!f.issues?.length) delete f.issues;
  }
  return out;
}

export function scan(root, only) {
  const ledger = readLedger(root);
  const target = only ? resolve(root, only) : null;
  const paths = [...new Set(DIRS.flatMap((d) => walk(join(root, d))))].filter((f) => !target || f === target || f.startsWith(target + sep));
  if (target && existsSync(target) && statSync(target).isFile() && !paths.includes(target)) paths.push(target);
  const num = (p) => Number(p.split("/").pop().match(/^(?:[a-z]+[-_]?)?(\d+)/i)?.[1] ?? 0);
  const sorted = paths.map((f) => describe(root, f, ledger)).sort((a, b) => a.date.localeCompare(b.date) || RANK[a.kind] - RANK[b.kind] || num(a.path) - num(b.path) || a.path.localeCompare(b.path));
  const files = draftRecords(sorted);
  // A plan is superseded when a later spec or ADR (in this scan) records a
  // different decision on its topic: its unticked tasks are not open work.
  // The plan's own decision is its spec's (the plan's **Spec:** line), or
  // else the latest one on its topic before it. A later document restating
  // it replaces nothing; with no decision of its own known, the plan stays
  // open (the skill has the agent check brain_latest_state).
  files.forEach((f, i) => {
    if (f.kind !== "plan" || f.skip) return;
    const onTopic = (g) => (g.kind === "plan" ? [] : decisions(g).filter((d) => d.topic === f.topic));
    const fromSpec = f.spec ? onTopic(files.find((g) => g.path === f.spec) ?? {}).at(-1) : undefined;
    const own = fromSpec ?? files.slice(0, i).filter((g) => g.date <= f.date).flatMap(onTopic).at(-1);
    const later = own && files.slice(i + 1).find((g) => g.date > f.date && onTopic(g).some((d) => !sameDecision(d.value, own.value)));
    if (later && f.status === "open") (f.status = "superseded"), (f.supersededBy = later.path);
    planDrafts(f);
  });
  for (const f of files) delete f.decides, delete f.spec;
  // Within this run, a later decision on a topic replaces the earlier one.
  const last = new Map();
  for (const f of files) {
    if (f.skip) continue;
    f.drafts.forEach((d, i) => {
      if (d.kind || d.factType || d.drop) return;
      const prev = last.get(d.topic);
      if (prev) d.supersedes = prev;
      last.set(d.topic, `${f.path}#${i}`);
    });
  }
  const todo = files.filter((f) => !f.skip);
  return {
    root,
    ledger: LEDGER,
    summary: { found: files.length, skipped: files.length - todo.length, toImport: todo.length, estimatedFacts: todo.reduce((n, f) => n + f.drafts.length, 0) },
    files,
  };
}

// One entry or a list. The helper hashes each file itself; the entry's sha256
// (the scan's 12 characters, or the full hash) must still match, so a file
// edited since the scan isn't marked as imported. All or nothing.
export function mark(root, entries) {
  const ledger = readLedger(root);
  const list = Array.isArray(entries) ? entries : [entries];
  const rows = list.map((e) => {
    const abs = resolve(root, e?.path ?? "");
    if (!e?.path || !abs.startsWith(root + sep) || !existsSync(abs)) throw new Error(`mark: no file ${JSON.stringify(e?.path)} in ${root}`);
    if (!/^[0-9a-f]{12,64}$/.test(e.sha256 ?? "")) throw new Error(`mark: ${e.path} needs the scan's sha256`);
    const sha256 = sha(readFileSync(abs));
    if (!sha256.startsWith(e.sha256)) throw new Error(`mark: ${e.path} changed since the scan; scan again`);
    return [e.path, sha256, e];
  });
  for (const [path, sha256, e] of rows)
    ledger.files[path] = {
      sha256,
      facts: e.facts ?? [],
      ...(e.tasks !== undefined || ledger.files[path]?.tasks ? { tasks: e.tasks ?? ledger.files[path].tasks } : { open: e.open === undefined ? ledger.files[path]?.open ?? null : e.open }),
      importedAt: new Date().toISOString(),
    };
  mkdirSync(join(root, ".arachnest"), { recursive: true });
  writeFileSync(join(root, LEDGER), JSON.stringify(ledger, null, 2) + "\n");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const cmd = args.shift();
  const r = args.indexOf("--root");
  const root = r >= 0 ? resolve(args.splice(r, 2)[1]) : findRoot(process.cwd());
  try {
    // Compact: the scan's output goes into the agent's context, whitespace included.
    if (cmd === "scan") console.log(JSON.stringify(scan(root, args[0])));
    else if (cmd === "mark") mark(root, JSON.parse(args[0] ?? readFileSync(0, "utf-8")));
    else throw new Error("usage: import-docs.mjs scan [--root DIR] [PATH] | mark [--root DIR] '<entry or [entries]>'");
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

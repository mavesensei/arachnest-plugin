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
    const name = title.replace(/^(adr[\s-]*)?\d+[.:]?\s*/i, "");
    out.topic = words(name);
    out.status = words(firstPara(section(text, /^##\s+status/i)) || text.match(/^\s*\*{0,2}status:?\*{0,2}:?\s*(.+)$/im)?.[1] || "accepted").split(" ")[0];
    const value = firstPara(section(text, /^##\s+decision/i)) || title;
    out.excerpt = excerpt(text, false);
    if (out.status === "proposed") out.excerpt.proposal = clip(value, 600);
    // A proposed ADR's open question names what it proposes, in the ADR's own
    // words: "Decide: Billing read cache" alone loses the option (BENCH-2).
    if (out.status === "proposed") out.drafts.push({ kind: "open_question", topic: out.topic, value: `Proposed, not decided: ${clip(value, 300)} (${rel})` });
    else if (out.status !== "rejected") out.drafts.push({ topic: out.topic, value });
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
  if (skip) return { path: rel, kind, date, skip: true, decides: decisions(out) };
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

export function scan(root, only) {
  const ledger = readLedger(root);
  const target = only ? resolve(root, only) : null;
  const paths = [...new Set(DIRS.flatMap((d) => walk(join(root, d))))].filter((f) => !target || f === target || f.startsWith(target + sep));
  if (target && existsSync(target) && statSync(target).isFile() && !paths.includes(target)) paths.push(target);
  const num = (p) => Number(p.split("/").pop().match(/^(?:adr[-_]?)?(\d+)/i)?.[1] ?? 0);
  const files = paths.map((f) => describe(root, f, ledger)).sort((a, b) => a.date.localeCompare(b.date) || RANK[a.kind] - RANK[b.kind] || num(a.path) - num(b.path) || a.path.localeCompare(b.path));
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

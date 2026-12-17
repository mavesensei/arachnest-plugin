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
//   node import-docs.mjs mark [--root DIR] '[{"path", "sha256", "facts": [ids], "open": id|null}, ...]'
//       records imported files in DIR/.arachnest/imported-docs.json, after
//       their brain_remember calls succeeded (one entry also works, or stdin).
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
  if (seen?.sha256 === sha256) return { path: rel, kind, date, skip: true };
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
    if (out.status === "proposed") out.drafts.push({ kind: "open_question", topic: out.topic, value: `Decide: ${name} (${rel})` });
    else if (out.status !== "rejected") out.drafts.push({ topic: out.topic, value });
  } else {
    const spec = text.match(/^\s*\*\*Spec:\*\*\s*`?([^`\s]+\.md)`?/m)?.[1];
    if (spec) out.topic = fileTopic(spec);
    const open = (text.match(/^\s*[-*]\s\[ \]/gm) ?? []).length;
    const done = (text.match(/^\s*[-*]\s\[[xX]\]/gm) ?? []).length;
    out.progress = `${done}/${open + done}`;
    out.status = open + done > 0 && open === 0 ? "finished" : "open";
    // One open item per plan. Finished: close the one an earlier import recorded.
    if (out.status === "open" && !seen?.open) out.drafts.push({ kind: "task", topic: out.topic, value: `Carry out the plan "${title}" (${rel})` });
    if (out.status === "finished" && seen?.open) out.drafts.push({ factType: "event", topic: out.topic, value: `Plan "${title}" carried out`, closes: [seen.open] });
  }
  return out;
}

export function scan(root, only) {
  const ledger = readLedger(root);
  const target = only ? resolve(root, only) : null;
  const paths = [...new Set(DIRS.flatMap((d) => walk(join(root, d))))].filter((f) => !target || f === target || f.startsWith(target + sep));
  if (target && existsSync(target) && statSync(target).isFile() && !paths.includes(target)) paths.push(target);
  const num = (p) => Number(p.split("/").pop().match(/^(?:adr[-_]?)?(\d+)/i)?.[1] ?? 0);
  const files = paths.map((f) => describe(root, f, ledger)).sort((a, b) => a.date.localeCompare(b.date) || RANK[a.kind] - RANK[b.kind] || num(a.path) - num(b.path) || a.path.localeCompare(b.path));
  // Within this run, a later decision on a topic replaces the earlier one.
  const last = new Map();
  for (const f of files) {
    if (f.skip) continue;
    f.drafts.forEach((d, i) => {
      if (d.kind || d.factType) return;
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
    ledger.files[path] = { sha256, facts: e.facts ?? [], open: e.open === undefined ? ledger.files[path]?.open ?? null : e.open, importedAt: new Date().toISOString() };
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

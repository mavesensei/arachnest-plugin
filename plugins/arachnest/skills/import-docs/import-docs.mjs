#!/usr/bin/env node
// /arachnest:import-docs helper. Reads a repository's spec, plan and ADR
// files and drafts what Claude records with brain_remember. It only reads
// and writes local files (no network): the contents go to Arachnest only
// through the brain_remember calls Claude makes after the user agrees.
//
//   node import-docs.mjs scan [--root DIR] [PATH]
//       JSON on stdout: the files found, oldest first, each with its
//       sha256, whether it was imported already (skip), and draft facts.
//   node import-docs.mjs mark [--root DIR] < {"path", "sha256", "facts": [ids], "open": id|null}
//       records one imported file in DIR/.arachnest/imported-docs.json,
//       after its brain_remember calls succeeded.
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

function describe(root, abs, ledger) {
  const rel = relative(root, abs).split(sep).join("/");
  const buf = readFileSync(abs);
  const text = buf.toString("utf-8");
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const kind = kindOf(rel);
  const title = (text.match(/^#\s+(.+)$/m)?.[1] ?? rel).trim();
  const date = rel.split("/").pop().match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? text.match(/^\s*\*{0,2}date:?\*{0,2}:?\s*(\d{4}-\d{2}-\d{2})/im)?.[1] ?? statSync(abs).mtime.toISOString().slice(0, 10);
  const seen = ledger.files[rel];
  const out = { path: rel, kind, date, title, sha256, skip: seen?.sha256 === sha256, changed: !!seen && seen.sha256 !== sha256, topic: fileTopic(rel), drafts: [] };
  // Changed since its import: its new decisions replace these on the same topic.
  if (out.changed && seen.facts?.length) out.previousFacts = seen.facts;

  if (kind === "spec") {
    // A "Decisions" section: one draft per top-level bullet, "**Topic:** text".
    const bullets = (section(text, /decision|decided/i) ?? []).filter((l) => /^[-*]\s/.test(l));
    for (const b of bullets) {
      const m = b.match(/^[-*]\s+\*\*(.+?):?\*\*:?\s*(.+)$/);
      out.drafts.push(m ? { topic: words(m[1]), value: m[2].trim() } : { topic: out.topic, value: b.replace(/^[-*]\s+/, "").trim() });
    }
    // No such section: Claude reads the spec and writes the decisions itself.
    if (!out.drafts.length) out.drafts.push({ topic: out.topic, value: title, needsReading: true });
  } else if (kind === "adr") {
    const name = title.replace(/^(adr[\s-]*)?\d+[.:]?\s*/i, "");
    out.topic = words(name);
    out.status = words(firstPara(section(text, /^##\s+status/i)) || text.match(/^\s*\*{0,2}status:?\*{0,2}:?\s*(.+)$/im)?.[1] || "accepted").split(" ")[0];
    const value = firstPara(section(text, /^##\s+decision/i)) || title;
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

export function mark(root, entry) {
  if (!entry?.path || !/^[0-9a-f]{64}$/.test(entry.sha256 ?? "")) throw new Error('mark needs {"path", "sha256", "facts", "open"}');
  const ledger = readLedger(root);
  const prev = ledger.files[entry.path];
  ledger.files[entry.path] = { sha256: entry.sha256, facts: entry.facts ?? [], open: entry.open === undefined ? prev?.open ?? null : entry.open, importedAt: new Date().toISOString() };
  mkdirSync(join(root, ".arachnest"), { recursive: true });
  writeFileSync(join(root, LEDGER), JSON.stringify(ledger, null, 2) + "\n");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const cmd = args.shift();
  const r = args.indexOf("--root");
  const root = r >= 0 ? resolve(args.splice(r, 2)[1]) : findRoot(process.cwd());
  try {
    if (cmd === "scan") console.log(JSON.stringify(scan(root, args[0]), null, 2));
    else if (cmd === "mark") mark(root, JSON.parse(readFileSync(0, "utf-8")));
    else throw new Error("usage: import-docs.mjs scan [--root DIR] [PATH] | mark [--root DIR] < entry.json");
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}

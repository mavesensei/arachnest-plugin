#!/usr/bin/env node
// Arachnest — Claude Code capture hook, Phase 1. Installed once per user
// (`arachnest install`: ~/.arachnest/hook.mjs, as both the `Stop`
// and the `SessionStart` hook in the user-level Claude Code settings), so
// it runs in every project and depends on no repository checkout.
//
// Per project (by repository root; a worktree counts as its main repo):
// enabled projects upload; unknown ones keep their sessions as pending
// pointers and say so once per session until `arachnest enable` (which
// uploads them) or `arachnest disable` (which deletes them and silences
// it); disabled ones are left alone entirely. SessionStart tells the
// agent its session id and how to write (topic, reasoning, cite, kind,
// closes), and in an enabled project (0.3.0) which Arachnest project the
// folder is and that project's summary, from a local cache (see "the
// session summary" below). UserPromptSubmit may add one line asking the
// agent to consider writing, at most every NUDGE_EVERY user turns without
// a write. A Stop may ask once per session for unfinished steps (0.3.0).
//
// Every Stop run in an enabled project (after each assistant turn):
//   1. records a pointer for this session (session id, transcript path,
//      bytes read, turns sent) in the outbox, ~/.arachnest/cursors/. No
//      transcript text is ever copied: Claude Code's own transcript is the
//      payload, re-read from the pointer;
//   2. hands the upload to a detached background process (this file with
//      --upload) and exits at once: a slow server never holds up
//      the session. The uploader uploads every pending pointer of an
//      enabled project, newest first, each request with UPLOAD_TIMEOUT_MS
//      and one retry, and writes what happened to state.json. One uploader
//      at a time (upload.lock); a Stop that finds one running leaves a
//      marker (upload.again) so it makes another pass;
//   3. reports what the earlier uploads found: one line in the session
//      naming the cause and the fix, once per session per cause; after
//      ESCALATE_AFTER failed uploads in a row, a persistent warning at
//      every session until one succeeds. Every failure is also one line in
//      ~/.arachnest/hook.log (0600: time, cause, HTTP status, session id
//      prefix; never the key, never turns).
// Uploads are idempotent: each carries `offset` (turns the server should
// already hold), and the server skips what it has.
// So a timeout whose turns a later upload finds already stored (the server
// stored them; only the answer was late) was no failure, and is retracted.
//
// Config: ~/.arachnest/config.json {"serverUrl", "secretStore", "projects"}
// (`arachnest setup` writes it) and the API key in ARACHNEST_API_KEY or the
// secret store (see secretStore below). ARACHNEST_HOME moves ~/.arachnest; CLAUDE_CONFIG_DIR is
// Claude Code's own. BRAIN_URL / BRAIN_API_KEY are deliberately ignored:
// a stale shell export of them is what hid the 2026-10-16 outage. There is
// no default server URL: a missing one is reported, never guessed.
//
// Never blocks the session: the Stop run does local bookkeeping and
// always exits 0, waiting at most STOP_REPORT_WAIT_MS for its own upload
// only when it has a failure to report; the uploader stops starting uploads
// after UPLOADER_BUDGET_MS.
import { appendFileSync, chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// A server's cold start can take several seconds (4.9–7.6 s measured),
// past the 3 s the hook used to wait: every one of those uploads was
// stored, and the hook still warned. ARACHNEST_UPLOAD_TIMEOUT_MS exists
// only so tests can shorten it.
export const UPLOAD_TIMEOUT_MS = Number(process.env.ARACHNEST_UPLOAD_TIMEOUT_MS) > 0 ? Number(process.env.ARACHNEST_UPLOAD_TIMEOUT_MS) : 30_000;
export const RETRY_DELAY_MS = 1000;
const RETRYABLE = new Set(["timeout", "unreachable", "server_error"]);
// SEC11 (ARA-11): new turns go up in requests of at most this many bytes
// of turns (one turn is always sent, whatever its size), each with its own
// offset, so a long session never makes one body too large.
export const UPLOAD_BATCH_BYTES = 1_000_000;
export const UPLOADER_BUDGET_MS = 5 * 60_000;
const LOCK_STALE_MS = UPLOADER_BUDGET_MS + 2 * UPLOAD_TIMEOUT_MS; // a lock older than any run is a crashed one
const MAX_PASSES = 3;
const OUTCOMES_KEPT = 50;
const HOOK_FILE = fileURLToPath(import.meta.url);
export const ESCALATE_AFTER = 3;
export const OUTBOX_CAP = 500; // pointers, not bytes: nothing but pointers is stored
const LOG_CAP_BYTES = 1_000_000; // then hook.log moves to hook.log.1 (one old copy)
const DONE_TTL_MS = 7 * 24 * 3600 * 1000; // a fully uploaded pointer is forgotten after this

export function paths(env = process.env) {
  const home = env.ARACHNEST_HOME || path.join(homedir(), ".arachnest");
  const claude = env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude");
  return {
    home,
    config: path.join(home, "config.json"),
    credentials: path.join(home, "credentials"),
    state: path.join(home, "state.json"),
    log: path.join(home, "hook.log"),
    seen: path.join(home, "seen.json"),
    nudge: path.join(home, "nudge.json"),
    summaries: path.join(home, "summaries"),
    lock: path.join(home, "upload.lock"),
    again: path.join(home, "upload.again"),
    cursors: path.join(home, "cursors"),
    transcripts: path.join(claude, "projects"),
  };
}

const FIX_SETUP = "run `arachnest setup`";
const FIX_DOCTOR = "run `arachnest doctor`";
const KEPT = "This session is kept locally and retried.";
// A failure of another session, shown in this one (the trial's step 3, item D).
const KEPT_EARLIER = "An earlier session is waiting to upload: it is kept locally and retried.";
export function messageFor(cause, d = {}) {
  const kept = d.session && d.current && d.session !== d.current ? KEPT_EARLIER : KEPT;
  const m = {
    no_url: `Arachnest: no server URL is configured, so nothing is being saved; ${FIX_SETUP}. ${kept}`,
    no_key: `Arachnest: no API key is configured, so nothing is being saved; ${FIX_SETUP}. ${kept}`,
    unreachable: `Arachnest: can't reach ${d.url} (${d.detail}); check the server URL, or ${FIX_DOCTOR}. ${kept}`,
    timeout: `Arachnest: ${d.url} didn't answer within ${UPLOAD_TIMEOUT_MS / 1000} s, twice; ${FIX_DOCTOR}. ${kept}`,
    not_arachnest: `Arachnest: ${d.url} doesn't look like an Arachnest server (HTTP ${d.status}); fix the server URL: ${FIX_SETUP}. ${kept}`,
    key_invalid: `Arachnest: the API key was rejected (invalid or revoked); create a new key in Arachnest settings and ${FIX_SETUP}. ${kept}`,
    key_expired: `Arachnest: your API key expired${d.expiredAt ? ` on ${d.expiredAt.slice(0, 10)}` : ""}; create a new key in Arachnest settings and ${FIX_SETUP}. ${kept}`,
    key_read_only: `Arachnest: the API key is read-only, so it can't save sessions; create a key with write access and ${FIX_SETUP}. ${kept}`,
    rate_limited: `Arachnest: the server is rate-limiting uploads (HTTP 429). ${kept}`,
    rejected: `Arachnest: the server rejected the upload (HTTP ${d.status}${d.detail ? `: ${d.detail}` : ""}); ${FIX_DOCTOR}. ${kept}`,
    server_error: `Arachnest: server error (HTTP ${d.status}). ${kept}`,
    transcript_unreadable: `Arachnest: can't read this session's transcript (${d.detail}); ${FIX_DOCTOR}.`,
    lost: `Arachnest: a session's transcript was deleted before it could be uploaded, so it is lost; ${FIX_DOCTOR}.`,
    refused_path: `Arachnest: a session pointer points outside Claude Code's transcript folder, so it was dropped; ${FIX_DOCTOR}.`,
    outbox_full: `Arachnest: more than ${OUTBOX_CAP} sessions are waiting to upload; the oldest were dropped; ${FIX_DOCTOR}.`,
    conversation_not_owned: "Arachnest: the server won't accept this session for your account (it belongs to another key's account). Nothing more from this session will be saved; start a new Claude Code session to resume capture.",
    conversation_deleted: "Arachnest: you deleted this session's transcript, so nothing more from this session will be saved. Start a new Claude Code session to resume capture.",
    capture_paused: "Arachnest: capture is paused for your account (Arachnest settings, under Quotes and privacy), so nothing from this session is saved, now or later.",
    payload_too_large: "Arachnest: a message in this session is too large for the server to take (HTTP 413), so nothing more from this session will be saved. Start a new Claude Code session to resume capture.",
    internal: `Arachnest: the capture hook hit an internal error (${d.detail}); ${FIX_DOCTOR}.`,
    not_enabled: "Arachnest: this project isn't enabled; run `arachnest enable` (or `arachnest disable`) in it. Its sessions wait on this machine until you decide; nothing has been sent.",
    old_hook_skew: `Arachnest: this session started under the old capture hook: the server holds ${d.server} turns, this transcript ${d.transcript}. New turns are saved; a turn the old hook missed can't be added; \`arachnest doctor\` lists such sessions.`,
  };
  return m[cause] ?? `Arachnest: capture failed (${cause}); ${FIX_DOCTOR}.`;
}
export function warningFor(state) {
  const since = state.lastSuccessAt ? `since ${state.lastSuccessAt}` : "since setup";
  return `⚠ Arachnest has saved nothing ${since}: ${state.consecutiveFailures} uploads failed in a row (last: ${state.lastFailure?.cause ?? "unknown"}). Sessions are kept locally; ${FIX_DOCTOR}.`;
}
// Not failures of the capture setup: the server refuses this one session.
// SEC11: payload_too_large (413) is one turn bigger than the server takes;
// retrying it can never succeed.
// SEC12: capture_paused, the account paused capture: the session is dropped
// (never uploaded later, even after a resume).
const SESSION_REFUSALS = new Set(["conversation_not_owned", "conversation_deleted", "payload_too_large", "capture_paused"]);

// ---- small private-file helpers (0700 dirs, 0600 files) ----
// Every folder of ours is 0700, also one that existed before (mode only
// applies on creation).
function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}
function writePrivate(file, text) {
  ensureDir(path.dirname(file));
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
}
function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return fallback;
  }
}

export function logLine(p, entry) {
  ensureDir(p.home);
  try {
    if (statSync(p.log).size > LOG_CAP_BYTES) renameSync(p.log, `${p.log}.1`);
  } catch {
    // no log yet
  }
  const parts = [new Date().toISOString(), `cause=${entry.cause}`, `status=${entry.status ?? "-"}`, `session=${(entry.session ?? "-").slice(0, 8)}`];
  if (entry.detail) parts.push(`detail=${String(entry.detail).replace(/\s+/g, "_").slice(0, 120)}`);
  appendFileSync(p.log, parts.join(" ") + "\n", { mode: 0o600 });
  chmodSync(p.log, 0o600);
}

// ---- transcript reading (shape verified against real transcripts for the
// first hook; `at` is the entry's timestamp)
// Claude Code's own lines (0.2.2): a compacted session's summary, a skill
// load, a caveat, a reminder (isMeta / isCompactSummary) are stored under
// this speaker, never as the user's (public/turn-markup.js, the server's).
export const INTERNAL_SPEAKER = "claude-code-internal";

export function extractTurns(lines) {
  const turns = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const at = typeof entry.timestamp === "string" ? { at: entry.timestamp } : {};
    const content = entry.message?.content;
    const speaker = entry.isMeta || entry.isCompactSummary ? INTERNAL_SPEAKER : "You";
    if (entry.type === "user" && typeof content === "string") {
      turns.push({ speaker, text: content, ...at });
    } else if (entry.type === "user" && Array.isArray(content) && content.some((b) => b?.type === "image") && !content.some((b) => b?.type === "tool_result")) {
      // A message with an image: its text, and an "[Image #n]" note per
      // image where Claude Code's own placeholder isn't there; never the image.
      const text = content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n\n");
      const notes = /\[Image #\d+\]/.test(text) ? [] : content.filter((b) => b?.type === "image").map((_, i) => `[Image #${i + 1}]`);
      turns.push({ speaker, text: [text, notes.join(" ")].filter(Boolean).join("\n"), ...at });
    } else if (entry.type === "assistant" && Array.isArray(entry.message?.content)) {
      const text = entry.message.content.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n\n");
      if (text) turns.push({ speaker: "Claude Code", text, ...at });
    }
  }
  return turns;
}

// Only complete lines; a trailing partial line (mid-write) waits for the next run.
export function readNewCompleteLines(transcriptPath, bytesRead) {
  const fd = openSync(transcriptPath, "r");
  try {
    const size = fstatSync(fd).size;
    if (size <= bytesRead) return { lines: [], newBytesRead: bytesRead, size };
    const buf = Buffer.alloc(size - bytesRead);
    readSync(fd, buf, 0, buf.length, bytesRead);
    const text = buf.toString("utf-8");
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline === -1) return { lines: [], newBytesRead: bytesRead, size };
    const complete = text.slice(0, lastNewline);
    return { lines: complete.split("\n"), newBytesRead: bytesRead + Buffer.byteLength(complete, "utf-8") + 1, size };
  } finally {
    closeSync(fd);
  }
}

// A pointer is only followed into Claude Code's own transcript folder.
// "missing": the transcript is gone; "outside": refuse it.
export function checkPointer(p, transcriptPath) {
  let real;
  try {
    real = realpathSync(transcriptPath);
  } catch (err) {
    return err.code === "ENOENT" ? "missing" : "unreadable";
  }
  let root;
  try {
    root = realpathSync(p.transcripts);
  } catch {
    return "outside";
  }
  return real.startsWith(root + path.sep) ? "ok" : "outside";
}

// ---- one upload ----
async function upload(url, key, sessionId, turns, offset, timeoutMs, healthReport, waiting) {
  let res;
  try {
    res = await fetch(`${url}/import/session-turn`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      // capturePauseAware (SEC12): a paused account answers capture_paused,
      // not the conversation_deleted an older hook gets.
      body: JSON.stringify({ conversationId: `claude-code-session-${sessionId}`, turns, offset, source: "claude_code", waiting, capturePauseAware: true, ...(healthReport ? { healthReport } : {}) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === "TimeoutError" || err?.name === "AbortError") return { ok: false, cause: "timeout" };
    return { ok: false, cause: "unreachable", detail: err?.cause?.code ?? err?.code ?? err?.message ?? "network error" };
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.ok && body && typeof body === "object") {
    const total = Number.isInteger(body.total) ? body.total : offset + turns.length;
    return { ok: true, total, appended: Number.isInteger(body.appended) ? body.appended : turns.length, healthReport: body.healthReport };
  }
  const status = res.status;
  // First: a 413 from Cloud Run's front end (over 32 MiB) has no JSON body.
  if (status === 413) return { ok: false, cause: "payload_too_large", status };
  if (!body || typeof body !== "object" || status === 404 || status === 405) return { ok: false, cause: "not_arachnest", status };
  if (status === 401) return body.code === "key_expired" ? { ok: false, cause: "key_expired", status, expiredAt: body.expiredAt } : { ok: false, cause: "key_invalid", status };
  if (status === 403 && body.code === "key_read_only") return { ok: false, cause: "key_read_only", status };
  if (status === 403 && body.code === "capture_paused") return { ok: false, cause: "capture_paused", status };
  if (status === 403 && body.code === "conversation_not_owned") return { ok: false, cause: "conversation_not_owned", status };
  if (status === 409 && body.code === "conversation_deleted") return { ok: false, cause: "conversation_deleted", status };
  if (status === 409 && body.code === "offset_gap") return { ok: false, cause: "offset_gap", status };
  if (status === 429) return { ok: false, cause: "rate_limited", status };
  if (status >= 500) return { ok: false, cause: "server_error", status };
  return { ok: false, cause: "rejected", status, detail: typeof body.error === "string" ? body.error.slice(0, 80) : undefined };
}

// ---- the outbox: one JSON pointer per session ----
const cursorFile = (p, sessionId) => path.join(p.cursors, `${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`);
export function loadPointers(p) {
  if (!existsSync(p.cursors)) return [];
  return readdirSync(p.cursors)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson(path.join(p.cursors, f), null))
    .filter((c) => c && typeof c.sessionId === "string");
}
export const savePointer = (p, c) => writePrivate(cursorFile(p, c.sessionId), JSON.stringify(c));
export const dropPointer = (p, c) => rmSync(cursorFile(p, c.sessionId), { force: true });
const byAge = (a, b) => String(a.createdAt).localeCompare(String(b.createdAt));

// ---- projects: enabled, disabled or unknown, by repository root ----
// A git worktree counts as its main repository (its .git file points into
// <main>/.git/worktrees/<name>, whose commondir leads back to <main>/.git);
// a submodule counts as itself; outside any repository, the folder itself.
export function projectRoot(cwd) {
  let dir;
  try {
    dir = realpathSync(cwd);
  } catch {
    return null;
  }
  for (let d = dir; ; d = path.dirname(d)) {
    let st = null;
    try {
      st = statSync(path.join(d, ".git"));
    } catch {
      st = null;
    }
    if (st?.isDirectory()) return d;
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(path.join(d, ".git"), "utf-8"));
      if (m) {
        const gitdir = path.resolve(d, m[1]);
        try {
          const common = path.resolve(gitdir, readFileSync(path.join(gitdir, "commondir"), "utf-8").trim());
          if (path.basename(common) === ".git") return realpathSync(path.dirname(common));
        } catch {
          // no commondir: a submodule, its own project
        }
      }
      return d;
    }
    if (path.dirname(d) === d) return dir;
  }
}
export const readConfig = (p) => readJson(p.config, {});
export const writeConfig = (p, config) => writePrivate(p.config, JSON.stringify(config, null, 2) + "\n");
// A folder disabled with `arachnest disable` covers every repository nested
// inside it (a separate repo in a subfolder included), whatever that repo's
// own setting: the nearest disabled folder above `root`, or null.
export function disabledBy(config, root) {
  if (!root) return null;
  const above = Object.keys(config.projects ?? {}).filter((k) => config.projects[k] === "disabled" && k !== root && root.startsWith(k.endsWith(path.sep) ? k : k + path.sep));
  return above.sort((a, b) => b.length - a.length)[0] ?? null;
}
export function projectStatus(config, root) {
  const s = root ? config.projects?.[root] : undefined;
  if (s !== "disabled" && disabledBy(config, root)) return "disabled";
  return s === "enabled" || s === "disabled" ? s : "unknown";
}
export function serverUrl(config) {
  return typeof config.serverUrl === "string" && config.serverUrl ? config.serverUrl.replace(/\/+$/, "") : null;
}
// ---- the API key: ARACHNEST_API_KEY, else the store setup chose ----
// One key per server URL, so a local and a production key never mix:
//   keychain  macOS Keychain, generic password: service "arachnest",
//             account = the server URL, through /usr/bin/security; the key
//             goes in on stdin (`security -i`), never on a command line.
//             ARACHNEST_SECURITY_BIN (tests: a fake, never the real
//             Keychain) and ARACHNEST_KEYCHAIN (a keychain file to use
//             instead of the default one) exist for testing;
//   file      ~/.arachnest/credentials, 0600, {"<server URL>": "<key>"}; the
//             fallback where there is no Keychain;
//   memory    in-process only (tests).
export const KEYCHAIN_SERVICE = "arachnest";
export const KEY_READ_MS = 3000;
const SAFE_URL = /^https?:\/\/[^\s"'\\]+$/;
const SAFE_KEY = /^bk_[A-Za-z0-9_-]{10,}$/;
export function secretStore(kind, p, env = process.env) {
  if (kind === "keychain") {
    const bin = env.ARACHNEST_SECURITY_BIN || "/usr/bin/security";
    const chain = env.ARACHNEST_KEYCHAIN ? [env.ARACHNEST_KEYCHAIN] : [];
    const run = (args, input, timeout = KEY_READ_MS) => execFileSync(bin, args, { input, timeout, stdio: ["pipe", "pipe", "ignore"] }).toString();
    return {
      kind,
      get(url, timeoutMs = KEY_READ_MS) {
        try {
          return run(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", url, "-w", ...chain], undefined, Math.max(1, timeoutMs)).trim() || null;
        } catch {
          return null;
        }
      },
      set(url, key) {
        if (!SAFE_URL.test(url) || !SAFE_KEY.test(key)) throw new Error("refusing to store an unexpected server URL or key shape");
        const target = chain.length ? ` "${chain[0]}"` : "";
        run(["-i"], `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a "${url}" -w "${key}"${target}\n`);
      },
      delete(url) {
        try {
          run(["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", url, ...chain]);
          return true;
        } catch {
          return false;
        }
      },
    };
  }
  if (kind === "memory") {
    const m = new Map();
    return { kind, get: (url) => m.get(url) ?? null, set: (url, key) => void m.set(url, key), delete: (url) => m.delete(url) };
  }
  const read = () => {
    try {
      const text = readFileSync(p.credentials, "utf-8").trim();
      if (!text) return {};
      try {
        const obj = JSON.parse(text);
        return obj && typeof obj === "object" ? obj : {};
      } catch {
        return { "*": text }; // a bare key, as 1a/1b read it
      }
    } catch {
      return {};
    }
  };
  return {
    kind: "file",
    get: (url) => {
      const all = read();
      return all[url] ?? all["*"] ?? null;
    },
    set: (url, key) => {
      const all = read();
      delete all["*"];
      writePrivate(p.credentials, JSON.stringify({ ...all, [url]: key }, null, 2) + "\n");
    },
    delete: (url) => {
      const all = read();
      const had = url in all;
      delete all[url];
      writePrivate(p.credentials, JSON.stringify(all, null, 2) + "\n");
      return had;
    },
  };
}
export function readKey(p, env = process.env, config = readConfig(p), timeoutMs = KEY_READ_MS) {
  if (env.ARACHNEST_API_KEY) return env.ARACHNEST_API_KEY;
  const url = serverUrl(config);
  if (!url) return null;
  return secretStore(config.secretStore === "keychain" ? "keychain" : "file", p, env).get(url, timeoutMs);
}
export const loadState = (p) => readJson(p.state, { consecutiveFailures: 0, lastSuccessAt: null, lastFailure: null });
export const saveState = (p, state) => writePrivate(p.state, JSON.stringify(state));

// Records a failure: a log line, the consecutive count (not for refusals of
// one session), and the list the caller reports from.
function failer(p, state, failures, now) {
  return (cause, d = {}) => {
    logLine(p, { cause, status: d.status, session: d.session, detail: d.detail });
    if (!SESSION_REFUSALS.has(cause)) {
      const at = new Date(now()).toISOString();
      state.consecutiveFailures = (state.consecutiveFailures ?? 0) + 1;
      state.lastFailure = { at, cause, status: d.status ?? null };
      if (!SERVER_SEES.has(cause)) {
        const r = ((state.report ??= {})[cause] ??= { count: 0, first: at, last: at });
        r.count += 1;
        r.last = at;
      }
    }
    failures.push({ cause, d });
  };
}

// The failure summary: what failed since the last success, per
// cause code: a count and the first and last time. Nothing else: no path,
// URL, session id or text. It rides on the next successful upload and is
// cleared only when the server answers that it took it ("accepted") or
// won't ("rejected"); otherwise it's merged back for the next try.
// Refusals the server records itself (an expired or read-only key) aren't
// in it, so they aren't counted twice.
const SERVER_SEES = new Set(["key_expired", "key_read_only"]);
// A summary keeps its id until the server answers it: one whose
// answer was lost is sent again with the same id and the counts since, so
// the server records the difference, never the summary twice.
export function takeReport(state) {
  const sent = state.report;
  if (!sent || Object.keys(sent).length === 0) return null;
  state.report = {};
  state.reportId ??= randomUUID();
  return { sent, payload: { id: state.reportId, failures: Object.entries(sent).map(([cause, v]) => ({ cause, count: v.count, first: v.first, last: v.last })) } };
}
export function settleReport(state, taken, answer) {
  if (!taken) return;
  if (answer === "accepted" || answer === "rejected") {
    delete state.reportId;
    return;
  }
  for (const [cause, v] of Object.entries(taken.sent)) {
    const r = (state.report[cause] ??= { count: 0, first: v.first, last: v.last });
    if (r !== v) {
      r.count += v.count;
      if (v.first < r.first) r.first = v.first;
      if (v.last > r.last) r.last = v.last;
    }
  }
}

const hasNewBytes = (c) => {
  try {
    return statSync(c.transcriptPath).size > (c.bytesRead ?? 0);
  } catch {
    return true; // a missing transcript is dealt with when it's drained
  }
};

// A timeout whose turns a later upload finds already stored: the server
// stored them and only the answer was late, so it was no failure. Its
// unshown message and its count in the failure summary go (the summary is
// never sent with the upload that decides this, see drain).
function retractTimeout(p, state, c) {
  state.outcomes = (state.outcomes ?? []).filter((o) => !(o.cause === "timeout" && o.session === c.sessionId));
  const r = state.report?.timeout;
  if (r) {
    r.count -= c.timedOut.count;
    if (r.count <= 0) delete state.report.timeout;
  }
  if (state.lastFailure?.cause === "timeout") state.lastFailure = null;
  logLine(p, { cause: "timeout_stored", session: c.sessionId, detail: "a later upload found the turns already stored: not a failure" });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Uploads `queue`'s pointers in order until `deadline`. Shared by the
// background uploader and the CLI (`arachnest enable`, `flush`, `doctor`).
// Each request waits up to timeoutMs and is retried once on a timeout, an
// unreachable server or a 5xx. Mutates `state`; returns what happened:
// failures, notes (reported, not failures) and whether anything was
// uploaded.
export async function drain(p, state, queue, { url, key, deadline, now = Date.now, timeoutMs = UPLOAD_TIMEOUT_MS, retries = 1 }) {
  const failures = [];
  const notes = [];
  const fail = failer(p, state, failures, now);
  let succeeded = false;
  // Sessions of every enabled project still waiting to upload.
  // Every upload says how many others still wait once it lands, so the
  // server's recovered-outage notice can say whether everything went up.
  const config = readConfig(p);
  const waitingIds = new Set(
    [...loadPointers(p), ...queue].filter((c) => !c.blocked && projectStatus(config, c.project) === "enabled" && hasNewBytes(c)).map((c) => c.sessionId),
  );
  const othersWaiting = (c) => waitingIds.size - (waitingIds.has(c.sessionId) ? 1 : 0);
  for (const c of queue) {
    if (now() >= deadline) break;
    const report = () => takeReport(state);
    const check = checkPointer(p, c.transcriptPath);
    if (check === "missing") {
      dropPointer(p, c);
      waitingIds.delete(c.sessionId);
      // Everything up to the end was uploaded at the last look: nothing
      // lost. A session never consented to (an unknown project's) simply
      // expires with its transcript.
      if (c.awaitingConsent) logLine(p, { cause: "expired_unconsented", session: c.sessionId, detail: "transcript deleted before the project was enabled" });
      else if (!c.complete) fail("lost", { session: c.sessionId, detail: "transcript deleted before upload" });
      continue;
    }
    if (check === "outside") {
      dropPointer(p, c);
      waitingIds.delete(c.sessionId);
      fail("refused_path", { session: c.sessionId });
      continue;
    }
    let read;
    try {
      read = readNewCompleteLines(c.transcriptPath, c.bytesRead ?? 0);
    } catch (err) {
      fail("transcript_unreadable", { session: c.sessionId, detail: err.code ?? err.message });
      continue;
    }
    let turns = extractTurns(read.lines);
    if (turns.length === 0) {
      if (read.newBytesRead !== c.bytesRead || c.complete !== (read.newBytesRead >= read.size)) {
        c.bytesRead = read.newBytesRead;
        c.complete = read.newBytesRead >= read.size;
        savePointer(p, c);
      } else if (now() - Date.parse(c.lastSuccessAt ?? c.createdAt) > DONE_TTL_MS) {
        dropPointer(p, c); // fully uploaded and idle: a resumed session's next Stop resends from 0 and the server skips it
      }
      if (read.newBytesRead >= read.size) waitingIds.delete(c.sessionId);
      continue;
    }
    const send = async (sendTurns, sendOffset, payload) => {
      let r = await upload(url, key, c.sessionId, sendTurns, sendOffset, Math.max(1, Math.min(timeoutMs, deadline - now())), payload, othersWaiting(c));
      for (let i = 0; i < retries && !r.ok && RETRYABLE.has(r.cause) && now() + RETRY_DELAY_MS < deadline; i++) {
        logLine(p, { cause: `${r.cause}_retry`, status: r.status, session: c.sessionId, detail: r.detail });
        await sleep(RETRY_DELAY_MS);
        r = await upload(url, key, c.sessionId, sendTurns, sendOffset, Math.max(1, Math.min(timeoutMs, deadline - now())), payload, othersWaiting(c));
      }
      return r;
    };
    // SEC11: in batches of at most UPLOAD_BATCH_BYTES, each at its own
    // offset (the server skips turns it already holds, so a failure midway
    // is simply resent from the pointer's offset next time). Returns the
    // first batch's answer (for a timeout's retraction) and the last one.
    // Not with the upload that may retract a timeout: the summary must not
    // carry a count about to be taken back.
    const sendAll = async (all, base) => {
      let taken = c.timedOut ? null : report();
      let first = null;
      let last = null;
      for (let start = 0; start < all.length; ) {
        let end = start + 1;
        let size = JSON.stringify(all[start]).length;
        while (end < all.length && size + JSON.stringify(all[end]).length <= UPLOAD_BATCH_BYTES) size += JSON.stringify(all[end++]).length;
        last = await send(all.slice(start, end), base + start, taken?.payload);
        if (taken) settleReport(state, taken, last.ok ? last.healthReport : undefined);
        taken = null;
        first ??= last;
        if (!last.ok) break;
        start = end;
      }
      return { first, r: last };
    };
    let offset = c.turnsSent ?? 0;
    let { first, r } = await sendAll(turns, offset);
    if (!r.ok && r.cause === "offset_gap") {
      // The server holds fewer turns than this pointer thinks: resend the
      // whole transcript from 0; the server skips what it already has.
      c.bytesRead = 0;
      c.turnsSent = 0;
      offset = 0;
      read = readNewCompleteLines(c.transcriptPath, 0);
      turns = extractTurns(read.lines);
      ({ first, r } = await sendAll(turns, 0));
    }
    if (r.ok) {
      // More turns on the server than this transcript has given so far: the
      // session started under the old hook, which could store a turn twice
      // and miss another. New turns still go through (the pointer adopts
      // the server's count), but a turn the old hook missed can't be
      // placed by position. Logged and reported once; doctor lists it.
      if (r.total > offset + turns.length && !c.oldHookSkew) {
        c.oldHookSkew = { server: r.total, transcript: offset + turns.length, at: new Date(now()).toISOString() };
        logLine(p, { cause: "old_hook_skew", session: c.sessionId, detail: `server ${r.total} turns, transcript ${offset + turns.length}` });
        notes.push({ cause: "old_hook_skew", d: { session: c.sessionId, ...c.oldHookSkew } });
      }
      if (c.timedOut) {
        if (first.total - first.appended >= c.timedOut.upTo) retractTimeout(p, state, c);
        delete c.timedOut;
      }
      delete c.awaitingConsent;
      c.bytesRead = read.newBytesRead;
      c.complete = read.newBytesRead >= read.size;
      if (c.complete) waitingIds.delete(c.sessionId);
      c.turnsSent = r.total;
      c.lastSuccessAt = new Date(now()).toISOString();
      savePointer(p, c);
      // Its earlier failures (and a missing URL or key) no longer stand: a
      // Stop doesn't report them (item F).
      state.outcomes = (state.outcomes ?? []).filter((o) => o.note || (o.session !== c.sessionId && o.session !== null));
      succeeded = true;
      state.consecutiveFailures = 0;
      state.lastSuccessAt = c.lastSuccessAt;
      continue;
    }
    if (SESSION_REFUSALS.has(r.cause)) {
      c.blocked = r.cause; // retrying can never succeed for this session
      savePointer(p, c);
    }
    if (r.cause === "timeout") {
      // Remembered so a later upload can tell whether the server had them.
      c.timedOut = { upTo: Math.max(c.timedOut?.upTo ?? 0, offset + turns.length), count: (c.timedOut?.count ?? 0) + 1, at: c.timedOut?.at ?? new Date(now()).toISOString() };
      savePointer(p, c);
    }
    fail(r.cause, { status: r.status, session: c.sessionId, detail: r.detail, url, expiredAt: r.expiredAt });
    // The same cause would hit every other pointer: stop there, except for
    // refusals that concern only this one session.
    if (!SESSION_REFUSALS.has(r.cause)) break;
  }
  return { failures, notes, succeeded };
}

// ---- the session summary (0.3.0; docs/phase3-design.md §E) ----
// A new, cleared or compacted session in an enabled project gets its
// project's summary (GET /api/session-summary: the linked project, else
// the server's folder fallback). Server first (item M: a cache-first start
// showed facts two sessions late): the key read and one request, together
// capped at SUMMARY_FETCH_MS, written to ~/.arachnest/summaries/
// <sha256(server URL, root)>.json (0600). When that fails or times out, the
// cache, and a background refresh; the uploader also refreshes it at most
// every 10 minutes. A cache older
// than SUMMARY_STALE_DAYS says so; one older than SUMMARY_DROP_DAYS isn't
// shown. The server neutralises every value; the hook caps lines and
// characters again before printing, so a server bug can't flood a session.
export const SUMMARY_FETCH_MS = 1200;
export const SUMMARY_REFRESH_TIMEOUT_MS = 30_000;
export const SUMMARY_REFRESH_EVERY_MS = 10 * 60_000;
export const SUMMARY_STALE_DAYS = 7;
export const SUMMARY_DROP_DAYS = 30;
export const SUMMARY_MAX_LINES = 30;
export const SUMMARY_MAX_CHARS = 3600;
// resume and fork continue a transcript that already holds it.
const SUMMARY_SOURCES = new Set(["startup", "clear", "compact"]);
export const SUMMARY_NOT_READY = "Arachnest's summary for this folder will be ready next session.";
const DAY_MS = 86_400_000;

export const summaryFile = (p, url, root) => path.join(p.summaries, `${createHash("sha256").update(`${url}\n${root}`).digest("hex")}.json`);
export function dropSummaries(p, url, root) {
  if (url && root) rmSync(summaryFile(p, url, root), { force: true });
  else rmSync(p.summaries, { recursive: true, force: true });
}
// owner/repo of the repository's origin, from .git/config: no git process.
export function gitRemote(root) {
  let cfg;
  try {
    cfg = readFileSync(path.join(root, ".git", "config"), "utf-8");
  } catch {
    return null;
  }
  const m = cfg.match(/\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/);
  const r = m?.[1].replace(/\.git$/, "").match(/[:/]([^/:]+\/[^/:]+)$/);
  return r ? r[1] : null;
}
// The folder's link when it is for this server; otherwise what the
// server's fallback needs: the folder's name and its origin's owner/repo.
export function summaryQuery(config, root) {
  const link = config.projectLinks?.[root];
  const q = new URLSearchParams();
  if (link?.project && link.serverUrl === serverUrl(config)) q.set("project", link.project);
  else {
    q.set("folder", path.basename(root));
    const remote = gitRemote(root);
    if (remote) q.set("remote", remote);
  }
  return q;
}
// timeoutMs covers the key read too (a slow or locked Keychain; item D).
export async function fetchSummary(p, env, config, root, timeoutMs, now = Date.now) {
  const url = serverUrl(config);
  const started = Date.now();
  const key = url ? readKey(p, env, config, Math.min(timeoutMs, KEY_READ_MS)) : null;
  const left = timeoutMs - (Date.now() - started);
  if (!url || !key || left <= 0) return null;
  const res = await fetch(`${url}/api/session-summary?${summaryQuery(config, root)}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(left) });
  if (!res.ok) return null;
  const body = await res.json().catch(() => null);
  if (!Array.isArray(body?.lines)) return null;
  const entry = { fetchedAt: new Date(now()).toISOString(), serverUrl: url, root, project: typeof body.project?.name === "string" ? body.project.name : null, how: typeof body.how === "string" ? body.how : null, lines: body.lines.filter((l) => typeof l === "string") };
  writePrivate(summaryFile(p, url, root), JSON.stringify(entry));
  return entry;
}
// One line each, no tag, and the caps, whatever the server sent. As the
// server's neutral() (src/recall.ts): only a "<" that starts a tag becomes
// "‹"; "<5", ">=" and "->" stay (item L).
const oneLine = (s) => String(s).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").replace(/<(?=\s*[A-Za-z\/!?])/g, "‹");
export function capLines(lines) {
  const out = [];
  let chars = 0;
  for (const l of lines) {
    const line = oneLine(l);
    if (out.length >= SUMMARY_MAX_LINES || chars + line.length + 1 > SUMMARY_MAX_CHARS) break;
    out.push(line);
    chars += line.length + 1;
  }
  return out;
}
export function readSummary(p, url, root, now = Date.now) {
  const entry = readJson(summaryFile(p, url, root), null);
  const age = entry ? now() - Date.parse(entry.fetchedAt) : NaN;
  if (!entry || !Array.isArray(entry.lines) || !(age >= 0) || age > SUMMARY_DROP_DAYS * DAY_MS) return null;
  return { ...entry, stale: age > SUMMARY_STALE_DAYS * DAY_MS };
}
function summaryLines(entry) {
  const lines = capLines(entry.lines);
  if (entry.stale && lines.length) lines[0] = `${lines[0]} (may be out of date: from ${entry.fetchedAt.slice(0, 10)})`;
  return lines;
}
function startRefresh(env, root) {
  const child = spawn(process.execPath, [HOOK_FILE, "--refresh-summary", root], { detached: true, stdio: "ignore", env });
  child.on("error", () => {});
  child.unref();
}
export async function refreshSummary(env, root, now = Date.now) {
  const p = paths(env);
  const config = readConfig(p);
  if (projectStatus(config, root) !== "enabled") return null;
  return fetchSummary(p, env, config, root, SUMMARY_REFRESH_TIMEOUT_MS, now).catch(() => null);
}

// SessionStart: the session id and the writing rules, for the agent; in
// an enabled project also the folder's Arachnest project and its summary
// (one capped request, else the cache). Nothing at all in a disabled
// project; an unknown one gets only the rules.
const SESSION_ID = /^[A-Za-z0-9-]{1,100}$/;
export const WORK_LINE =
  "Before you finish, record each step left undone: brain_remember with kind \"next_step\", \"task\" or \"open_question\", objectValue the step, on the topic of the decision it belongs to (that topic exactly), confirmed: true when it's really left; when one is done, pass its id in closes.";
export async function sessionStart(input, p, env = process.env, now = Date.now, { spawnRefresh = startRefresh } = {}) {
  const sessionId = typeof input?.session_id === "string" && SESSION_ID.test(input.session_id) ? input.session_id : null;
  if (!sessionId) return {};
  const root = typeof input.cwd === "string" ? projectRoot(input.cwd) : null;
  const config = readConfig(p);
  const status = projectStatus(config, root);
  if (status === "disabled") return {};
  const lines = [
    `Arachnest: this Claude Code session's id is ${sessionId}. Whenever you call brain_remember, pass sessionId: "${sessionId}", and always include reasoning (required on every call): why the fact is true and worth keeping. ` +
      `Call brain_remember when the user makes or changes a decision, finishes a step, or leaves something open, not when nothing was decided. Give the topic (reuse an existing topic name exactly, in its own language, as brain_context or an earlier reply showed it), the reasoning, and cite with the user's own words; kind for work still to do, closes when it's done.`,
    WORK_LINE,
  ];
  const url = serverUrl(config);
  if (status === "enabled" && root && url && SUMMARY_SOURCES.has(input.source ?? "startup")) {
    let entry = await fetchSummary(p, env, config, root, SUMMARY_FETCH_MS, now).catch(() => null);
    if (!entry) {
      entry = readSummary(p, url, root, now);
      spawnRefresh(env, root);
    }
    const link = config.projectLinks?.[root];
    if (link?.project && link.serverUrl === url) lines.push(`The linked Arachnest project for this folder is "${oneLine(link.project)}": use it as subjectName.`);
    else if (entry?.project) lines.push(`This folder matches the Arachnest project "${oneLine(entry.project)}" (not linked): use it as subjectName unless the user says otherwise; \`arachnest link\` makes it certain.`);
    lines.push(...(entry ? summaryLines(entry) : [SUMMARY_NOT_READY]));
  }
  return { event: "SessionStart", context: lines.join("\n") };
}

// ---- the writing nudge ----
// UserPromptSubmit, in an enabled project only: counts the user turns in
// the session's transcript since it started or since its last
// brain_remember call, reading only lines it hasn't read before. At
// NUDGE_EVERY it adds one line for the agent and starts counting again, so
// never on two prompts in a row; any write resets the count. Local only:
// no network, nothing but nudge.json written. The line asks the agent to
// consider writing; silence still writes nothing.
export const NUDGE_EVERY = 8; // a constant to tune in the gate week, not a setting
export const NUDGE_TEXT = "Arachnest: nothing has been remembered in this session for a while. If something was decided, finished or left open, call brain_remember; if not, ignore this.";
const NUDGE_KEPT = 500;
// Reads the session's transcript lines not read before and counts, in
// nudge.json: user turns since the last brain_remember (the nudge), and
// the session's brain_remember calls, decisions and work items apart (the
// Stop check, 0.3.0). null when it can't be read.
function scanSession(p, input) {
  const sessionId = typeof input?.session_id === "string" && SESSION_ID.test(input.session_id) ? input.session_id : null;
  if (!sessionId || typeof input.transcript_path !== "string") return null;
  const root = typeof input.cwd === "string" ? projectRoot(input.cwd) : null;
  if (projectStatus(readConfig(p), root) !== "enabled") return null;
  if (checkPointer(p, input.transcript_path) !== "ok") return null;
  const all = readJson(p.nudge, {});
  const mine = all[sessionId] && Number.isInteger(all[sessionId].bytes) ? all[sessionId] : { bytes: 0, since: 0 };
  let read = readNewCompleteLines(input.transcript_path, mine.bytes);
  if (read.size < mine.bytes) {
    // a shorter transcript under the same id: start over (its counts too;
    // whether the Stop check has fired stays)
    Object.assign(mine, { since: 0, decisions: 0, work: 0, sinceDecision: 0 });
    read = readNewCompleteLines(input.transcript_path, 0);
  }
  for (const line of read.lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type === "user" && typeof entry.message?.content === "string" && !entry.isMeta && !entry.isCompactSummary) {
      mine.since++;
      if (mine.decisions) mine.sinceDecision = (mine.sinceDecision ?? 0) + 1;
    }
    else if (entry.type === "assistant" && Array.isArray(entry.message?.content)) {
      const writes = entry.message.content.filter((b) => b?.type === "tool_use" && typeof b.name === "string" && b.name.endsWith("brain_remember"));
      if (writes.length) mine.since = 0;
      for (const b of writes) {
        if (b.input?.kind) mine.work = (mine.work ?? 0) + 1;
        else {
          mine.decisions = (mine.decisions ?? 0) + 1;
          mine.sinceDecision = 0;
        }
      }
    }
  }
  mine.bytes = read.newBytesRead;
  return { sessionId, all, mine };
}
function saveSession(p, { sessionId, all, mine }) {
  mine.at = new Date().toISOString();
  all[sessionId] = mine;
  const ids = Object.keys(all);
  if (ids.length > NUDGE_KEPT) for (const id of ids.sort((a, b) => String(all[a].at).localeCompare(String(all[b].at))).slice(0, ids.length - NUDGE_KEPT)) delete all[id];
  ensureDir(p.home);
  writePrivate(p.nudge, JSON.stringify(all));
}

export function userPromptSubmit(input, p) {
  const s = scanSession(p, input);
  if (!s) return {};
  const { mine } = s;
  let context;
  if (mine.since >= NUDGE_EVERY) {
    context = NUDGE_TEXT;
    mine.since = 0;
    mine.fired = (mine.fired ?? 0) + 1; // how often, for `arachnest doctor`
  }
  saveSession(p, s);
  return context ? { event: "UserPromptSubmit", context } : {};
}

// ---- unfinished steps, once per session (0.3.0) ----
// A Stop (the end of a turn) in an enabled project, in a session that has
// recorded decisions but no work item, asks once with STOP_NUDGE_TEXT, as
// Stop's additionalContext: non-error feedback that continues the
// conversation, shown as "Stop hook feedback" (STOP_FORM; "block" is the
// older `decision: "block"` with a reason, shown as "Stop hook error").
// Not on the decision's own turn, when
// there's rarely anything unfinished yet: only at a turn end that comes
// STOP_AFTER_TURNS user turns or more after the session's latest decision
// (owner, 2026-10-31). Never when Claude Code is already continuing
// because of a Stop hook (`stop_hook_active`), never twice in one
// session, and never once the session has a work item. Claude Code has no
// session-end event that reaches the agent.
export const STOP_AFTER_TURNS = 3;
// One visible line at the end rather than a bare "ok" (trial run 1,
// 2026-10-31).
export const STOP_NUDGE_TEXT =
  "Arachnest: before you stop: this session recorded decisions but no step left unfinished. If a step is left undone, record it now with brain_remember (kind \"next_step\", \"task\" or \"open_question\", objectValue the step, on the topic of the decision it belongs to, confirmed: true). Then end your turn with one short line to the user: what you recorded, or \"Nothing left unfinished.\" if nothing is.";
// "feedback" (owner, 2026-10-31); "block" if the agent doesn't continue.
export const STOP_FORM = "feedback";
export function stopOutput(text, form = STOP_FORM) {
  return form === "block" ? { decision: "block", reason: text } : { hookSpecificOutput: { hookEventName: "Stop", additionalContext: text } };
}
function stopNudge(p, input) {
  if (input?.stop_hook_active === true) return null;
  const s = scanSession(p, input);
  if (!s) return null;
  const fire = (s.mine.decisions ?? 0) > 0 && !(s.mine.work ?? 0) && !s.mine.stopNudged && (s.mine.sinceDecision ?? 0) >= STOP_AFTER_TURNS;
  if (fire) s.mine.stopNudged = true;
  saveSession(p, s);
  return fire ? STOP_NUDGE_TEXT : null;
}

// ---- the uploader lock ----
// One uploader at a time, on this machine: upload.lock holds its pid. A
// lock whose process is gone, or older than any run can last, is stale.
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};
export function lockHeld(p, now = Date.now) {
  let mtime;
  try {
    mtime = statSync(p.lock).mtimeMs;
  } catch {
    return false;
  }
  const l = readJson(p.lock, null); // null mid-write: judged by its age alone
  if (l && Number.isInteger(l.pid) && !pidAlive(l.pid)) return false;
  return now() - mtime < LOCK_STALE_MS;
}
export function acquireLock(p, now = Date.now) {
  ensureDir(p.home);
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(p.lock, JSON.stringify({ pid: process.pid, at: new Date(now()).toISOString() }), { flag: "wx", mode: 0o600 });
      return true;
    } catch (err) {
      if (err.code !== "EEXIST" || lockHeld(p, now)) return false;
      // Two takers of one stale lock can both get it; their
      // uploads then overlap once, which the server's dedupe absorbs.
      rmSync(p.lock, { force: true });
    }
  }
  return false;
}
export function releaseLock(p) {
  if (readJson(p.lock, null)?.pid === process.pid) rmSync(p.lock, { force: true });
}
// The CLI waits for a running uploader rather than uploading beside it.
export async function waitForLock(p, waitMs, now = Date.now) {
  const until = now() + waitMs;
  while (!acquireLock(p, now)) {
    if (now() >= until) return false;
    await sleep(250);
  }
  return true;
}

// Starts the background uploader: this file with --upload, detached, so
// the Stop run can exit at once. The marker comes first: a running
// uploader that finishes after this looks for it and makes another pass,
// so turns written now are never left waiting for a later Stop.
function startUploader(env) {
  const child = spawn(process.execPath, [HOOK_FILE, "--upload"], { detached: true, stdio: "ignore", env });
  child.on("error", () => {}); // reported by the next run: nothing uploaded
  child.unref();
}
export function kickUploader(p, env, now = Date.now, spawnUploader = startUploader) {
  writePrivate(p.again, "");
  if (lockHeld(p, now)) return false;
  try {
    spawnUploader(env);
    return true;
  } catch (err) {
    logLine(p, { cause: "internal", detail: `could not start the uploader: ${err?.message ?? err}` });
    return false;
  }
}

// What the uploader found, for the Stop runs that report it: each failure
// or note gets a sequence number; a Stop run reports those newer than the
// last one any Stop run saw (seen.json). Only what a message needs.
function record(state, items, note = false) {
  // A new state.json (deleted, or reset by a test) numbers from 1 again;
  // its epoch tells the Stop runs to start over too.
  state.epoch ??= `${Date.now().toString(36)}-${process.pid}`;
  for (const { cause, d = {} } of items) {
    state.seq = (state.seq ?? 0) + 1;
    const keep = Object.fromEntries(["status", "detail", "url", "expiredAt", "server", "transcript"].filter((k) => d[k] !== undefined).map((k) => [k, d[k]]));
    (state.outcomes ??= []).push({ seq: state.seq, cause, session: d.session ?? null, d: keep, ...(note ? { note: true } : {}) });
  }
  state.outcomes = (state.outcomes ?? []).slice(-OUTCOMES_KEPT);
}

// Outbox cap: the oldest pointers still waiting beyond it go (fully
// uploaded ones don't count; DONE_TTL_MS forgets those). The newest, the
// session that just stopped among them, stay. Only under the lock.
function enforceCap(p, fail) {
  const pending = loadPointers(p).filter((c) => !c.blocked && hasNewBytes(c)).sort(byAge);
  for (const c of pending.slice(0, Math.max(0, pending.length - OUTBOX_CAP))) {
    dropPointer(p, c);
    // Never consented to (an unknown project's): not a loss.
    if (c.awaitingConsent) logLine(p, { cause: "expired_unconsented", session: c.sessionId, detail: "dropped at the outbox cap before the project was enabled" });
    else fail("outbox_full", { session: c.sessionId });
  }
}

// One pass of the background uploader. state.json is written only under
// the lock (this, the CLI, and an unknown project's cap). Returns whether
// anything uploaded.
async function uploadPass(p, env, now) {
  const config = readConfig(p);
  const state = loadState(p);
  const failures = [];
  const fail = failer(p, state, failures, now);
  enforceCap(p, fail);
  const pointers = loadPointers(p);

  // Newest first: the session that just stopped goes before the backlog.
  const queue = pointers.filter((c) => !c.blocked && projectStatus(config, c.project) === "enabled").sort((a, b) => byAge(b, a));
  const url = serverUrl(config);
  const key = readKey(p, env, config);
  let notes = [];
  let succeeded = false;
  if (!url || !key) {
    if (queue.some(hasNewBytes)) fail(url ? "no_key" : "no_url", {});
  } else if (queue.length > 0) {
    const wasEscalated = (state.consecutiveFailures ?? 0) >= ESCALATE_AFTER;
    const r = await drain(p, state, queue, { url, key, deadline: now() + UPLOADER_BUDGET_MS, now });
    failures.push(...r.failures);
    notes = r.notes;
    succeeded = r.succeeded;
    if (succeeded && wasEscalated && state.consecutiveFailures === 0) state.recoveredAt = new Date(now()).toISOString();
  }
  record(state, failures);
  record(state, notes, true);
  state.lastPassAt = Date.now(); // a Stop waits for this (afterThisAttempt)
  saveState(p, state);
  return succeeded;
}

// The background uploader (`hook.mjs --upload`): passes while a Stop left
// the marker during the last one and that pass uploaded something; a
// failing server waits for the next Stop instead.
export async function runUploader(env = process.env, now = Date.now) {
  const p = paths(env);
  const started = now();
  try {
    await uploaderPasses(p, env, now);
  } finally {
    await refreshUploaded(p, env, started, now).catch(() => {});
  }
}
// The summaries of the projects this run uploaded for, at most every
// SUMMARY_REFRESH_EVERY_MS per folder, so the next session's cache holds
// this session's own writes (0.3.0).
export async function refreshUploaded(p, env, since, now = Date.now) {
  const config = readConfig(p);
  const url = serverUrl(config);
  if (!url) return;
  const roots = new Set(loadPointers(p).filter((c) => c.lastSuccessAt && Date.parse(c.lastSuccessAt) >= since && projectStatus(config, c.project) === "enabled").map((c) => c.project));
  for (const root of roots) {
    const cached = readJson(summaryFile(p, url, root), null);
    if (cached && now() - Date.parse(cached.fetchedAt) < SUMMARY_REFRESH_EVERY_MS) continue;
    await fetchSummary(p, env, config, root, SUMMARY_REFRESH_TIMEOUT_MS, now).catch(() => null);
  }
}
async function uploaderPasses(p, env, now) {
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    if (!acquireLock(p, now)) return;
    let succeeded = false;
    try {
      rmSync(p.again, { force: true });
      succeeded = await uploadPass(p, env, now);
    } catch (err) {
      logLine(p, { cause: "internal", detail: err?.message });
      const state = loadState(p);
      record(state, [{ cause: "internal", d: { detail: String(err?.message ?? err).slice(0, 80) } }]);
      saveState(p, state);
    } finally {
      releaseLock(p);
    }
    if (!succeeded || !existsSync(p.again)) return;
  }
}

// ---- what the session sees (Stop runs only; seen.json is theirs) ----
const SEEN_KEPT = 500;
const loadSeen = (p) => {
  const s = readJson(p.seen, {});
  return { epoch: s.epoch ?? null, seq: Number.isInteger(s.seq) ? s.seq : 0, recoveredAt: s.recoveredAt ?? null, sessions: s.sessions && typeof s.sessions === "object" ? s.sessions : {} };
};
function saveSeen(p, seen) {
  const ids = Object.keys(seen.sessions);
  if (ids.length > SEEN_KEPT) {
    for (const id of ids.sort((a, b) => String(seen.sessions[a].at).localeCompare(String(seen.sessions[b].at))).slice(0, ids.length - SEEN_KEPT)) delete seen.sessions[id];
  }
  writePrivate(p.seen, JSON.stringify(seen));
}

// Item F: what a Stop reports must still stand after its own attempt (the
// trial's step 3: the server was back, and the first Stop still said "can't
// reach" for a session its own upload then took up). With something to
// report (a failure not shown yet, or the last attempt failed), it waits
// for the upload it started, at most STOP_REPORT_WAIT_MS;
// a slower attempt (a hanging server) leaves what was recorded before.
export const STOP_REPORT_WAIT_MS = 2000; // one attempt and its retry (RETRY_DELAY_MS) against a refusing server
function hasNews(state, seen, sessionId) {
  const outcomes = state.outcomes ?? [];
  const fresh = (state.epoch ?? null) !== seen.epoch ? outcomes.length > 0 : outcomes.some((o) => o.seq > seen.seq);
  // A failing last attempt counts too: this one may escalate or recover.
  return fresh || (state.consecutiveFailures ?? 0) > 0 || Boolean(state.recoveredAt && state.recoveredAt !== seen.recoveredAt);
}
async function afterThisAttempt(p, since) {
  for (const end = Date.now() + STOP_REPORT_WAIT_MS; Date.now() < end; await sleep(50)) {
    if ((loadState(p).lastPassAt ?? 0) >= since) return;
  }
}

// At most one line: the persistent warning, the recovery, or the first
// cause this session hasn't been told about yet. Outcomes newer than the
// last report are consumed either way, so each is weighed once.
function report(state, seen, sessionId, now) {
  if ((state.epoch ?? null) !== seen.epoch) {
    seen.epoch = state.epoch ?? null;
    seen.seq = 0;
  }
  const fresh = (state.outcomes ?? []).filter((o) => o.seq > seen.seq);
  seen.seq = Math.max(seen.seq, state.seq ?? 0);
  const mine = (seen.sessions[sessionId] ??= { shown: [] });
  mine.at = new Date(now()).toISOString();
  const failures = fresh.filter((o) => !o.note);
  const notes = fresh.filter((o) => o.note && o.session === sessionId);
  if ((state.consecutiveFailures ?? 0) >= ESCALATE_AFTER) {
    if (mine.warned) return undefined;
    mine.warned = true;
    for (const f of failures) if (!mine.shown.includes(f.cause)) mine.shown.push(f.cause);
    return warningFor(state);
  }
  if (state.recoveredAt && state.recoveredAt !== seen.recoveredAt) {
    seen.recoveredAt = state.recoveredAt;
    for (const s of Object.values(seen.sessions)) s.warned = false;
    return "Arachnest: capture works again; the sessions kept locally are being uploaded.";
  }
  const first = [...failures, ...notes].find((o) => !mine.shown.includes(o.cause));
  if (!first) return undefined;
  mine.shown.push(first.cause);
  return messageFor(first.cause, { ...first.d, session: first.session, current: sessionId });
}

// Runs one hook invocation. Returns { message, block } for a Stop, { event,
// context } for a SessionStart or a UserPromptSubmit, or {}. A Stop does its local bookkeeping, starts the
// background uploader and reports what still stands after it (waiting at
// most STOP_REPORT_WAIT_MS, only with something to report; item F).
export async function runHook(input, env = process.env, now = Date.now, { spawnUploader, spawnRefresh } = {}) {
  const p = paths(env);
  if (input?.hook_event_name === "SessionStart") return sessionStart(input, p, env, now, spawnRefresh ? { spawnRefresh } : {});
  if (input?.hook_event_name === "UserPromptSubmit") return userPromptSubmit(input, p);
  const config = readConfig(p);
  const root = typeof input?.cwd === "string" ? projectRoot(input.cwd) : null;
  const status = projectStatus(config, root);
  if (status === "disabled") return {}; // nothing kept, nothing sent, nothing said
  ensureDir(p.home);
  const sessionId = typeof input?.session_id === "string" ? input.session_id : null;

  // 1. this session's pointer: where its transcript is and which project it
  // belongs to. The upload fields are the uploader's; saved only on change.
  let current = sessionId ? readJson(cursorFile(p, sessionId), null) : null;
  if (sessionId && typeof input.transcript_path === "string") {
    const before = JSON.stringify(current);
    current ??= { sessionId, transcriptPath: input.transcript_path, project: root, bytesRead: 0, turnsSent: 0, createdAt: new Date(now()).toISOString() };
    current.transcriptPath = input.transcript_path;
    current.project = root;
    if (status === "unknown") current.awaitingConsent = true;
    else delete current.awaitingConsent;
    if (JSON.stringify(current) !== before) savePointer(p, current);
  }

  const stopAt = Date.now();
  // 2. the upload, in the background. An unknown project's Stop sends
  // nothing, not even the outbox; it only keeps the cap, which needs no
  // network, when the outbox may be over it and no uploader is running.
  if (status === "enabled") kickUploader(p, env, now, spawnUploader);
  else if (existsSync(p.cursors) && readdirSync(p.cursors).length > OUTBOX_CAP && acquireLock(p, now)) {
    try {
      const state = loadState(p);
      const failures = [];
      enforceCap(p, failer(p, state, failures, now));
      record(state, failures);
      saveState(p, state);
    } finally {
      releaseLock(p);
    }
  }

  // 3. what the session sees: at most one line
  if (!current) return {};
  const seen = loadSeen(p);
  let message;
  if (status === "unknown") {
    // Its sessions wait on this machine; nothing was sent, so nothing to report.
    const mine = (seen.sessions[current.sessionId] ??= { shown: [] });
    mine.at = new Date(now()).toISOString();
    if (!mine.shown.includes("not_enabled")) {
      mine.shown.push("not_enabled");
      message = messageFor("not_enabled");
    }
  } else {
    if (hasNews(loadState(p), seen, current.sessionId)) await afterThisAttempt(p, stopAt);
    message = report(loadState(p), seen, current.sessionId, now);
  }
  saveSeen(p, seen);
  const block = status === "enabled" ? stopNudge(p, input) : null;
  return { ...(message ? { message } : {}), ...(block ? { block } : {}) };
}

// ---- only inside Claude Code (item 3i-G) ----
// Other tools load Claude Code's hooks: Cursor runs the hooks in
// ~/.claude/settings.json by default ("Third-Party Imports"), mapping the
// event names but not documenting what it passes. This hook acts (records,
// uploads, injects context) only when it can confirm Claude Code started
// it; otherwise it exits 0, sends nothing, says nothing, and leaves one
// line in hook.log (cause=not_claude_code, the tool's name only) for
// `arachnest doctor`. Two signals, both documented by Claude Code, and
// both required:
//   1. CLAUDECODE=1 in the environment: "Set to 1 in subprocesses Claude
//      Code spawns (… hook commands …)" (code.claude.com/docs/en/env-vars);
//   2. the input as Claude Code sends it: hook_event_name spelled as its
//      events are (SessionStart, UserPromptSubmit, Stop), a session id, and
//      transcript_path inside Claude Code's own transcripts folder
//      (<CLAUDE_CONFIG_DIR or ~/.claude>/projects/…, a .jsonl file; the
//      hooks reference's example path).
// Either alone can be wrong: CLAUDECODE is inherited by anything started
// from a Claude Code shell (a `cursor .` typed there), and another tool can
// copy Claude Code's field names. Fields only another tool's own hooks
// carry also veto: Cursor's cursor_version, conversation_id,
// generation_id, workspace_roots; Codex's turn_id. Only input fields veto,
// never environment variables, which a terminal can pass down to a real
// Claude Code session. CLAUDE_CODE_CHILD_SESSION would be stricter but
// needs Claude Code v2.1.172 or later, so it isn't required.
export const NOT_CLAUDE_CODE = "not_claude_code";
// A path with its symlinks resolved, even when it doesn't exist yet (a
// transcript before its first line): the nearest existing folder above it,
// resolved, plus the rest.
export function realish(p) {
  const abs = path.resolve(p);
  for (let d = abs; ; d = path.dirname(d)) {
    try {
      return path.join(realpathSync(d), path.relative(d, abs));
    } catch {
      if (path.dirname(d) === d) return abs;
    }
  }
}
const CLAUDE_CODE_EVENTS = new Set(["SessionStart", "UserPromptSubmit", "Stop"]);
const CURSOR_FIELDS = ["cursor_version", "conversation_id", "generation_id", "workspace_roots"];
// The tool a skipped run came from, for the log line; never a path.
function hostTool(input, env) {
  if (CURSOR_FIELDS.some((f) => input?.[f] !== undefined) || env.CURSOR_VERSION || env.CURSOR_TRANSCRIPT_PATH) return "cursor";
  if (input?.turn_id !== undefined || env.CODEX_SANDBOX) return "codex";
  return "unknown";
}
// null when this run is Claude Code's, else the tool to log.
export function notClaudeCode(input, env = process.env) {
  const other = () => hostTool(input, env);
  if (!input || typeof input !== "object") return other();
  if (CURSOR_FIELDS.some((f) => input[f] !== undefined) || input.turn_id !== undefined) return other();
  if (env.CLAUDECODE !== "1") return other();
  if (!CLAUDE_CODE_EVENTS.has(input.hook_event_name)) return other();
  if (typeof input.session_id !== "string" || !SESSION_ID.test(input.session_id)) return other();
  if (typeof input.transcript_path !== "string" || !input.transcript_path.endsWith(".jsonl")) return other();
  // MKT-3.2: both sides with symlinks resolved, so a symlinked ~/.claude
  // (or CLAUDE_CONFIG_DIR) matches whichever spelling Claude Code passes.
  const inside = path.relative(realish(paths(env).transcripts), realish(input.transcript_path));
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return other();
  return null;
}

// MKT-1: the same hook ships in the Claude Code plugin
// (plugins/arachnest/scripts/arachnest-hook.mjs, a byte-for-byte copy). Run
// from there (Claude Code sets CLAUDE_PLUGIN_ROOT for plugin hooks) while
// the user's settings still run the copy `arachnest setup` installed, it
// steps aside: one capture, one SessionStart note, one nudge per event.
// MKT-3.2: real paths on both sides: this file's path is already resolved
// (Node resolves the entry module's symlinks), CLAUDE_PLUGIN_ROOT may not
// be (a symlinked ~/.claude).
const fromPlugin = (env, self) => !!env.CLAUDE_PLUGIN_ROOT && realish(self).startsWith(realish(env.CLAUDE_PLUGIN_ROOT) + path.sep);
export function deferToSetupHook(env = process.env, self = fileURLToPath(import.meta.url)) {
  if (!fromPlugin(env, self)) return false;
  const settings = path.join(env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude"), "settings.json");
  try {
    return readFileSync(settings, "utf-8").includes(JSON.stringify(path.join(paths(env).home, "hook.mjs")).slice(1, -1));
  } catch {
    return false;
  }
}

// MKT-3.1: the plugin's copy acts only on a machine where `arachnest setup`
// ran: a config.json with a server URL. Anywhere else there's no URL to
// upload to, so it exits 0 at once: no output, no log line, nothing written,
// queued or spawned. That covers a Cowork task, where plugin hooks load
// (claude.com/docs/plugins/platform-support) in an environment setup never
// touched, whatever it passes and wherever its transcript is; and Claude
// Code before `npx arachnest setup --plugin`. Setup's own copy is unchanged:
// it exists only where setup ran.
export function pluginNotSetUp(env = process.env, self = fileURLToPath(import.meta.url)) {
  return fromPlugin(env, self) && !serverUrl(readConfig(paths(env)));
}

function readStdin() {
  try {
    return readFileSync(0, "utf-8");
  } catch {
    return "";
  }
}

async function main() {
  if (process.argv[2] === "--upload") {
    await runUploader().catch(() => {}); // it records its own errors
    process.exit(0);
  }
  if (process.argv[2] === "--refresh-summary") {
    if (process.argv[3]) await refreshSummary(process.env, process.argv[3]).catch(() => {});
    process.exit(0);
  }
  try {
    if (pluginNotSetUp()) process.exit(0);
  } catch {
    process.exit(0);
  }
  let out = {};
  try {
    let input = null;
    try {
      input = JSON.parse(readStdin());
    } catch {
      input = null;
    }
    // Item 3i-G: nothing at all unless Claude Code started this run.
    const other = notClaudeCode(input);
    if (other) {
      // Missing or unreadable input is nobody's run: not even a log line.
      if (input && typeof input === "object") logLine(paths(), { cause: NOT_CLAUDE_CODE, detail: `tool=${other}` });
      process.exit(0);
    }
    if (deferToSetupHook()) process.exit(0);
    out = await runHook(input);
  } catch (err) {
    try {
      logLine(paths(), { cause: "internal", detail: err?.message });
    } catch {
      // nowhere left to report it
    }
    out = { message: messageFor("internal", { detail: String(err?.message ?? err).slice(0, 80) }) };
  }
  // One JSON object: context for a SessionStart or a prompt, the user's
  // message and the once-per-session reminder for a Stop.
  const json = {
    ...(out.context ? { hookSpecificOutput: { hookEventName: out.event, additionalContext: out.context } } : {}),
    ...(out.message ? { systemMessage: out.message } : {}),
    ...(out.block ? stopOutput(out.block) : {}),
  };
  if (Object.keys(json).length) process.stdout.write(JSON.stringify(json) + "\n");
  process.exit(0);
}

// Run main() only when this file is the program (node <this file>), never
// when it's imported for its exports: bin/arachnest.mjs and the tests
// import it, and main() would read their stdin and exit their process.
// MKT-3.2: compared as real paths. Node gives import.meta.url with the
// entry file's symlinks resolved while argv[1] keeps the path as typed, so
// the old `new URL(process.argv[1], "file:")` comparison was false for a
// hook reached through any symlink (a symlinked ~/.claude, ~/.arachnest or
// dotfiles folder) and the hook silently did nothing. The same check as
// src/isMain.ts and bin/arachnest.mjs.
export function isEntry(moduleUrl, argv1) {
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argv1);
  } catch {
    return false;
  }
}
if (isEntry(import.meta.url, process.argv[1])) main();

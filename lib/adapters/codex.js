"use strict";
// Codex: transcripts in ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl,
// thread names in ~/.codex/session_index.jsonl. Codex doesn't announce running
// sessions, so a running `codex` process is matched to its transcript by the
// file it holds open, else by its folder and start time.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const u = require("../util");

const CODEX = path.join(os.homedir(), ".codex");
const SESSIONS = path.join(CODEX, "sessions");
const INDEX = path.join(CODEX, "session_index.jsonl");
// rollout-…-<id>.jsonl, or .jsonl.zst once Codex has compressed it.
const ID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/;

// What was read from compressed rollouts, kept in ~/.threads/codex-compressed.json:
// Codex doesn't change a rollout once it has compressed it, so each is unpacked once.
const KEPT_FILE = path.join(process.env.THREADS_HOME || path.join(os.homedir(), ".threads"), "codex-compressed.json");
let kept = null, keptChanged = false;
// One field of what was read from a compressed rollout: kept, or made now and kept.
function keptRead(f, field, make) {
  if (!kept) { try { kept = JSON.parse(fs.readFileSync(KEPT_FILE, "utf8")); } catch { kept = {}; } }
  let k = kept[f.file];
  if (!k || k.size !== f.size || k.mtime !== f.mtime) k = kept[f.file] = { size: f.size, mtime: f.mtime, value: {} };
  if (Object.prototype.hasOwnProperty.call(k.value, field)) return k.value[field];
  const v = make();
  k.value[field] = v;
  keptChanged = true;
  return v;
}
function keptSave(files) {
  if (!kept || !keptChanged) return;
  const live = new Set(files.map((f) => f.file));
  for (const k of Object.keys(kept)) if (!live.has(k)) delete kept[k];
  try {
    fs.mkdirSync(path.dirname(KEPT_FILE), { recursive: true });
    const tmp = `${KEPT_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 });
    fs.renameSync(tmp, KEPT_FILE);
  } catch {}
}

// id -> thread name (later lines win: a rename appends).
function names() {
  const out = new Map();
  let text = "";
  try { text = fs.readFileSync(INDEX, "utf8"); } catch { return out; }
  for (const e of u.jsonLines(text, false)) if (e.id && e.thread_name) out.set(e.id, e.thread_name);
  return out;
}

// The first line (session_meta) carries the full system prompt, so it can be
// large; read it on its own, and fall back to a regex if it's cut off.
function meta(file) {
  const raw = u.readSlice(file, 0, 512 * 1024);
  const line = raw.slice(0, raw.indexOf("\n") >= 0 ? raw.indexOf("\n") : raw.length);
  try {
    const p = JSON.parse(line).payload || {};
    return { id: p.id || p.session_id, cwd: p.cwd || "", branch: p.git?.branch || "", startedAt: Date.parse(p.timestamp) || 0 };
  } catch {
    const pick = (re) => (line.match(re) || [])[1] || "";
    return { id: pick(/"id":"([^"]+)"/), cwd: pick(/"cwd":"([^"]+)"/), branch: pick(/"branch":"([^"]+)"/), startedAt: Date.parse(pick(/"timestamp":"([^"]+)"/)) || 0 };
  }
}

// A user or assistant message, from the response_item lines every Codex
// version writes. Injected context (environment, AGENTS.md) isn't speech.
const isNoise = (t) => !t || /^</.test(t) || /^# AGENTS\.md/.test(t);
function messageOf(e) {
  const p = e.payload;
  if (e.type !== "response_item" || p?.type !== "message" || (p.role !== "user" && p.role !== "assistant")) return null;
  const text = u.clean((p.content || []).filter((c) => c && typeof c.text === "string").map((c) => c.text).join(" "));
  const raw = (p.content || [])[0]?.text || "";
  if (isNoise(raw.trimStart()) || !text) return null;
  const full = u.tidy((p.content || []).filter((c) => c && typeof c.text === "string").map((c) => c.text).join("\n\n"));
  return { role: p.role, text, full, at: Date.parse(e.timestamp) || 0 };
}

function summarize(file, size) {
  const m = meta(file);
  const { head, tail } = u.headAndTail(file, size);
  let firstPrompt = "", lastPrompt = "", lastSaid = "", lastAt = 0;
  for (const e of [...head, ...tail]) {
    const msg = messageOf(e);
    if (msg && msg.at > lastAt) lastAt = msg.at;
    if (e.type === "turn_context" && e.payload?.cwd) m.cwd = e.payload.cwd;
  }
  for (const e of head) {
    const msg = messageOf(e);
    if (msg && msg.role === "user") { firstPrompt = msg.text; break; }
  }
  for (let i = tail.length - 1; i >= 0 && !(lastSaid && lastPrompt); i--) {
    const msg = messageOf(tail[i]);
    if (!msg) continue;
    if (!lastSaid && msg.role === "assistant") lastSaid = msg.text;
    if (!lastPrompt && msg.role === "user") lastPrompt = msg.text;
  }
  return { ...m, firstPrompt, lastPrompt, lastSaid, lastAt };
}

// Running codex CLIs. comm is the binary path; the app's helper processes
// (extension hosts, app-server) live under ~/.codex and aren't sessions.
function codexProcs(table) {
  const out = [];
  for (const p of table.procs.values()) {
    if (path.basename(p.comm) !== "codex" || p.comm.startsWith(CODEX)) continue;
    const args = u.argsOf(p.pid);
    if (/\b(app-server|mcp-server|login|logout|exec-server)\b/.test(args)) continue;
    out.push({ ...p, args });
  }
  return out;
}

// Originators of tools that copy conversations from other agents into Codex:
// THREADS_COPY_ORIGINATORS=name,name, or "copyOriginators" in ~/.threads/config.json.
function copyOriginators() {
  const list = (process.env.THREADS_COPY_ORIGINATORS || "").split(",");
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(process.env.THREADS_HOME || path.join(os.homedir(), ".threads"), "config.json"), "utf8"));
    if (Array.isArray(cfg.copyOriginators)) list.push(...cfg.copyOriginators);
  } catch {}
  return list.map((s) => String(s).trim()).filter(Boolean);
}
const COPY_ORIGINATORS = copyOriginators();

// Who started a session, from session_meta's originator (it comes before the
// long system prompt, so the first few KB are enough):
//   you        the Codex CLI or app, used by a person
//   copy       a tool mirroring another agent's conversation into Codex
//              (its originator is in COPY_ORIGINATORS)
//   automated  `codex exec`, a non-interactive run (scripts, tests)
function originOf(file) {
  const o = (u.readSlice(file, 0, 8192).match(/"originator":"([^"]*)"/) || [])[1] || "";
  if (COPY_ORIGINATORS.includes(o)) return "copy";
  if (o === "codex_exec") return "automated";
  return "you";
}

function openRollout(pid) {
  try {
    const out = execFileSync("lsof", ["-p", String(pid), "-Fn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const hit = out.split("\n").find((l) => l.startsWith("n") && l.includes(`${path.sep}sessions${path.sep}`) && ID_RE.test(l));
    return hit ? hit.match(ID_RE)[1] : "";
  } catch { return ""; }
}

function threads({ table, limit, all }) {
  const titles = names();
  const files = u.walk(SESSIONS, (n) => n.startsWith("rollout-") && ID_RE.test(n) && (u.canZstd || !u.isZst(n)))
    .sort((a, b) => b.mtime - a.mtime);
  const byId = new Map(files.map((f) => [f.name.match(ID_RE)[1], f]));

  // Match running processes to session ids.
  const live = new Map(); // id -> [proc]
  const unmatched = [];
  for (const p of codexProcs(table)) {
    const info = { pid: p.pid, kind: "cli", cwd: u.cwdOf(p.pid), rss: p.rss, childRss: u.treeRss(p.pid, table), startedAt: u.startOf(p.pid) };
    const id = (p.args.match(/\bresume\s+([0-9a-f-]{36})\b/) || [])[1] || openRollout(p.pid);
    if (id) { if (!live.has(id)) live.set(id, []); live.get(id).push(info); }
    else unmatched.push(info);
  }

  // Always include live sessions, then the most recent closed ones up to the limit.
  // Copies and automated runs only count, and only show, with `all`.
  for (const f of files) {
    try { f.origin = u.isZst(f.file) ? keptRead(f, "origin", () => originOf(f.file)) : originOf(f.file); }
    catch { f.origin = "you"; }
  }
  const picked = [...live.keys()].map((id) => byId.get(id)).filter(Boolean);
  for (const f of files) {
    if (picked.length >= limit + live.size + unmatched.length) break;
    if (live.has(f.name.match(ID_RE)[1])) continue;
    if (all || f.origin === "you") picked.push(f);
  }

  const rows = [];
  for (const f of picked) {
    let s;
    try {
      s = u.isZst(f.file)
        ? keptRead(f, "summary", () => summarize(f.file, f.size))
        : summarize(f.file, f.size);
    } catch { continue; }
    const id = s.id || f.name.match(ID_RE)[1];
    // A process we couldn't place: the newest transcript it could have started, in its folder.
    let procs = live.get(id) || [];
    if (!procs.length) {
      const i = unmatched.findIndex((p) => p.cwd === s.cwd && s.startedAt >= p.startedAt - 5000);
      if (i >= 0) procs = unmatched.splice(i, 1);
    }
    const title = titles.get(id) || s.firstPrompt || s.lastPrompt;
    if (!title && !s.lastSaid && !procs.length) continue;
    rows.push({
      agent: "codex", id, origin: f.origin, file: f.file, cwd: s.cwd, branch: s.branch,
      title: title || "(untitled)", lastPrompt: s.lastPrompt, lastSaid: s.lastSaid,
      lastActive: s.lastAt || f.mtime, live: procs,
      resume: s.cwd ? { cmd: "codex", args: ["resume", id], cwd: s.cwd } : null,
    });
  }
  // Running sessions with no transcript we could find.
  for (const p of unmatched) {
    rows.push({ agent: "codex", id: `pid-${p.pid}`, origin: "you", file: null, cwd: p.cwd, branch: "", title: "(new session, nothing said yet)",
      lastPrompt: "", lastSaid: "", lastActive: p.startedAt || Date.now(), live: [p], resume: null });
  }
  keptSave(files);
  return rows;
}

// The last n turns, text only.
function messages(row, n) {
  if (!row.file) return [];
  // A chat carried over from another agent has its tool calls written in as
  // text ("[external_agent_tool_call] …"): those aren't what was said.
  return u.tailTurns(row.file, n, (lines) => lines.map(messageOf).filter((m) => m && !/^\[external_agent_tool_/.test(m.text))
    .map((m) => ({ who: m.role === "user" ? "you" : "agent", text: m.full })));
}

module.exports = { name: "codex", label: "Codex", threads, messages };

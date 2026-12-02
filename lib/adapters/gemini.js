"use strict";
// Gemini CLI: one file per chat in ~/.gemini/tmp/<project>/chats/, named
// session-<time>-<short id>.jsonl (or .json in older versions). The project
// folder's path is in ~/.gemini/tmp/<project>/.project_root.
//
//   .jsonl  first line { sessionId, startTime, lastUpdated, kind }, then one line
//           per message { type: "user" | "gemini" | …, content, timestamp }, and
//           { "$set": { … } } lines that update the first one
//   .json   { sessionId, startTime, lastUpdated, messages: [ … ] }
//
// Running chats: `gemini` processes (node scripts), matched to the newest chat of
// the folder they run in. Resume: `gemini --resume <sessionId>` in that folder.

const fs = require("fs");
const os = require("os");
const path = require("path");
const u = require("../util");

const ROOT = path.join(process.env.GEMINI_CLI_HOME || os.homedir(), ".gemini", "tmp");
const MAX_JSON = 32 * 1024 * 1024; // an older .json chat is read whole; bigger ones are skipped

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c.text === "string" ? c.text : "")).join(" ");
  return "";
};
// Context Gemini adds itself, not something the person said.
const isNoise = (t) => !t || /^<(session_context|system|context)/.test(t.trimStart());

function projectRoot(dir) {
  try { return fs.readFileSync(path.join(dir, ".project_root"), "utf8").trim(); } catch { return ""; }
}

function summarize(file, size) {
  const read = load(file, size);
  if (!read) return null;
  const { meta, said } = read;
  const users = said.filter((m) => m.role === "user");
  const replies = said.filter((m) => m.role === "gemini");
  const lastAt = Math.max(0, ...said.map((m) => m.at), Date.parse(meta.lastUpdated) || 0);
  return {
    id: meta.sessionId || "", kind: meta.kind || "main", summary: meta.summary || "",
    firstPrompt: users[0]?.text || "", lastPrompt: users[users.length - 1]?.text || "",
    lastSaid: replies[replies.length - 1]?.text || "", lastAt, startedAt: Date.parse(meta.startTime) || 0,
  };
}

// A chat's header and what was said in it (as much as its start and end hold).
function load(file, size) {
  let meta = {}, messages = [];
  if (file.endsWith(".jsonl")) {
    const { head, tail } = u.headAndTail(file, size);
    meta = { ...(head[0] || {}) };
    for (const e of [...head, ...tail]) if (e && e.$set && typeof e.$set === "object") Object.assign(meta, e.$set);
    const seen = new Set();
    for (const e of [...head.slice(1), ...tail]) {
      if (!e || !e.type || e.$set) continue;
      const k = e.id || JSON.stringify(e).slice(0, 200);
      if (seen.has(k)) continue; // head and tail overlap in a short file
      seen.add(k);
      messages.push(e);
    }
  } else {
    if (size > MAX_JSON) return null;
    const d = JSON.parse(fs.readFileSync(file, "utf8"));
    meta = d;
    messages = Array.isArray(d.messages) ? d.messages : [];
  }
  const said = messages
    .map((m) => ({ role: m.type, text: u.clean(textOf(m.content)), raw: textOf(m.content), at: Date.parse(m.timestamp) || 0 }))
    .filter((m) => (m.role === "user" || m.role === "gemini") && m.text && !(m.role === "user" && isNoise(m.raw)));
  return { meta, said };
}

// The last n turns, text only.
function messages(row, n) {
  if (!row.file) return [];
  let st;
  try { st = fs.statSync(row.file); } catch { return []; }
  const read = load(row.file, st.size);
  return read ? u.lastTurns(read.said.map((m) => ({ who: m.role === "user" ? "you" : "agent", text: u.tidy(m.raw) })), n) : [];
}

// Running `gemini` CLIs, with the folder each runs in.
function geminiProcs(table) {
  const out = [];
  for (const [pid, args] of u.allArgs(table)) {
    if (!/(^|\/)gemini(\.js)?(\s|$)/.test(args.split(/\s+/).slice(0, 2).join(" "))) continue;
    if (/\s(-p|--prompt|--list-sessions|--version|-v|--help|-h)(\s|$)/.test(args)) continue;
    const p = table.procs.get(pid);
    if (!p) continue;
    out.push({ pid, kind: "cli", cwd: u.cwdOf(pid), rss: p.rss, childRss: u.treeRss(pid, table), startedAt: u.startOf(pid), args });
  }
  return out;
}

function threads({ table, limit, all }) {
  let dirs = [];
  try { dirs = fs.readdirSync(ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(ROOT, d.name)); } catch { return []; }
  const files = [];
  for (const dir of dirs) {
    const cwd = projectRoot(dir);
    for (const f of u.walk(path.join(dir, "chats"), (n) => /^session-.*\.jsonl?$/.test(n))) files.push({ ...f, cwd });
  }
  files.sort((a, b) => b.mtime - a.mtime);

  const procs = geminiProcs(table);
  const rows = [];
  for (const f of files) {
    if (rows.length >= limit + procs.length) break;
    let s;
    try { s = summarize(f.file, f.size); } catch { continue; }
    if (!s || !s.id || s.kind !== "main") continue;
    const origin = u.isTempDir(f.cwd) ? "automated" : "you";
    // The newest chat in a running gemini's folder, started after it, is its chat.
    const i = procs.findIndex((p) => p.cwd === f.cwd && (!s.startedAt || !p.startedAt || s.startedAt >= p.startedAt - 5000));
    const live = i >= 0 ? procs.splice(i, 1).map(({ args, ...p }) => p) : [];
    if (!live.length && origin !== "you" && !all) continue;
    if (!s.firstPrompt && !s.lastSaid && !live.length) continue; // nothing said yet
    rows.push({
      agent: "gemini", id: s.id, origin, file: f.file, cwd: f.cwd, branch: "",
      title: s.summary || s.firstPrompt || "(untitled)", lastPrompt: s.lastPrompt, lastSaid: s.lastSaid,
      lastActive: s.lastAt || f.mtime, live,
      resume: f.cwd ? { cmd: "gemini", args: ["--resume", s.id], cwd: f.cwd } : null,
    });
  }
  // Running ones with no chat on disk yet.
  for (const { args, ...p } of procs) {
    rows.push({ agent: "gemini", id: `pid-${p.pid}`, origin: "you", file: null, cwd: p.cwd, branch: "", title: "(new session, nothing said yet)",
      lastPrompt: "", lastSaid: "", lastActive: p.startedAt || Date.now(), live: [p], resume: null });
  }
  return rows;
}

module.exports = { name: "gemini", label: "Gemini CLI", threads, messages };

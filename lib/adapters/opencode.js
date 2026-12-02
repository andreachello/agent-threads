"use strict";
// opencode: chats in ~/.local/share/opencode/opencode.db (SQLite), or in JSON
// files under ~/.local/share/opencode/storage in older versions.
//
//   SQLite   session_v2 (id, directory, title, slug, parent_id, time_updated, …)
//            and session_message (session_id, type: user | assistant | …, data JSON)
//   JSON     storage/session/<project>/<id>.json, storage/message/<session>/<id>.json
//            and storage/part/<message>/<id>.json (the text of a message)
//
// SQLite is read with node:sqlite (Node 22.5+); on older Node only the JSON
// store is read. Running chats: `opencode` processes, by the session they were
// started with (-s/--session), else the newest chat in their folder.
// Resume: `opencode -s <id>` in its folder.

const fs = require("fs");
const os = require("os");
const path = require("path");
const u = require("../util");

const DATA = process.env.OPENCODE_DATA_DIR || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode");
const DB = path.join(DATA, "opencode.db");
const STORAGE = path.join(DATA, "storage");

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
// Instructions an app (an agent manager, say) put before the person's words.
const words = (t) => u.clean((t || "").replace(/<(system_instruction|system-instruction|system)>[\s\S]*?<\/\1>/g, " "));

function textOfParts(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c && c.type === "text" && typeof c.text === "string").map((c) => c.text).join(" ");
}

// [{ id, cwd, title, slug, created, updated, messages: [{ role, raw, at }] }], newest first.
function fromSqlite(want) {
  let DatabaseSync;
  try { ({ DatabaseSync } = require("node:sqlite")); } catch { return null; }
  if (!fs.existsSync(DB)) return null;
  let db;
  try { db = new DatabaseSync(DB, { readOnly: true }); } catch { return null; }
  try {
    const has = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    if (!has("session_v2") || !has("session_message")) return null;
    const sessions = db.prepare(
      `SELECT id, directory, title, slug, time_created, time_updated, time_archived FROM session_v2
       WHERE parent_id IS NULL ORDER BY time_updated DESC LIMIT ?`).all(want);
    const msgs = db.prepare(
      `SELECT type, time_created, data FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq`);
    return sessions.map((s) => ({
      id: s.id, cwd: s.directory || "", title: s.title || "", slug: s.slug || "", archived: s.time_archived != null,
      created: s.time_created || 0, updated: s.time_updated || 0,
      messages: msgs.all(s.id).map((m) => {
        const d = (() => { try { return JSON.parse(m.data); } catch { return {}; } })();
        return { role: m.type, raw: m.type === "user" ? (d.text ?? textOfParts(d.content)) : textOfParts(d.content), at: m.time_created || 0 };
      }),
    }));
  } catch { return null; } finally { try { db.close(); } catch {} }
}

function fromStorage(want) {
  const files = u.walk(path.join(STORAGE, "session"), (n) => n.endsWith(".json")).sort((a, b) => b.mtime - a.mtime);
  const out = [];
  for (const f of files) {
    if (out.length >= want) break;
    const s = readJson(f.file);
    if (!s || !s.id || s.parentID) continue;
    const messages = [];
    const mdir = path.join(STORAGE, "message", s.id);
    let ms = [];
    try { ms = fs.readdirSync(mdir).filter((n) => n.endsWith(".json")).map((n) => readJson(path.join(mdir, n))).filter(Boolean); } catch {}
    ms.sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0));
    for (const m of ms) {
      if (m.role !== "user" && m.role !== "assistant") continue;
      let raw = "";
      const pdir = path.join(STORAGE, "part", m.id);
      try {
        raw = fs.readdirSync(pdir).sort().map((n) => readJson(path.join(pdir, n)))
          .filter((p) => p && p.type === "text" && !p.synthetic).map((p) => p.text).join(" ");
      } catch {}
      messages.push({ role: m.role, raw, at: m.time?.created || 0 });
    }
    out.push({ id: s.id, cwd: s.directory || "", title: s.title || "", slug: s.slug || "", archived: !!s.time?.archived,
      created: s.time?.created || 0, updated: s.time?.updated || f.mtime, messages });
  }
  return out;
}

// Running opencode TUIs (not `serve`, `run` and the like, which are other programs' runs).
function opencodeProcs(table) {
  const out = [];
  for (const [pid, args] of u.allArgs(table)) {
    const argv = args.split(/\s+/);
    const i = argv.findIndex((a) => /(^|\/)\.?opencode$/.test(a));
    if (i < 0 || i > 1) continue;
    const sub = argv[i + 1] || "";
    if (/^(serve|run|mcp|acp|web|export|import|session|auth|models|upgrade|github|debug|stats|agent)$/.test(sub)) continue;
    const p = table.procs.get(pid);
    if (!p) continue;
    const sid = (args.match(/(?:-s|--session)[ =](ses_\w+)/) || [])[1] || "";
    out.push({ pid, kind: "cli", cwd: u.cwdOf(pid), rss: p.rss, childRss: u.treeRss(pid, table), startedAt: u.startOf(pid), sid });
  }
  return out;
}

function threads({ table, limit, all }) {
  const want = (limit + 20) * 3; // empty and app sessions are skipped
  const sessions = [...(fromSqlite(want) || []), ...fromStorage(want)];
  const procs = opencodeProcs(table);
  const rows = [];
  const seen = new Set();
  for (const s of sessions.sort((a, b) => b.updated - a.updated)) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    const users = s.messages.filter((m) => m.role === "user" && words(m.raw));
    const replies = s.messages.filter((m) => m.role === "assistant" && u.clean(m.raw));
    let i = procs.findIndex((p) => p.sid === s.id);
    if (i < 0) i = procs.findIndex((p) => !p.sid && p.cwd === s.cwd && (!p.startedAt || s.created >= p.startedAt - 5000 || s.updated >= p.startedAt));
    const live = i >= 0 ? procs.splice(i, 1).map(({ sid, ...p }) => p) : [];
    if (!users.length && !replies.length && !live.length) continue; // nothing said
    // An agent manager (Conductor, say) may put its instructions first; the
    // person still typed the rest, so it's theirs.
    const origin = u.isTempDir(s.cwd) ? "automated" : "you";
    if (!live.length && (origin !== "you" || s.archived) && !all) continue;
    if (!live.length && rows.filter((r) => !r.live.length).length >= limit) continue;
    const lastAt = Math.max(s.updated, ...s.messages.map((m) => m.at));
    rows.push({
      agent: "opencode", id: s.id, origin, file: null, cwd: s.cwd, branch: "",
      title: s.title || (users[0] && words(users[0].raw)) || s.slug || "(untitled)",
      lastPrompt: users.length ? words(users[users.length - 1].raw) : "",
      lastSaid: replies.length ? u.clean(replies[replies.length - 1].raw) : "",
      lastActive: lastAt, live,
      resume: s.cwd ? { cmd: "opencode", args: ["-s", s.id], cwd: s.cwd } : null,
    });
  }
  for (const { sid, ...p } of procs) {
    rows.push({ agent: "opencode", id: `pid-${p.pid}`, origin: "you", file: null, cwd: p.cwd, branch: "", title: "(new session, nothing said yet)",
      lastPrompt: "", lastSaid: "", lastActive: p.startedAt || Date.now(), live: [p], resume: null });
  }
  return rows;
}

// The last n turns of one session, text only.
function messages(row, n) {
  if (!row.id || row.id.startsWith("pid-")) return [];
  let said = null;
  let DatabaseSync;
  try { ({ DatabaseSync } = require("node:sqlite")); } catch {}
  if (DatabaseSync && fs.existsSync(DB)) {
    let db;
    try {
      db = new DatabaseSync(DB, { readOnly: true });
      const rows = db.prepare(
        `SELECT type, data FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq DESC LIMIT ?`).all(row.id, n * 8);
      if (rows.length) said = rows.reverse().map((m) => {
        const d = (() => { try { return JSON.parse(m.data); } catch { return {}; } })();
        return { role: m.type, raw: m.type === "user" ? (d.text ?? textOfParts(d.content)) : textOfParts(d.content) };
      });
    } catch {} finally { try { db && db.close(); } catch {} }
  }
  if (!said) said = (fromStorage(Infinity).find((s) => s.id === row.id) || { messages: [] }).messages;
  const own = (t) => u.tidy((t || "").replace(/<(system_instruction|system-instruction|system)>[\s\S]*?<\/\1>/g, " "));
  return u.lastTurns(said.map((m) => ({ who: m.role === "user" ? "you" : "agent", text: own(m.raw) })), n);
}

module.exports = { name: "opencode", label: "opencode", threads, messages };

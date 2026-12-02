"use strict";
// Shared pieces every adapter and client uses: the process table, transcript
// reading helpers, and the one thread model.
//
// A thread (what collect() returns, and what adapters produce):
//   {
//     agent:      "claude" | "codex" | …   which adapter found it
//     id:         string                   the agent's own session id
//     origin:     "you" | "copy" | "app" | "automated"
//                 you: a person started it; copy: mirrored from another agent
//                 (a handoff tool); app: an app drove the agent through its
//                 SDK; automated: a script or test run
//     file:       string | null            transcript path, if there is one
//     cwd:        string                   folder the session ran in
//     branch:     string                   git branch, when the agent records it
//     title:      string
//     lastPrompt: string                   last thing the user said
//     lastSaid:   string                   last thing the agent said
//     lastActive: number                   ms epoch of the last message
//     live:       [{ pid, kind, rss, childRss, startedAt }]   running processes
//     resume:     { cmd, args, cwd } | null   how to reopen it; null if the agent can't
//     workspace:  { id, name, how: "hand" | "folder" } | null   set by collect(), see workspaces.js
//     thread:     string | null            the engine's thread id (see engine.js); a chat and
//                                          its copy in another agent share it
//     app:        string | null            the app it is open in now, by the engine
//   }

const u = require("./util");
const workspaces = require("./workspaces");
const engine = require("./engine");

// ---------- collecting ----------
const ADAPTERS = {
  claude: require("./adapters/claude"),
  codex: require("./adapters/codex"),
  gemini: require("./adapters/gemini"),
  opencode: require("./adapters/opencode"),
};

// Every thread from every agent (or only those named), live ones first, then newest.
// limit: how many closed threads to read per agent.
// all: include threads a person didn't start (origin "copy", "app", "automated").
// Live ones always show, whoever started them.
function collect({ agents, limit = 300, all = false, wait = true } = {}) {
  const table = u.processTable();
  const known = engine.chats({ wait }); // null without the engine
  const fromEngine = engine.index(known);
  const engineOnly = [...new Set((known || []).map((c) => c.agent))].filter((a) => a && !ADAPTERS[a]);
  const names = agents && agents.length ? agents : Object.keys(ADAPTERS);
  const rows = [];
  for (const name of names) {
    const a = ADAPTERS[name];
    if (!a) {
      if (engineOnly.includes(name)) continue;
      throw new Error(`unknown agent "${name}"; known: ${[...Object.keys(ADAPTERS), ...engineOnly].join(", ")}`);
    }
    try { rows.push(...a.threads({ table, limit, all })); }
    catch (e) { process.emitWarning(`threads: ${name} adapter failed: ${e.message}`); }
  }
  // What the engine knows about the ones found here.
  for (const r of rows) {
    const c = fromEngine.get(`${r.agent}:${r.id}`);
    r.thread = c ? c.thread || null : null;
    r.app = r.live.length && c ? c.app || null : null;
    if (c && c.title && /^\(untitled|\(new session/.test(r.title)) r.title = c.title;
  }
  // Agents threads has no reader for: the engine's word is all there is.
  const wanted = (a) => !agents || !agents.length || agents.includes(a);
  const count = {};
  for (const c of [...(known || [])].sort((x, y) => (y.lastActive || 0) - (x.lastActive || 0))) {
    const agent = c.agent;
    if (!agent || !c.id || ADAPTERS[agent] || !wanted(agent)) continue;
    if ((count[agent] = (count[agent] || 0) + 1) > limit) continue;
    rows.push({
      agent, id: c.id, origin: "you", file: null, cwd: c.cwd || "", branch: "",
      title: c.title || "(untitled)", lastPrompt: "", lastSaid: "", lastActive: Math.round(c.lastActive) || 0,
      live: [], resume: null, thread: c.thread || null, app: null, from: c.label || agent, url: c.url || null,
    });
  }
  // Workspaces' own chats (c in the screen) are the tool's, not threads of yours:
  // listed only with --all, and named for their workspace.
  let chats = new Map();
  try { chats = require("./chat").ids(); } catch {}
  for (const r of rows) {
    if (r.agent !== "claude" || !chats.has(r.id)) continue;
    r.origin = "app";
    r.title = `Chat about ${chats.get(r.id)}`;
  }
  if (!all) for (let i = rows.length - 1; i >= 0; i--) if (rows[i].origin === "app" && chats.has(rows[i].id) && !rows[i].live.length) rows.splice(i, 1);
  rows.sort((x, y) => (y.live.length > 0) - (x.live.length > 0) || y.lastActive - x.lastActive);
  let where = () => null;
  try { where = workspaces.resolver(); } catch (e) { process.emitWarning(`threads: ${e.message}`); }
  for (const r of rows) {
    const hit = where(r);
    r.workspace = hit ? { id: hit.workspace.id, name: hit.workspace.name, how: hit.how } : null;
  }
  return rows;
}

// The last n turns of a thread ({ who: "you" | "agent", text }), newest last;
// [] when its agent's words can't be read here. Kept per thread until it changes.
const turnsKept = new Map();
function messages(row, n = 8) {
  const a = ADAPTERS[row.agent];
  if (!a || !a.messages) return [];
  const key = `${row.agent}:${row.id}:${row.lastActive}:${n}`;
  if (turnsKept.has(key)) return turnsKept.get(key);
  let turns = [];
  try { turns = a.messages(row, n); } catch {}
  turnsKept.set(key, turns);
  if (turnsKept.size > 300) turnsKept.delete(turnsKept.keys().next().value);
  return turns;
}

// Close a thread's running processes. Returns the pids signalled.
function close(row, { signal = "SIGTERM" } = {}) {
  const done = [];
  for (const p of row.live) { try { process.kill(p.pid, signal); done.push(p.pid); } catch {} }
  return done;
}

// A shell line that reopens the thread, or null.
function resumeLine(row) {
  if (!row.resume) return null;
  const q = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
  const cmd = [row.resume.cmd, ...row.resume.args].map(q).join(" ");
  return row.resume.cwd ? `cd ${q(row.resume.cwd)} && ${cmd}` : cmd;
}

module.exports = { ADAPTERS, engine, collect, messages, close, resumeLine, workspaces, ...u };

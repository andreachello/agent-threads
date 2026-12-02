"use strict";
// Claude Code: transcripts in ~/.claude/projects/<dir>/<id>.jsonl,
// running sessions announced in ~/.claude/sessions/<pid>.json.

const fs = require("fs");
const os = require("os");
const path = require("path");
const u = require("../util");

const CLAUDE = path.join(os.homedir(), ".claude");
const PROJECTS = path.join(CLAUDE, "projects");
const SESSIONS = path.join(CLAUDE, "sessions");

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c && c.type === "text" && c.text).map((c) => c.text).join(" ");
}
const isNoise = (t) => !t || /^(Caveat:|\[Request interrupted)/.test(t) || /^<(command|local-command|system-reminder)/.test(t);

function liveSessions(table) {
  const live = new Map(); // sessionId -> [proc]
  let files = [];
  try { files = fs.readdirSync(SESSIONS).filter((f) => f.endsWith(".json")); } catch {}
  for (const f of files) {
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(SESSIONS, f), "utf8")); } catch { continue; }
    const p = table.procs.get(s.pid);
    if (!p || !/claude/i.test(p.comm)) continue; // gone, or the pid was reused
    const info = { pid: s.pid, kind: s.kind || "?", cwd: s.cwd, rss: p.rss, childRss: u.treeRss(s.pid, table), startedAt: s.startedAt };
    // Two processes can hold the same session; keep them all.
    if (!live.has(s.sessionId)) live.set(s.sessionId, []);
    live.get(s.sessionId).push(info);
  }
  return live;
}

function summarize(file, size) {
  const { head, tail } = u.headAndTail(file, size);
  let title = "", firstPrompt = "", lastPrompt = "", lastSaid = "", cwd = "", branch = "", name = "";
  // When something was last said. The file's mtime is not it: Claude Code appends
  // bookkeeping lines (mode, title, owner) to idle sessions too.
  let lastAt = 0;
  for (const e of [...head, ...tail]) {
    if (e.type === "ai-title" && e.aiTitle) title = e.aiTitle;
    if (e.type === "custom-title" && e.customTitle) title = e.customTitle;
    if (e.type === "agent-name" && e.agentName) name = e.agentName;
    if (e.cwd) cwd = e.cwd;
    if (e.gitBranch) branch = e.gitBranch;
    if ((e.type === "user" || e.type === "assistant") && e.timestamp) {
      const t = Date.parse(e.timestamp);
      if (t > lastAt) lastAt = t;
    }
  }
  for (const e of head) {
    if (e.type === "user" && !e.isSidechain && !e.isMeta) {
      const t = u.clean(textOf(e.message?.content));
      if (!isNoise(t)) { firstPrompt = t; break; }
    }
  }
  for (let i = tail.length - 1; i >= 0; i--) {
    const e = tail[i];
    if (!lastSaid && e.type === "assistant" && !e.isSidechain) lastSaid = u.clean(textOf(e.message?.content));
    if (!lastPrompt && e.type === "last-prompt" && e.lastPrompt) lastPrompt = u.clean(e.lastPrompt);
    if (lastSaid && lastPrompt) break;
  }
  return { title: title || name || firstPrompt || lastPrompt, lastPrompt, lastSaid, cwd, branch, lastAt };
}

// Who started a session, from the transcript's entrypoint:
//   you        the claude CLI or an IDE, used by a person
//   app        an app driving Claude Code through the SDK (e.g. a chat app built on it)
//   automated  an SDK run in a temporary folder (scripts, tests)
const TEMP_DIR = /^-(private-var-folders|private-tmp|tmp)-/;
function originOf(file, dirName) {
  // Usually in the first few KB; queued prompts at the start can push it further.
  const find = (len) => (u.readSlice(file, 0, len).match(/"entrypoint":"([^"]*)"/) || [])[1] || "";
  const ep = find(16384) || find(512 * 1024);
  if (!ep.startsWith("sdk")) return "you";
  return TEMP_DIR.test(dirName) ? "automated" : "app";
}

const resumeOf = (id, cwd) => (cwd ? { cmd: "claude", args: ["-r", id], cwd } : null);

function threads({ table, limit, all }) {
  const live = liveSessions(table);
  const files = [];
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS); } catch {}
  for (const d of dirs) {
    const dir = path.join(PROJECTS, d);
    let entries;
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const f of entries) {
      if (!f.endsWith(".jsonl")) continue;
      const full = path.join(dir, f);
      try {
        const st = fs.statSync(full);
        if (st.size > 0) files.push({ id: f.slice(0, -6), file: full, dir: d, size: st.size, mtime: st.mtimeMs });
      } catch {}
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const liveIds = new Set(live.keys());
  // Always include live sessions, then the most recent closed ones up to the limit.
  // Apps' and automated sessions only count, and only show, with `all`.
  const originFor = (f) => { try { return (f.origin = originOf(f.file, f.dir)); } catch { return (f.origin = "you"); } };
  const picked = files.filter((f) => liveIds.has(f.id));
  picked.forEach(originFor);
  for (const f of files) {
    if (picked.length >= limit + liveIds.size) break;
    if (liveIds.has(f.id)) continue;
    if (originFor(f) === "you" || all) picked.push(f);
  }
  const rows = [];
  for (const f of picked) {
    let s;
    try { s = summarize(f.file, f.size); } catch { continue; }
    const procs = live.get(f.id) || [];
    if (!s.title && !s.lastSaid && !procs.length) continue; // empty or tool-only transcripts
    const cwd = s.cwd || procs[0]?.cwd || "";
    rows.push({
      agent: "claude", id: f.id, origin: f.origin, file: f.file, cwd, branch: s.branch,
      title: s.title || "(untitled)", lastPrompt: s.lastPrompt, lastSaid: s.lastSaid,
      lastActive: s.lastAt || f.mtime, live: procs, resume: resumeOf(f.id, cwd),
    });
  }
  // Live sessions that have no transcript yet still belong on the shelf.
  const seen = new Set(rows.map((r) => r.id));
  for (const [id, procs] of live) {
    if (seen.has(id)) continue;
    const cwd = procs[0].cwd || "";
    rows.push({ agent: "claude", id, origin: "you", file: null, cwd, branch: "", title: "(new session, nothing said yet)",
      lastPrompt: "", lastSaid: "", lastActive: procs[0].startedAt || Date.now(), live: procs, resume: resumeOf(id, cwd) });
  }
  return rows;
}

// The last n turns, text only: tool calls and their results left out.
// A message's text blocks, as paragraphs.
const blocksOf = (content) => (typeof content === "string" ? content
  : Array.isArray(content) ? content.filter((c) => c && c.type === "text" && c.text).map((c) => c.text).join("\n\n") : "");

function messages(row, n) {
  if (!row.file) return [];
  return u.tailTurns(row.file, n, (lines) => {
    const said = [];
    for (const e of lines) {
      if (e.isSidechain || e.isMeta) continue;
      if (e.type === "user") {
        const raw = textOf(e.message?.content);
        // Notices Claude Code puts in as the person (a background task ending, say) aren't them.
        if (/^\s*<(task-notification|system-reminder|local-command|command-)/.test(raw)) continue;
        if (!isNoise(u.clean(raw))) said.push({ who: "you", text: u.tidy(raw) });
      }
      else if (e.type === "assistant") said.push({ who: "agent", text: u.tidy(blocksOf(e.message?.content)) });
    }
    return said;
  });
}

module.exports = { name: "claude", label: "Claude Code", threads, messages };

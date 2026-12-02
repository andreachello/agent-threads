"use strict";
// A chat with Claude about one workspace, or about all of them: Claude Code,
// told what's in it, and allowed to run only `threads` itself, so it can look
// at threads and move them around with the same commands a person would.

const fs = require("fs");
const os = require("os");
const path = require("path");
const WS = require("./workspaces");

// Each workspace has one chat, and All has one: which Claude Code session is
// whose, kept in ~/.threads/chats.json ({ "<workspace id>" | "all": session id }).
const DIR = process.env.THREADS_HOME || path.join(os.homedir(), ".threads");
const FILE = path.join(DIR, "chats.json");
const keyOf = (ws) => (ws ? ws.id : "all");
function load() { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return {}; } }
function remember(ws, id) {
  const d = load();
  d[keyOf(ws)] = id;
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + "\n");
  fs.renameSync(tmp, FILE);
}
// The workspace's chat's transcript, if Claude Code still keeps it.
function fileOf(ws) {
  const id = load()[keyOf(ws)];
  if (!id) return null;
  const projects = path.join(os.homedir(), ".claude", "projects");
  let dirs = [];
  try { dirs = fs.readdirSync(projects); } catch {}
  for (const d of dirs) { const f = path.join(projects, d, `${id}.jsonl`); if (fs.existsSync(f)) return { id, file: f }; }
  return null;
}
const sessionOf = (ws) => (fileOf(ws) || {}).id || null;
// When it was last spoken in (ms), or 0 when there's no chat yet.
function lastAt(ws) { const f = fileOf(ws); try { return f ? fs.statSync(f.file).mtimeMs : 0; } catch { return 0; } }
// Every workspace chat's session id -> the workspace's name ("All" for all).
function ids() {
  const names = new Map(WS.load().workspaces.map((w) => [w.id, w.name]));
  const out = new Map();
  for (const [k, id] of Object.entries(load())) out.set(id, k === "all" ? "All" : names.get(k) || "a deleted workspace");
  return out;
}

const clip = (s, n) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const tilde = (p) => (p && p.startsWith(os.homedir()) ? "~" + p.slice(os.homedir().length) : p || "");
const ago = (t) => {
  const d = (Date.now() - t) / 86400000;
  return d < 1 ? "today" : d < 2 ? "yesterday" : d < 30 ? `${Math.floor(d)}d ago` : new Date(t).toISOString().slice(0, 10);
};
const line = (r) => `- ${r.agent} ${r.id} | ${clip(r.title, 90)} | ${tilde(r.cwd) || "no folder"} | ${ago(r.lastActive)}${r.live.length ? " | running" : ""}`;

// What Claude is told. ws: the workspace (or null for all of them); rows: every
// thread; cmd: how to run threads here.
function context({ ws, rows, cmd, max = 200 }) {
  const d = WS.load();
  const count = (w) => rows.filter((r) => r.workspace?.id === w.id).length;
  const mine = (r) => r.origin === "you" || r.live.length;
  const others = d.workspaces.filter((w) => !ws || w.id !== ws.id)
    .map((w) => `- ${w.name} (${count(w)} threads${w.folders?.length ? `; folders: ${w.folders.map(tilde).join(", ")}` : ""})`).join("\n") || "(none)";
  const inWs = ws ? rows.filter((r) => r.workspace?.id === ws.id) : [];
  const loose = rows.filter((r) => !r.workspace && mine(r));
  const how = `Commands (run them with the Bash tool; nothing else is allowed):
  ${cmd} --json --all -n 1000                  every thread, as JSON (add --workspace <name> for one workspace, --search "words" to find)
  ${cmd} ws --json                             the workspaces
  ${cmd} ws new <name> [--folder <dir>]...     make one (threads from those folders join it)
  ${cmd} ws rename <ws> <new name>
  ${cmd} ws rm <ws>                            delete one (its threads just become ungrouped)
  ${cmd} ws folder <ws> <dir> [--remove]       threads from <dir> join <ws> (or stop joining)
  ${cmd} ws add <ws|none> <thread id>...       put threads in <ws>, or keep them out of all
  ${cmd} ws auto <thread id>...                undo add: back to grouping by folder
A thread id is the second field of each thread line below (or "id" in the JSON).`;
  const head = `You're helping someone organize their AI coding conversations ("threads", from Claude Code, Codex, Gemini CLI and other agents) into workspaces, inside the \`threads\` tool. Workspaces group threads by product, client or kind of work. A thread is in one by hand (ws add) or by its folder (ws folder).

Do what they ask: look things up, suggest, and move threads, create, rename or delete workspaces. Say what you'll change before a big change (more than about 20 threads, or deleting a workspace) and wait for a yes. After changing things, say in a line or two what you did. Keep answers short. Don't read or change any other files.

${how}`;
  if (ws) {
    return `${head}

They opened this chat from the workspace "${ws.name}"${ws.folders?.length ? ` (folders: ${ws.folders.map(tilde).join(", ")})` : ""}. It has ${inWs.length} threads${inWs.length > max ? `; the ${max} newest` : ""}:
${inWs.slice(0, max).map(line).join("\n") || "(none yet)"}

Their other workspaces:
${others}

Threads they started that are in no workspace: ${loose.length}${loose.length ? `; the ${Math.min(loose.length, max)} newest:\n${loose.slice(0, max).map(line).join("\n")}` : ""}`;
  }
  return `${head}

They opened this chat from the list of all their threads. Their workspaces:
${others}

Threads they started that are in no workspace: ${loose.length}${loose.length ? `; the ${Math.min(loose.length, max)} newest:\n${loose.slice(0, max).map(line).join("\n")}` : ""}`;
}

module.exports = { context, sessionOf, lastAt, remember, ids, FILE };

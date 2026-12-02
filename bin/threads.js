#!/usr/bin/env node
// threads: every AI coding session on this machine, in one list.
// Live sessions are marked with their memory; closed ones stay as previews
// and reopen in the right folder with Enter. The bottom of the screen shows
// what the selected thread last said (p hides it).
//
//   threads                     interactive list
//   threads --list              print the list
//   threads --json              same, as JSON (the stable interface for other tools)
//     --agent claude,gemini     only these agents (see --agents)
//     --all                     also copies, app and automated runs (hidden by default)
//     --live                    only running sessions
//     --idle 30                 only running sessions untouched for 30+ minutes
//     --search "words"          only threads mentioning every word
//     --workspace Billing       only threads in that workspace ("none": in no workspace)
//     -n 50                     how many closed threads to read per agent (default 300)
//   threads --agents            list the agents threads knows
//   threads connect             let threads read every chat Soba knows (you answer in Soba)
//   threads import <file>       bring chats in through the engine, e.g. claude.ai's or
//                               ChatGPT's "Export data" zip (needs an engine; see README)
//   threads --close <id|pid>…   close running sessions (SIGTERM); previews stay
//
// Workspaces group threads; a thread is in one by hand, or by its folder.
//   threads ws [--json]                     list workspaces
//   threads ws new <name> [--folder <dir>]… create one; threads from those folders join it
//   threads ws rename <ws> <new name>
//   threads ws rm <ws>                      delete it (its threads just become ungrouped)
//   threads ws folder <ws> <dir> [--remove] threads from <dir> join <ws> (or stop joining)
//   threads ws add <ws|none> <thread id>…   put threads in <ws>, or keep them out of all
//   threads ws auto <thread id>…            undo add: back to grouping by folder
//   threads ws sort [--apply] [--no-new]    let Claude sort unsorted threads into workspaces
//                   [--model sonnet] [-n 150] [--json]     (shows the proposal; --apply files it)
//
// Reads each agent's own files only. What it changes: closing a session
// (Ctrl-X then y, or --close), and its own ~/.threads/workspaces.json.

"use strict";
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const core = require("../lib/core");

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const valueOf = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const LIMIT = flag("-n") ? Math.max(1, parseInt(valueOf("-n"), 10) || 300) : 300;
const AGENTS = (valueOf("--agent") || "").split(",").map((s) => s.trim()).filter(Boolean);

if (flag("-h") || flag("--help")) {
  console.log(fs.readFileSync(__filename, "utf8").split("\n").slice(1, 29).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(0);
}
if (flag("--agents")) {
  const { markOf } = require("../lib/marks");
  for (const a of Object.values(core.ADAPTERS)) console.log(`${markOf(a.name)[0]} ${a.name.padEnd(14)} ${a.label}`);
  const seen = new Map();
  for (const ch of core.engine.chats() || []) { const a = ch.agent; if (a && !core.ADAPTERS[a]) seen.set(a, { label: ch.label || a, web: seen.get(a)?.web || !!ch.url }); }
  for (const [a, { label, web }] of seen) console.log(`${markOf(a)[0]} ${a.padEnd(14)} ${label} (from the engine: titles only, ${web ? "opens in the browser" : "can't reopen"})`);
  process.exit(0);
}

let showAll = flag("--all");
const collect = () => {
  try { return core.collect({ agents: AGENTS, limit: LIMIT, all: showAll }); }
  catch (e) { console.error(`threads: ${e.message}`); process.exit(2); }
};

// ---------- formatting ----------
const tidyTitle = (t) => { const s = (t || "").trim(); return s ? s[0].toUpperCase() + s.slice(1) : s; };
const tidy = tidyTitle;
// Plain-text helpers: fit and pad measure characters, so color goes on after.
const chars = (s) => [...(s || "")];
const fit = (s, w) => { const a = chars(s); return a.length > w ? a.slice(0, Math.max(0, w - 1)).join("") + "…" : a.join(""); };
const pad = (s, w) => { const f = fit(s, w); return f + " ".repeat(Math.max(0, w - chars(f).length)); };
const padL = (s, w) => { const f = fit(s, w); return " ".repeat(Math.max(0, w - chars(f).length)) + f; };
function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d`;
  return `${Math.floor(s / 86400 / 30)}mo`;
}
function mb(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}G`;
  return `${Math.round(bytes / 1024 ** 2)}M`;
}
const project = (cwd) => (cwd ? path.basename(cwd) : "?");
function memOf(r) {
  const own = r.live.reduce((a, p) => a + p.rss, 0);
  const kids = r.live.reduce((a, p) => a + p.childRss, 0);
  return { own, kids, text: kids > 0 ? `${mb(own)} +${mb(kids)} kids` : mb(own) };
}
const idleMin = (r) => Math.floor((Date.now() - r.lastActive) / 60000);
const haystack = (r) => `${r.agent} ${r.workspace ? r.workspace.name : ""} ${project(r.cwd)} ${r.cwd} ${r.branch} ${r.title} ${r.lastPrompt} ${r.lastSaid} ${r.id}`.toLowerCase();
const matches = (r, q) => (q || "").toLowerCase().split(/\s+/).filter(Boolean).every((w) => haystack(r).includes(w));

// ---------- workspaces ----------
const WS = core.workspaces;
const wsLabel = (r) => (r.workspace ? r.workspace.name : "");
// Threads for an id, id prefix or pid; includes hidden ones so anything can be filed.
function threadsFor(refs) {
  const rows = core.collect({ agents: AGENTS, limit: 100000, all: true });
  return refs.map((t) => {
    const hits = rows.filter((r) => r.id === t || r.id.startsWith(t) || r.live.some((p) => String(p.pid) === t));
    if (hits.length !== 1) throw new Error(`${t}: ${hits.length ? "matches more than one thread; use more of the id" : "no thread matches"}`);
    return hits[0];
  });
}
const optValues = (f) => args.flatMap((a, i) => (a === f && args[i + 1] ? [args[i + 1]] : []));
const positional = (from) => {
  const outArgs = [];
  for (let i = from; i < args.length; i++) {
    if (["--folder", "--agent", "-n"].includes(args[i])) { i++; continue; }
    if (!args[i].startsWith("-")) outArgs.push(args[i]);
  }
  return outArgs;
};

if (args[0] === "connect") {
  console.log("Asking Soba: answer in the Soba app.");
  try {
    const said = core.engine.connectSoba();
    console.log(said.access === "folder" ? `Connected, for ${said.folder} only.` : "Connected: threads now lists every chat Soba knows.");
    process.exit(0);
  } catch (e) { console.error(`threads connect: ${e.message}`); process.exit(1); }
}

if (args[0] === "import") {
  const file = args[1];
  if (!file) { console.error("threads import <file>: an export zip, or chat files"); process.exit(2); }
  try {
    const got = core.engine.importFile(path.resolve(file));
    const n = got.chats ?? got.count ?? null;
    console.log(`Imported${n != null ? ` ${n} chat${n === 1 ? "" : "s"}` : ""}${got.name ? ` from ${got.name}` : ""}. They're in \`threads\` now.`);
    process.exit(0);
  } catch (e) { console.error(`threads import: ${e.message}`); process.exit(1); }
}

if (args[0] === "ws" || args[0] === "workspace" || args[0] === "workspaces") {
  const [sub, ...rest] = positional(1);
  try {
    if (!sub || sub === "list" || sub === "ls") {
      const d = WS.load();
      const rows = core.collect({ agents: AGENTS, limit: 100000, all: true });
      const counts = new Map();
      for (const r of rows) if (r.workspace) counts.set(r.workspace.id, (counts.get(r.workspace.id) || 0) + 1);
      if (flag("--json")) {
        console.log(JSON.stringify(d.workspaces.map((w) => ({ ...w, threads: counts.get(w.id) || 0 })), null, 2));
      } else if (!d.workspaces.length) {
        console.log("No workspaces yet. Create one: threads ws new <name> [--folder <dir>]");
      } else {
        for (const w of d.workspaces) {
          console.log(`${w.name}  ${counts.get(w.id) || 0} threads`);
          for (const f of w.folders || []) console.log(`    + everything from ${f}`);
        }
        console.log(`\n${rows.filter((r) => !r.workspace).length} threads in no workspace · stored in ${WS.FILE}`);
      }
    } else if (sub === "new" || sub === "create") {
      const w = WS.create(rest.join(" "), { folders: optValues("--folder") });
      console.log(`created ${w.name}${w.folders.length ? `; threads from ${w.folders.join(", ")} join it` : ""}`);
    } else if (sub === "rename") {
      const [ref, ...name] = rest;
      const old = WS.find(WS.load(), ref)?.name || ref;
      const w = WS.rename(ref, name.join(" "));
      console.log(`renamed ${old} to ${w.name}`);
    } else if (sub === "rm" || sub === "delete" || sub === "remove") {
      const w = WS.remove(rest.join(" "));
      console.log(`deleted ${w.name}; its threads are ungrouped, nothing else changed`);
    } else if (sub === "folder") {
      const [ref, dir] = rest;
      if (!ref || !dir) throw new Error("threads ws folder <workspace> <dir> [--remove]");
      const res = flag("--remove") ? WS.removeFolder(ref, dir) : WS.addFolder(ref, dir);
      console.log(flag("--remove") ? `threads from ${res.folder} no longer join ${res.workspace.name}` : `threads from ${res.folder} now join ${res.workspace.name}`);
    } else if (sub === "add" || sub === "move") {
      const [ref, ...ids] = rest;
      if (!ref || !ids.length) throw new Error("threads ws add <workspace|none> <thread id>…");
      const rows = threadsFor(ids);
      const w = WS.assign(rows, ref.toLowerCase() === "none" ? null : ref);
      for (const r of rows) console.log(`${w ? `moved to ${w.name}` : "kept out of every workspace"}: ${r.agent} "${fit(r.title, 60)}"`);
    } else if (sub === "sort") {
      const sorter = require("../lib/sorter");
      const rows = core.collect({ agents: AGENTS, limit: 100000 });
      const job = sorter.suggest(rows, { limit: flag("-n") ? LIMIT : 150, model: valueOf("--model") || "sonnet", allowNew: !flag("--no-new") });
      if (job.count) console.error(`Asking Claude to sort ${job.count} threads…`);
      job.done.then((p) => {
        if (p.empty) return console.log("Nothing to sort: every thread you started is already in a workspace.");
        if (flag("--json")) return console.log(JSON.stringify({ ...p, items: p.items.map((x) => ({ agent: x.row.agent, id: x.row.id, title: x.row.title, workspace: x.workspace, isNew: x.isNew, reason: x.reason })) }, null, 2));
        const groups = new Map();
        for (const x of p.items) { const k = x.workspace || ""; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); }
        for (const [name, xs] of [...groups].sort((a, b) => (a[0] === "") - (b[0] === "") || b[1].length - a[1].length)) {
          const isNew = xs[0].isNew;
          console.log(`\n${name ? `${name}${isNew ? "  (new)" : ""}` : "Not sure (left as they are)"}  ${xs.length}`);
          for (const x of xs.slice(0, name ? 1000 : 8)) console.log(`  ${fit(tidy(x.row.title), 60).padEnd(60)}  ${x.reason ? `· ${x.reason}` : ""}`);
          if (!name && xs.length > 8) console.log(`  … and ${xs.length - 8} more`);
        }
        if (flag("--apply")) {
          const res = sorter.apply(p.items);
          console.log(`\nFiled ${res.moved} threads${res.created.length ? `; created ${res.created.join(", ")}` : ""}. Undo one with: threads ws auto <id>`);
        } else {
          console.log(`\nNothing changed yet. To file these, run: threads ws sort --apply (it asks Claude again), or press o in threads to review and pick.`);
        }
        console.error(`(${p.model}, ${p.seconds}s)`);
      }).catch((e) => { console.error(`threads: ${e.message}`); process.exitCode = 1; });
      return;
    } else if (sub === "auto" || sub === "reset") {
      const rows = threadsFor(rest);
      WS.assign(rows, undefined);
      for (const r of rows) console.log(`back to grouping by folder: ${r.agent} "${fit(r.title, 60)}"`);
    } else {
      throw new Error(`unknown: threads ws ${sub}  (see threads --help)`);
    }
  } catch (e) { console.error(`threads: ${e.message}`); process.exitCode = 2; }
  return;
}

const WS_FILTER = valueOf("--workspace");
function inWorkspace(r, ref) {
  if (!ref) return true;
  if (ref.toLowerCase() === "none") return !r.workspace;
  const w = WS.find(WS.load(), ref);
  if (!w) { console.error(`threads: no workspace "${ref}"`); process.exit(2); }
  return r.workspace?.id === w.id;
}

// ---------- non-interactive ----------
if (flag("--close")) {
  const targets = args.slice(args.indexOf("--close") + 1).filter((a) => !a.startsWith("-"));
  if (!targets.length) { console.error("threads --close <session id, id prefix or pid> …"); process.exit(2); }
  const rows = collect().filter((r) => r.live.length);
  const mine = core.ancestors();
  let failed = 0;
  for (const t of targets) {
    const hits = rows.filter((r) => r.id.startsWith(t) || r.live.some((p) => String(p.pid) === t));
    if (hits.length !== 1) { console.log(`${t}: ${hits.length ? "matches more than one session; use more of the id" : "no running session matches"}`); failed++; continue; }
    const r = hits[0];
    const pids = r.live.map((p) => p.pid);
    if (pids.some((p) => mine.has(p)) && !flag("--force")) { console.log(`${t}: that is the session running this command; not closed (add --force to close it anyway)`); failed++; continue; }
    const done = core.close(r);
    if (done.length < pids.length) failed++;
    const again = core.resumeLine(r);
    console.log(`closed ${r.agent} ${project(r.cwd)} "${r.title.slice(0, 60)}" (pid ${done.join(",") || "none"}, freed ~${memOf(r).text}).${again ? ` Reopen: ${again}` : ""}`);
  }
  process.exitCode = failed ? 1 : 0;
  return;
}

const FRAME = valueOf("--frame"); // dev: print one frame of the interactive screen, e.g. --frame 110x34
if (!FRAME && (flag("--list") || flag("--json") || !process.stdin.isTTY || !process.stdout.isTTY)) {
  let rows = collect();
  const idle = valueOf("--idle");
  if (flag("--live") || idle !== undefined) rows = rows.filter((r) => r.live.length);
  if (idle !== undefined) rows = rows.filter((r) => idleMin(r) >= (parseInt(idle, 10) || 0));
  if (valueOf("--search")) rows = rows.filter((r) => matches(r, valueOf("--search")));
  if (WS_FILTER) rows = rows.filter((r) => inWorkspace(r, WS_FILTER));
  const mine = core.ancestors();
  if (flag("--json")) {
    console.log(JSON.stringify(rows.map((r) => ({
      agent: r.agent, id: r.id, origin: r.origin,
      thread: r.thread || null, app: r.app || null, url: r.url || null,
      workspace: r.workspace ? r.workspace.name : null, workspaceId: r.workspace ? r.workspace.id : null, project: project(r.cwd), cwd: r.cwd, branch: r.branch, title: r.title,
      lastPrompt: r.lastPrompt, lastSaid: r.lastSaid, lastActive: new Date(r.lastActive).toISOString(),
      minutesSinceActive: idleMin(r), file: r.file,
      resume: core.resumeLine(r), resumeArgv: r.resume ? [r.resume.cmd, ...r.resume.args] : null,
      self: r.live.some((p) => mine.has(p.pid)),
      live: r.live.map((p) => ({ pid: p.pid, kind: p.kind, rssBytes: p.rss, childRssBytes: p.childRss })),
    })), null, 2));
  } else {
    const liveRows = rows.filter((r) => r.live.length);
    const total = liveRows.reduce((a, r) => { const m = memOf(r); return a + m.own + m.kids; }, 0);
    console.log(`${liveRows.length} live (${mb(total)} incl. children) · ${rows.length - liveRows.length} closed shown\n`);
    for (const r of rows) {
      const mark = r.live.length ? "●" : "○";
      const self = r.live.some((p) => mine.has(p.pid)) ? " (this session)" : "";
      const mem = r.live.length ? `  [${memOf(r).text}, pid ${r.live.map((p) => p.pid).join(",")}]${self}` : "";
      console.log(`${mark} ${r.agent.padEnd(8)} ${project(r.cwd).padEnd(18).slice(0, 18)} ${ago(r.lastActive).padStart(4)}  ${r.title.slice(0, 70)}${r.origin !== "you" ? ` [${r.origin}]` : ""}${r.workspace ? `  {${r.workspace.name}}` : ""}${mem}`);
      console.log(`    id ${r.id}${r.lastSaid ? `  · ${r.lastSaid.slice(0, 80)}` : ""}`);
    }
  }
  return; // let piped output flush; process.exit() can cut it short
}

// ---------- interactive ----------
// One screen, two panes:
//
//    threads   ⌕ search                                       3 running · 1.0G
//   ─────────────────────┬──────────────────────────────────────────────────
//    WORKSPACES          │  RUNNING
//    › All          50   │  › ● Selected thread          claude  ai   now
//      Billing      22   │        ~/ai · main · running pid 123 · 480M
//      + new name…       │        you     last thing you said
//                        │        claude  last thing it said
//                        │    ● Another thread           codex   billing  3m
//   ─────────────────────┴──────────────────────────────────────────────────
//    key hints for whatever has focus (or a question / status)
//
// Focus is the sidebar, the list, or the search box. Everything you type or
// change shows up where it happens: names in the sidebar, the search in the
// header, the move menu in the list pane.
const out = process.stdout;
const ESC = "\x1b[";
const COLOR = !process.env.NO_COLOR;
const sgr = (on, off) => (s) => (COLOR ? `${ESC}${on}m${s}${ESC}${off}m` : s);
const c = {
  bold: sgr("1", "22"), green: sgr("32", "39"), yellow: sgr("33", "39"),
  faint: sgr("38;5;244", "39"), rule: sgr("38;5;238", "39"),
  key: sgr("38;5;252", "39"), sel: sgr("48;5;236", "49"), accent: sgr("38;5;111", "39"),
};
const { markOf } = require("../lib/marks");
const agentColor = (a) => sgr(markOf(a)[1], "39");
// The list shows each agent as its mark; THREADS_NAMES=1 shows its name.
const NAMES = !!process.env.THREADS_NAMES && process.env.THREADS_NAMES !== "0";
const agentCell = (a, w) => agentColor(a)(NAMES ? pad(a, w) : pad(markOf(a)[0], w));
const tilde = (p) => (p && p.startsWith(require("os").homedir()) ? "~" + p.slice(require("os").homedir().length) : p || "");
const visible = (s) => chars(String(s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")).length;
const padTo = (s, w) => s + " ".repeat(Math.max(0, w - visible(s))); // pad an already-colored string

let W = 100, H = 30;
const measure = () => { if (!FRAME) { W = out.columns || 100; H = out.rows || 30; } };

// Relative within a day, then weekday, then date.
function when(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 86400) return ago(ms);
  const d = new Date(ms);
  if (s < 6 * 86400) return d.toLocaleDateString("en", { weekday: "short" });
  return d.toLocaleDateString("en", { month: "short", day: "numeric" });
}
// Each thread's group is worked out once a day (the list asks on every key).
const MONTH = new Intl.DateTimeFormat("en", { month: "long" });
const groupKept = new WeakMap(); // row -> { day, live, at, b }
function bucket(r) {
  const day = new Date().toDateString();
  const k = groupKept.get(r);
  if (k && k.day === day && k.live === r.live.length > 0 && k.at === r.lastActive) return k.b;
  const b = groupOf(r);
  groupKept.set(r, { day, live: r.live.length > 0, at: r.lastActive, b });
  return b;
}
function groupOf(r) {
  if (r.live.length) return "Running";
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (r.lastActive >= today) return "Today";
  if (r.lastActive >= today - 86400000) return "Yesterday";
  if (r.lastActive >= today - 6 * 86400000) return "This week";
  // Older ones by month: the rest of this one, then each month by name (and
  // its year, once it isn't this year's).
  const d = new Date(r.lastActive);
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth()) return "Earlier this month";
  const month = MONTH.format(d);
  return d.getFullYear() === now.getFullYear() ? month : `${month} ${d.getFullYear()}`;
}

// Shift+↓/↑ (or } and {): to the first thread of the next date section, or
// back to the start of this one, then of the one before.
function jumpSection(dir) {
  if (!view.length) return;
  const at = (i) => bucket(view[i]);
  if (dir > 0) {
    let i = sel;
    while (i < view.length - 1 && at(i) === at(sel)) i++;
    if (at(i) !== at(sel)) sel = i;
  } else {
    let i = sel;
    if (i > 0 && at(i - 1) === at(sel)) { while (i > 0 && at(i - 1) === at(sel)) i--; }
    else if (i > 0) { i--; while (i > 0 && at(i - 1) === at(i)) i--; }
    sel = i;
  }
  status = view[sel] ? `${bucket(view[sel])}` : "";
}

// ---------- state ----------
let rows = [], base = [], view = [], sel = 0, top = 0, query = "", liveOnly = false;
let focus = "list";       // "list" | "side" | "search"
let side = 0;             // selected sidebar entry: 0 is All, then each workspace
let wsList = [];
let status = "";
let confirm = null;       // { text, run }                 a y/n question in the footer
let edit = null;          // { kind: "new"|"rename", value, ws?, then? }   a name typed in the sidebar
let picker = null;        // { row, items, sel, folder }  "move to workspace", in the list pane
let sorting = null;       // { child, count }              Claude is working on a proposal
let review = null;        // { lines, sel, top, p }        Claude's proposal, in the list pane
let mineSet = new Set();

const sideItems = () => [{ id: null, name: "All" }, ...wsList];
const currentWs = () => sideItems()[side]?.id ? sideItems()[side] : null;

function refresh() {
  const keep = sideItems()[side]?.id;
  try { wsList = WS.load().workspaces; } catch (e) { wsList = []; status = e.message; }
  rows = collect();
  const i = sideItems().findIndex((w) => w.id === keep);
  side = i >= 0 ? i : 0;
  applyFilter();
}
function applyFilter() {
  const ws = currentWs();
  base = rows.filter((r) => (!liveOnly || r.live.length) && matches(r, query));
  view = ws ? base.filter((r) => r.workspace?.id === ws.id) : base;
  sel = Math.min(sel, Math.max(0, view.length - 1));
}
function selectSide(i) {
  side = Math.max(0, Math.min(sideItems().length - 1, i));
  sel = 0; top = 0;
  applyFilter();
}

// ---------- sidebar settings ----------
// Remembered between runs in ~/.threads/ui.json:
//   { sidebar: "shown"|"hidden", sidebarWidth: n|null, preview: "shown"|"hidden" }.
const UI_FILE = path.join(path.dirname(WS.FILE), "ui.json");
const SIDE_MIN = 14, SIDE_MAX = 40;
let ui = { sidebar: "shown", sidebarWidth: null, preview: "shown" };
try { ui = { ...ui, ...JSON.parse(fs.readFileSync(UI_FILE, "utf8")) }; } catch {}
function saveUi() {
  if (FRAME) return;
  try { fs.mkdirSync(path.dirname(UI_FILE), { recursive: true }); fs.writeFileSync(UI_FILE, JSON.stringify(ui, null, 2) + "\n"); } catch {}
}
const autoSideW = () => Math.min(28, Math.max(18, ...sideItems().map((w) => chars(w.name).length + 10)));
// ←/→ step through: sidebar focused  ⇄  list with sidebar  ⇄  list without sidebar.
// A window too narrow for both shows the sidebar only while you're in it.
function sideW() {
  const hidden = ui.sidebar === "hidden" || W < 64;
  if (hidden && focus !== "side" && !edit) return 0;
  const want = ui.sidebarWidth || autoSideW();
  return Math.max(SIDE_MIN, Math.min(want, SIDE_MAX, W - 40));
}
function toggleSidebar() {
  ui.sidebar = ui.sidebar === "hidden" ? "shown" : "hidden";
  if (ui.sidebar === "hidden" && focus === "side") focus = "list";
  saveUi();
  status = "";
}
function resizeSidebar(d) {
  if (ui.sidebar === "hidden") { ui.sidebar = "shown"; }
  ui.sidebarWidth = Math.max(SIDE_MIN, Math.min(SIDE_MAX, (ui.sidebarWidth || autoSideW()) + d));
  saveUi();
}

// ---------- drawing ----------

function sidebar(h) {
  const SW = sideW();
  const lines = [` ${c.faint("WORKSPACES")}`, ""];
  const counts = new Map();
  for (const r of base) if (r.workspace) counts.set(r.workspace.id, (counts.get(r.workspace.id) || 0) + 1);
  sideItems().forEach((w, i) => {
    const n = String(w.id ? counts.get(w.id) || 0 : base.length);
    if (edit?.kind === "rename" && edit.ws.id === w.id) { lines.push(editCell(SW)); return; }
    const on = i === side;
    const name = fit(w.name, Math.max(3, SW - 7 - n.length));
    const text = ` ${on ? "›" : " "} ${pad(name, SW - 6 - n.length)}${n} `;
    if (on && focus === "side") lines.push(c.sel(c.bold(text)));
    else if (on) lines.push(c.bold(` › ${pad(name, SW - 6 - n.length)}`) + c.faint(n) + " ");
    else lines.push(` ${"  "}${pad(name, SW - 6 - n.length)}${c.faint(n)} `);
  });
  if (edit?.kind === "new") lines.push(editCell(SW));
  lines.push("");
  if (!edit) lines.push(c.faint(fit(SW >= 18 ? " n  new workspace" : " n  new", SW)));
  while (lines.length < h) lines.push("");
  return lines.slice(0, h).map((l) => padTo(l, SW));
}
function editCell(SW) {
  const v = fit(edit.value, Math.max(3, SW - 6));
  return c.sel(` + ${v}${c.accent("▏")}${" ".repeat(Math.max(0, SW - 4 - chars(v).length))}`);
}

// One thread: marker, title, then agent, project, time and memory columns.
function rowCells(r, selected, RW) {
  const showProject = RW >= 70, showMem = rows.some((x) => x.live.length);
  const agentW = NAMES ? 8 : 2, projW = showProject ? 14 : 0, timeW = 5, memW = showMem ? 7 : 0;
  const right = agentW + projW + timeW + memW;
  const titleW = Math.max(8, RW - 5 - 2 - right - 1);
  const live = r.live.length > 0;
  const self = live && r.live.some((p) => mineSet.has(p.pid));
  const tag = self ? " this session " : r.origin !== "you" ? ` ${r.origin} ` : "";
  const title = pad(tidyTitle(r.title), titleW - chars(tag).length);
  const cursor = selected && focus !== "side" ? c.bold("›") : " ";
  const line = [
    `  ${cursor} ${live ? c.green("●") : " "}`,
    " ", selected ? c.bold(title) : title, c.faint(tag), "  ",
    agentCell(r.agent, agentW),
    showProject ? c.faint(pad(project(r.cwd), projW)) : "",
    c.faint(padL(when(r.lastActive), timeW)),
    showMem ? (live ? c.yellow(padL(mb(memOf(r).own + memOf(r).kids), memW)) : " ".repeat(memW)) : "",
  ].join("");
  return selected && focus !== "side" ? c.sel(padTo(line, RW)) : line;
}

// The selected thread, opened up under its row.
function metaOf(r) {
  const ws = r.workspace ? `in ${r.workspace.name}${r.workspace.how === "folder" ? " (by folder)" : ""}` : "";
  const state = r.live.length ? `running${r.app ? ` in ${r.app}` : ""} · pid ${r.live.map((p) => p.pid).join(",")} · ${memOf(r).text}`
    : r.resume ? "enter to reopen" : r.url ? "enter to open in the browser" : r.from ? `open it in ${r.from}` : `${r.agent} can't reopen this`;
  return [tilde(r.cwd) || "?", r.branch !== "HEAD" && r.branch, ws, r.origin !== "you" && ORIGIN[r.origin], state].filter(Boolean).join(" · ");
}
// Under the selected thread: where it is and what it's doing, one line. What
// was said is the preview's (p) and the reader's (v), not the list's.
function expanded(r, RW) {
  const ind = "        ";
  return [ind + c.faint(fit(metaOf(r), RW - ind.length - 1))];
}
const ORIGIN = { copy: "copied from another agent", app: "started by an app", automated: "automated run" };

// ---------- the preview: what the selected thread last said ----------
// Below the list, the selected thread's last few turns, so many can be read
// without opening any. Moving draws the list at once; the words are read a
// moment after the selection stops (PREVIEW_MS), so holding ↑/↓ never stutters.
const PREVIEW_MS = 60, PREVIEW_TURNS = 10;
const previews = new Map(); // thread key -> turns
const previewKey = (r) => `${r.agent}:${r.id}:${r.lastActive}`;
let previewTimer = null;
function previewOn() {
  return ui.preview !== "hidden" && !review && !picker && !reader && focus !== "side" && H >= 18 && view.length > 0;
}
function turnsFor(r) {
  const k = previewKey(r);
  if (previews.has(k)) return previews.get(k);
  if (FRAME) { previews.set(k, core.messages(r, PREVIEW_TURNS)); return previews.get(k); }
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    previews.set(k, core.messages(r, PREVIEW_TURNS));
    if (previews.size > 300) previews.delete(previews.keys().next().value);
    if (view[sel] === r) draw();
  }, PREVIEW_MS);
  return null; // not read yet
}
// Words in lines of w, at most max of them; the last ends "…" if there was more.
function wrap(text, w, max) {
  // A word longer than a line (a URL, a path) is broken across lines, not cut.
  const words = String(text).split(" ").flatMap((wd) => {
    const a = chars(wd);
    if (a.length <= w) return [wd];
    const parts = [];
    for (let i = 0; i < a.length; i += w) parts.push(a.slice(i, i + w).join(""));
    return parts;
  }), lines = [];
  let line = "";
  for (const word of words) {
    if (!line) line = word;
    else if (chars(line).length + 1 + chars(word).length <= w) line += " " + word;
    else { lines.push(line); line = word; if (lines.length === max) break; }
  }
  if (lines.length < max && line) lines.push(line);
  else if (lines.length === max) lines[max - 1] = fit(lines[max - 1] + " " + "x".repeat(w), w); // force the …
  return lines.map((l) => fit(l, w));
}
function previewPane(h, RW) {
  const r = view[sel];
  const lines = [" " + c.faint(fit(metaOf(r), RW - 2))];
  const turns = turnsFor(r);
  const labelW = 10, w = Math.max(10, RW - labelW - 3);
  if (turns === null) lines.push("");
  else if (!turns.length) {
    lines.push(" " + c.faint(core.ADAPTERS[r.agent] ? "Nothing said yet." : `No preview: threads can't read ${r.from || r.agent} chats itself.`));
  } else {
    // Newest at the bottom; as many whole turns as fit, up to 4 lines each, the
    // newest as long as there's room for (v reads them all in full).
    const blocks = turns.map((t, ti) => {
      const label = t.who === "you" ? c.faint(pad("you", labelW)) : agentColor(r.agent)(pad(`${markOf(r.agent)[0]} ${r.agent}`, labelW));
      const text = t.text.replace(/\*\*/g, "");
      // The newest in full, line by line as written (lists stay lists), as far
      // as the pane goes; earlier ones run together, up to 4 lines.
      let lines;
      if (ti === turns.length - 1) {
        const all = [];
        for (const para of text.split("\n")) if (para.trim()) all.push(...wrap(para.trim().replace(/\s+/g, " "), w, Infinity));
        const room = Math.max(4, h - 1);
        lines = all.slice(0, room);
        if (all.length > room) lines[room - 1] = fit(lines[room - 1], w - 18) + c.faint("  v reads it all");
      } else lines = wrap(text.replace(/\s+/g, " "), w, 4);
      return lines.map((l, i) => ` ${i ? " ".repeat(labelW) : label} ${l}`);
    });
    const room = h - 1, shown = [];
    for (let i = blocks.length - 1; i >= 0 && shown.length + blocks[i].length <= room; i--) shown.unshift(...blocks[i]);
    // Room left over: the start of the turn before, cut with "…".
    const before = blocks[blocks.length - 1 - countWhole(blocks, room)];
    const left = room - shown.length;
    if (before && left > 0) {
      const part = before.slice(0, left);
      if (part.length < before.length) part[part.length - 1] = fit(part[part.length - 1] + " …", RW - 1).replace(/ …$/, "…");
      shown.unshift(...part);
    }
    lines.push(...shown);
  }
  while (lines.length < h) lines.push("");
  return lines.slice(0, h);
}
// How many whole turns, from the newest, fit in room lines.
function countWhole(blocks, room) {
  let n = 0, used = 0;
  for (let i = blocks.length - 1; i >= 0 && used + blocks[i].length <= room; i--) { used += blocks[i].length; n++; }
  return n;
}
// ---------- the reader: a thread's turns in full ----------
// v on a thread: its last READ_TURNS turns, every word, paragraphs kept, opening
// at the end. ↑↓ scroll, space / PgDn a page, g G the start and end, enter
// reopens it, esc (or v, q, ←) goes back to the list.
const READ_TURNS = 40;
let reader = null; // { row, turns, top, lines: { w, list } }
let chatLine = null; // { key, at, last }: the workspace chat line's lookup
function openReader(r) {
  const turns = core.messages(r, READ_TURNS);
  if (!turns.length) { status = core.ADAPTERS[r.agent] ? "Nothing said in this one yet." : `threads can't read ${r.from || r.agent} chats itself.`; return draw(); }
  reader = { row: r, turns, top: Infinity, lines: null };
  draw();
}
function readerLines(w) {
  const rd = reader;
  if (rd.lines && rd.lines.w === w) return rd.lines.list;
  const list = [];
  const textW = Math.max(20, w - 4);
  for (const t of rd.turns) {
    list.push(t.who === "you" ? "  " + c.bold("you") : "  " + agentColor(rd.row.agent)(`${markOf(rd.row.agent)[0]} ${rd.row.agent}`));
    for (const para of t.text.replace(/\*\*/g, "").split("\n")) {
      if (!para.trim()) { list.push(""); continue; }
      const indent = (para.match(/^\s*/) || [""])[0].length;
      for (const l of wrap(para.trim(), textW - indent, Infinity)) list.push("    " + " ".repeat(indent) + l);
    }
    list.push("");
  }
  rd.lines = { w, list };
  return list;
}
function readerPane(h, RW) {
  const rd = reader, r = rd.row;
  const head = [`  ${c.bold(fit(tidyTitle(r.title), RW - 4))}`, `  ${c.faint(fit(metaOf(r), RW - 4))}`, c.rule("─".repeat(RW))];
  const body = readerLines(RW), bh = Math.max(1, h - head.length);
  rd.top = Math.max(0, Math.min(rd.top, body.length - bh));
  const shown = body.slice(rd.top, rd.top + bh);
  if (rd.top + bh < body.length) shown[bh - 1] = c.faint(`  ↓ ${body.length - rd.top - bh} more lines`);
  if (rd.top > 0) shown[0] = c.faint(`  ↑ ${rd.top} lines above${rd.turns.length >= READ_TURNS ? ` · the last ${READ_TURNS} turns` : ""}`);
  while (shown.length < bh) shown.push("");
  return [...head, ...shown];
}
function readerKey(k) {
  const rd = reader, page = Math.max(1, H - 9);
  if (k === "\x1b" || k === "v" || k === "q" || k === LEFT) { reader = null; return draw(); }
  if (k === "\r") { const r = rd.row; reader = null; return resume(r); }
  if (UP.includes(k)) rd.top = Math.max(0, rd.top - 1);
  else if (DOWN.includes(k)) rd.top += 1;
  else if (k === " " || k === `${ESC}6~` || NEXT_DATE.includes(k)) rd.top += page;
  else if (k === "b" || k === `${ESC}5~` || PREV_DATE.includes(k)) rd.top = Math.max(0, rd.top - page);
  else if (k === "g" || k === `${ESC}H`) rd.top = 0;
  else if (k === "G" || k === `${ESC}F`) rd.top = Infinity;
  draw();
}

function togglePreview() {
  ui.preview = ui.preview === "hidden" ? "shown" : "hidden";
  saveUi();
  status = ui.preview === "hidden" ? "Preview hidden: p shows it." : "";
}

// ---------- sorting with Claude ----------
const sorter = require("../lib/sorter");

// In All: sort every unsorted thread. In a workspace: find the ones for it.
function startSort() {
  if (sorting) return;
  const ws = currentWs();
  const job = ws ? sorter.suggest(rows, { limit: 300, into: ws.name }) : sorter.suggest(rows, { limit: 150 });
  if (!job.count) { status = "Nothing to sort: every thread you started is already in a workspace."; return draw(); }
  sorting = { cancel: job.cancel, count: job.count, started: Date.now(), into: ws ? ws.name : null };
  status = "";
  const tick = setInterval(() => { if (sorting) draw(); }, 1000);
  job.done.then((p) => {
    const into = sorting && sorting.into;
    sorting = null; clearInterval(tick);
    if (into && !p.items.length) { status = `Claude found nothing that clearly belongs in ${into}.`; return draw(); }
    openReview(p);
  }).catch((e) => {
    sorting = null; clearInterval(tick);
    status = e.message === "cancelled" ? "Sorting cancelled." : e.message;
    draw();
  });
  draw();
}

// The proposal as selectable lines: a heading per workspace, then its threads.
// Everything Claude was sure about starts ticked; "not sure" is shown but can't be ticked.
function openReview(p) {
  const groups = new Map();
  for (const x of p.items) { const k = x.workspace || ""; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(x); }
  const lines = [];
  for (const [name, xs] of [...groups].sort((a, b) => (a[0] === "") - (b[0] === "") || b[1].length - a[1].length)) {
    const head = { head: true, name, isNew: xs[0].isNew, items: xs };
    lines.push(head);
    for (const x of xs) { x.on = !!name; lines.push({ item: x, group: head }); }
  }
  review = { lines, sel: 0, top: 0, p };
  focus = "list";
  draw();
}

function reviewPane(h, RW) {
  const r = review, chosen = r.p.items.filter((x) => x.on).length;
  const out = ["", `  ${c.bold(r.p.into ? `Threads for ${r.p.into}` : "Claude's suggestions")}  ${c.faint(`· ${chosen} of ${r.p.items.length} threads ticked · ${r.p.model}, ${r.p.seconds}s`)}`, ""];
  const body = r.lines.map((l, i) => {
    const on = i === r.sel;
    let text;
    if (l.head) {
      const n = l.items.filter((x) => x.on).length;
      const box = l.name ? (n === l.items.length ? c.green("[x]") : n ? c.yellow("[-]") : c.faint("[ ]")) : "   ";
      const title = l.name ? `${c.bold(l.name)}${l.isNew ? c.accent("  new workspace") : ""}` : c.faint("Not sure · left where they are");
      text = `  ${on ? "›" : " "} ${box} ${title}  ${c.faint(String(l.items.length))}`;
    } else {
      const x = l.item;
      const box = l.group.name ? (x.on ? c.green("[x]") : c.faint("[ ]")) : "   ";
      const reasonW = Math.min(36, Math.floor(RW / 3));
      const titleW = RW - 14 - reasonW;
      text = `  ${on ? "›" : " "}     ${box} ${pad(tidyTitle(x.row.title), titleW)}  ${c.faint(fit(x.reason, reasonW))}`;
    }
    return on ? c.sel(padTo(text, RW)) : text;
  });
  const bodyH = h - out.length;
  if (r.sel < r.top) r.top = r.sel;
  if (r.sel >= r.top + bodyH) r.top = r.sel - bodyH + 1;
  out.push(...body.slice(r.top, r.top + bodyH));
  if (r.top + bodyH < body.length) out[h - 1] = c.faint(`  ↓ ${body.length - r.top - bodyH} more`);
  while (out.length < h) out.push("");
  return out.slice(0, h);
}

function reviewKey(k) {
  const r = review, l = r.lines[r.sel];
  if (k === "\x1b" || k === "q") { review = null; status = "Discarded Claude's suggestions; nothing changed."; return draw(); }
  if (UP.includes(k)) r.sel = Math.max(0, r.sel - 1);
  else if (DOWN.includes(k)) r.sel = Math.min(r.lines.length - 1, r.sel + 1);
  else if (k === `${ESC}5~`) r.sel = Math.max(0, r.sel - 10);
  else if (k === `${ESC}6~`) r.sel = Math.min(r.lines.length - 1, r.sel + 10);
  else if (k === " " || k === "x") {
    if (l.head && l.name) { const all = l.items.every((x) => x.on); for (const x of l.items) x.on = !all; }
    else if (l.item && l.group.name) l.item.on = !l.item.on;
  } else if (k === "\r") {
    const picked = r.p.items.filter((x) => x.on);
    review = null;
    if (!picked.length) { status = "Nothing ticked; nothing changed."; return draw(); }
    return act(() => {
      const res = sorter.apply(picked);
      status = `Filed ${res.moved} thread${res.moved === 1 ? "" : "s"}${res.created.length ? `, created ${res.created.join(", ")}` : ""}.`;
    });
  }
  draw();
}

function listPane(h, RW) {
  if (reader) return readerPane(h, RW);
  if (review) return reviewPane(h, RW);
  if (picker) return pickerPane(h, RW);
  const all = [];
  // The workspace's own chat with Claude, on top (c). Looked up when the view changes, not per key.
  if (!query) {
    const ws = currentWs(), key = ws ? ws.id : "all";
    if (!chatLine || chatLine.key !== key || Date.now() - chatLine.at > 5000) {
      let at = 0;
      try { at = require("../lib/chat").lastAt(ws); } catch {}
      chatLine = { key, at: Date.now(), last: at };
    }
    const about = ws ? ws.name : "your workspaces";
    all.push({ text: `  ${c.key("c")}  ${c.accent(`Chat about ${about}`)}  ${c.faint(chatLine.last ? `· last talked ${ago(chatLine.last)} ago` : "· Claude knows what's in it and can move things around")}` });
    all.push({ text: "" });
  }
  let last = null;
  const count = new Map();
  for (const r of view) { const b = bucket(r); count.set(b, (count.get(b) || 0) + 1); }
  view.forEach((r, i) => {
    const b = bucket(r);
    if (b !== last) {
      if (last !== null) all.push({ text: "" });
      all.push({ text: `  ${c.faint(b.toUpperCase())} ${c.rule(String(count.get(b)))}`, head: true });
      last = b;
    }
    all.push({ make: () => rowCells(r, i === sel, RW), row: i }); // drawn only if on screen
    if (i === sel && focus !== "side" && !previewOn()) for (const l of expanded(r, RW)) all.push({ text: l, row: i, sub: true });
  });
  if (!view.length) {
    const ws = currentWs();
    all.push({ text: c.faint(query ? `  Nothing matches “${query}”${ws ? ` in ${ws.name}` : ""}.`
      : ws ? `  ${ws.name} is empty.` : "  No threads found.") });
    if (!query && ws) {
      all.push({ text: "" });
      all.push({ text: `  ${c.key("o")}  ${c.accent("Add threads with Claude")}  ${c.faint("· it suggests the ones that belong here; you tick them first")}` });
      all.push({ text: `  ${c.faint("or select a thread in All and press m to move it here")}` });
    }
  }
  // Keep the selected row and its details in view, with its section heading if it opens one.
  const first = all.findIndex((l) => l.row === sel);
  if (first >= 0) {
    let lastLine = first;
    while (all[lastLine + 1]?.sub) lastLine++;
    const want = all[first - 1]?.head ? first - 1 : first;
    if (want < top) top = want;
    if (lastLine >= top + h) top = lastLine - h + 1;
  }
  top = Math.max(0, Math.min(top, Math.max(0, all.length - h)));
  const lines = all.slice(top, top + h).map((l) => (l.make ? l.make() : l.text));
  if (top + h < all.length) lines[h - 1] = c.faint(`  ↓ ${view.length - 1 - Math.max(...all.slice(0, top + h).filter((l) => l.row !== undefined).map((l) => l.row))} more`);
  while (lines.length < h) lines.push("");
  return lines;
}

function pickerPane(h, RW) {
  const p = picker, r = p.row;
  const lines = ["", `  Move ${c.bold("“" + fit(tidyTitle(r.title), RW - 16) + "”")} to:`, ""];
  p.items.forEach((it, i) => {
    const here = it.ref && it.ref !== "new" && it.ref !== "out" && r.workspace?.id === it.ref;
    const label = it.label + (here ? "   (here now)" : "");
    const text = `   ${i === p.sel ? "›" : " "} ${label}`;
    lines.push(i === p.sel ? c.sel(c.bold(padTo(text, RW))) : it.ref === "new" || it.ref === "out" ? c.faint(text) : text);
  });
  lines.push("");
  const target = p.items[p.sel]?.ref;
  if (r.cwd && target !== "out") {
    lines.push(`   ${p.folder ? c.green("[x]") : c.faint("[ ]")} also every other thread from ${tilde(r.cwd)} ${c.faint("· tab")}`);
  }
  while (lines.length < h) lines.push("");
  return lines.slice(0, h);
}

function hintsFor(pairs) {
  const shown = [];
  let used = 1;
  for (const [k, w] of pairs) {
    const n = chars(`${k} ${w}`).length + (shown.length ? 3 : 0);
    if (used + n > W - 1) break;
    shown.push(`${c.key(k)} ${c.faint(w)}`); used += n;
  }
  return " " + shown.join(c.faint("   "));
}
function footer() {
  if (confirm) return ` ${c.yellow(confirm.text)}`;
  if (edit) return hintsFor([["type", edit.kind === "new" ? "a name for the workspace" : "the new name"], ["enter", "save"], ["esc", "cancel"]]);
  if (picker) return hintsFor([["↑↓", "choose"], ["enter", "move"], ["tab", "whole folder"], ["esc", "cancel"]]);
  if (reader) return hintsFor([["↑↓", "scroll"], ["esc", "back"], ["space b", "page"], ["g G", "start / end"], ["enter", "reopen it"]]);
  if (review) return hintsFor([["↑↓", "move"], ["space", "tick / untick (a heading does its group)"], ["enter", "file the ticked ones"], ["esc", "discard"]]);
  if (sorting) return ` ${c.accent("●")} ${c.faint(`${sorting.into ? `Claude is finding threads for ${sorting.into} among ${sorting.count}` : `Claude is sorting ${sorting.count} threads`}… ${Math.round((Date.now() - sorting.started) / 1000)}s`)}   ${c.key("c")} ${c.faint("cancel")}`;
  if (status) return ` ${c.yellow(status)}`;
  if (focus === "search") return hintsFor([["type", "to filter"], ["enter", "go to results"], ["esc", "clear search"]]);
  if (focus === "side") {
    const ws = currentWs();
    return hintsFor([["↑↓", "choose workspace"], ["→", "its threads"], ["n", "new"], ["c", ws ? `chat about ${fit(ws.name, 16)}` : "chat about workspaces"], ...(ws ? [["o", "add threads with Claude"], ["r", "rename"], ["d", "delete"]] : []),
      ["[ ]", "narrower / wider"], ["q", "quit"]]);
  }
  return hintsFor([["↑↓", "move"], [DATE_KEYS, "by date"], ["enter", "open"], ["v", "read it all"], ["/", "search"], ["p", ui.preview === "hidden" ? "preview" : "hide preview"], ["m", "move to workspace"], ["c", currentWs() ? `chat about ${fit(currentWs().name, 16)}` : "chat about workspaces"], ["o", currentWs() ? "add threads with Claude" : "sort with Claude"], ["n", "new workspace"],
    ...(W < 64 ? [["←", "workspaces"]] : ui.sidebar === "hidden" ? [["←", "show workspaces"]] : [["←", "workspaces"], ["→", "hide them"]]),
    ["q", "quit"], ["x", "close"], ["l", liveOnly ? "show all" : "running only"],
    ["a", showAll ? "hide copies" : "show copies"]]);
}

function draw() {
  measure();
  const SW = sideW(), RW = W - SW - (SW ? 1 : 0) - 1;

  // Header: name, search box, totals.
  const liveRows = rows.filter((r) => r.live.length);
  const total = liveRows.reduce((a, r) => { const m = memOf(r); return a + m.own + m.kids; }, 0);
  const stats = `${liveRows.length ? `${liveRows.length} running · ${mb(total)}` : "nothing running"}  ·  ${rows.length - liveRows.length} closed`
    + (liveOnly ? "  ·  running only" : "") + (showAll ? "  ·  incl. copies" : "");
  const searching = focus === "search";
  const box = query || searching
    ? `${c.faint("⌕")} ${query}${searching ? c.accent("▏") : ""}${query ? c.faint(`  ${view.length} found`) : ""}`
    : c.faint("⌕ / to search");
  const ws = currentWs();
  const where = SW ? "" : ` ${c.faint("·")} ${ws ? c.accent(ws.name) : c.faint("All")}`;
  const headLeft = ` ${c.bold("threads")}${where}${SW ? " ".repeat(Math.max(2, SW - 8)) : "   "}${box}`;
  const head = headLeft + " ".repeat(Math.max(2, W - 1 - visible(headLeft) - chars(stats).length)) + c.faint(stats);

  const bodyH = Math.max(3, H - 4);
  const left = SW ? sidebar(bodyH) : [];
  let right;
  if (previewOn()) {
    const ph = Math.min(16, Math.max(7, Math.floor(bodyH * 0.42)));
    right = [...listPane(bodyH - ph - 1, RW), c.rule("─".repeat(RW)), ...previewPane(ph, RW)];
  } else right = listPane(bodyH, RW);
  const lines = [head, c.rule(SW ? "─".repeat(SW) + "┬" + "─".repeat(W - SW - 2) : "─".repeat(W - 1))];
  for (let i = 0; i < bodyH; i++) lines.push(SW ? `${left[i]}${c.rule("│")}${right[i]}` : right[i]);
  lines.push(c.rule(SW ? "─".repeat(SW) + "┴" + "─".repeat(W - SW - 2) : "─".repeat(W - 1)));
  lines.push(footer());

  const frame = lines.slice(0, H).map((l) => l + (COLOR ? `${ESC}K` : "")).join("\n");
  out.write(FRAME ? frame + "\n" : `${ESC}H${frame}`);
}

function enterScreen() { out.write(`${ESC}?1049h${ESC}?25l${ESC}2J`); process.stdin.setRawMode(true); process.stdin.resume(); }
function leaveScreen() { out.write(`${ESC}?25h${ESC}?1049l`); try { process.stdin.setRawMode(false); } catch {} process.stdin.pause(); }

// ---------- actions ----------
function act(fn) { try { fn(); } catch (e) { status = e.message; } refresh(); draw(); }

// c: a Claude Code chat about the workspace on view (or all of them), which can
// move threads around with threads' own commands (lib/chat.js).
function chatAbout() {
  const ws = currentWs();
  // How Claude runs threads: by name when that's this program, else by path.
  let cmd = `${process.execPath} ${__filename}`;
  try {
    const onPath = require("child_process").execFileSync("sh", ["-c", "command -v threads"], { encoding: "utf8" }).trim();
    if (onPath && fs.realpathSync(onPath) === fs.realpathSync(__filename)) cmd = "threads";
  } catch {}
  const chat = require("../lib/chat");
  // Told again each time what's in it now, so a chat picked up days later is current.
  const system = chat.context({ ws, rows, cmd });
  // The workspace's own chat: carried on (in the folder it began in) if it has
  // one, else started in a folder named for the workspace, and remembered.
  const had = chat.sessionOf(ws);
  const again = !!had;
  let id, cwd;
  if (had) ({ id, cwd } = had);
  else { id = require("crypto").randomUUID(); cwd = chat.folderFor(ws); chat.remember(ws, id, cwd); }
  const name = ws ? `Workspace: ${ws.name}` : "All workspaces";
  leaveScreen();
  process.stdin.removeListener("data", onKey);
  console.log(`${again ? "Back in" : "Starting"} the chat about ${ws ? `the ${ws.name} workspace` : "all your threads"}. Quit it (/exit or Ctrl-D) to come back.\n`);
  const res = spawnSync("claude", [...(again ? ["--resume", id] : ["--session-id", id, "--name", name]),
    "--append-system-prompt", system, "--allowedTools", `Bash(${cmd}:*)`], { cwd, stdio: "inherit" });
  enterScreen();
  process.stdin.on("data", onKey);
  status = res.error ? `Couldn't start claude: ${res.error.message}` : "Back from the chat.";
  chatLine = null;
  wsList = WS.load().workspaces;
  refresh();
  draw();
}

function resume(r) {
  if (r.live.length) { status = `Already running (pid ${r.live[0].pid}). Switch to its window, or press x to close it.`; return draw(); }
  if (!r.resume && r.url) {
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    const res = spawnSync(opener, [r.url], { stdio: "ignore" });
    status = res.error || res.status ? `Couldn't open ${r.url}` : `Opened “${fit(tidyTitle(r.title), 50)}” in your browser.`;
    return draw();
  }
  if (!r.resume) { status = r.from ? `Open this one in ${r.from}; threads can't reopen it from here.` : `${r.agent} can't reopen this one from here.`; return draw(); }
  const cwd = r.resume.cwd && fs.existsSync(r.resume.cwd) ? r.resume.cwd : null;
  if (!cwd) { status = `Its folder is gone: ${r.resume.cwd || "unknown"}`; return draw(); }
  leaveScreen();
  process.stdin.removeListener("data", onKey);
  console.log(core.resumeLine(r));
  const res = spawnSync(r.resume.cmd, r.resume.args, { cwd, stdio: "inherit" });
  // Back to the list when the chat ends; q from there quits to the shell.
  enterScreen();
  process.stdin.on("data", onKey);
  status = res.error ? `Couldn't start ${r.resume.cmd}: ${res.error.message}` : `Back from “${fit(tidyTitle(r.title), 50)}”.`;
  refresh();
  draw();
}

function closeLive(r) {
  if (!r.live.length) { status = "That one isn't running."; return draw(); }
  const pids = r.live.map((p) => p.pid);
  const warnSelf = pids.some((p) => mineSet.has(p)) ? " This is the session that started threads." : "";
  confirm = {
    text: `Close “${fit(tidyTitle(r.title), 40)}” (${r.agent}, ${memOf(r).text})? The conversation stays.${warnSelf}  y / n`,
    run: () => {
      const done = core.close(r);
      status = done.length ? `Closed pid ${done.join(",")}.` : "It had already stopped.";
      setTimeout(() => { refresh(); draw(); }, 800);
    },
  };
  draw();
}

function openPicker(r) {
  const items = wsList.map((w) => ({ label: w.name, ref: w.id }));
  items.push({ label: "+ New workspace…", ref: "new" });
  if (r.workspace) items.push({ label: `− Remove from ${r.workspace.name}`, ref: "out" });
  const start = items.findIndex((it) => it.ref !== "new" && it.ref !== "out" && it.ref !== r.workspace?.id);
  picker = { row: r, items, sel: start >= 0 ? start : 0, folder: false };
  draw();
}
function moveTo(r, wsId, folder) {
  const w = WS.assign([r], wsId);
  if (folder && w && r.cwd) WS.addFolder(w.id, r.cwd);
  status = w ? `Moved to ${w.name}${folder && r.cwd ? `, with everything from ${tilde(r.cwd)}` : ""}.` : `Removed from ${r.workspace.name}.`;
}

function startNew(then) { focus = focus === "search" ? "list" : focus; edit = { kind: "new", value: "", then }; draw(); }
function saveEdit() {
  const e = edit;
  edit = null;
  if (!e.value.trim()) return draw();
  act(() => {
    if (e.kind === "rename") { WS.rename(e.ws.id, e.value.trim()); status = `Renamed to ${e.value.trim()}.`; return; }
    const w = WS.create(e.value.trim());
    if (e.then) { moveTo(e.then.row, w.id, e.then.folder); return; }
    status = `Created ${w.name}. Select a thread in All and press m to move it here.`;
    wsList = WS.load().workspaces;
    side = sideItems().findIndex((x) => x.id === w.id);
    focus = "side";
  });
}
function deleteWorkspace() {
  const w = currentWs(); if (!w) return;
  confirm = { text: `Delete workspace “${w.name}”? Its threads just leave it; no conversation is touched.  y / n`,
    run: () => act(() => { WS.remove(w.id); side = 0; status = `Deleted ${w.name}.`; }) };
  draw();
}

// ---------- keys ----------
const UP = [`${ESC}A`, "\x10", "k"], DOWN = [`${ESC}B`, "\x0e", "j"];
// Apple's Terminal keeps Shift+↑/↓ to itself unless a profile sends them, so
// it's told about { and } instead.
const DATE_KEYS = process.env.TERM_PROGRAM === "Apple_Terminal" ? "{ }" : "⇧↑↓";
// Shift+↑/↓ as terminals send them (xterm's, then rxvt's), and } {.
const NEXT_DATE = [`${ESC}1;2B`, `${ESC}b`, "}"], PREV_DATE = [`${ESC}1;2A`, `${ESC}a`, "{"];
const LEFT = `${ESC}D`, RIGHT = `${ESC}C`;

// One read can hold several keys (fast typing, a paste, a script). Split it into
// escape sequences, single control keys and runs of text. In a chunk that has
// text in it, line breaks are a paste, not Enter: they become spaces, so pasting
// can never open a chat.
function keysOf(s) {
  const pasted = s.length > 1 && /[^\x00-\x1f\x7f]/.test(s.replace(/\x1b(\[[0-9;]*[A-Za-z~]|O[A-Za-z])/g, ""));
  if (pasted) s = s.replace(/\r\n|\r|\n/g, " ");
  const keys = [];
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    const esc = rest.match(/^\x1b(\[[0-9;]*[A-Za-z~]|O[A-Za-z])/);
    let tok;
    if (esc) tok = esc[0];
    else if (s[i] < " " || s[i] === "\x7f") tok = s[i];
    else tok = rest.match(/^[^\x00-\x1f\x7f]+/)[0];
    // Text typed into the list or sidebar is commands, one letter each.
    if (!esc && tok.length > 1 && tok >= " " && !edit && focus !== "search") { keys.push(...chars(tok)); i += tok.length; continue; }
    keys.push(tok);
    i += tok.length;
  }
  return keys;
}
function onKey(buf) { for (const k of keysOf(buf.toString("utf8"))) handleKey(k); }
const isText = (k) => !k.startsWith("\x1b") && [...k].every((ch) => ch >= " " && ch !== "\x7f");
function quit() { sorting?.cancel(); leaveScreen(); process.exit(0); }

function handleKey(k) {
  if (k === "\x03") return quit();
  if (edit) {
    if (k === "\x1b") { edit = null; return draw(); }
    if (k === "\r") return saveEdit();
    if (k === "\x7f" || k === "\b") edit.value = edit.value.slice(0, -1);
    else if (k === "\x15") edit.value = "";
    else if (isText(k)) edit.value += k;
    return draw();
  }
  if (reader) return readerKey(k);
  if (review) return reviewKey(k);
  if (sorting && k === "c") { sorting.cancel(); return; }
  if (picker) {
    const p = picker;
    if (k === "\x1b" || k === "q") picker = null;
    else if (UP.includes(k)) p.sel = Math.max(0, p.sel - 1);
    else if (DOWN.includes(k)) p.sel = Math.min(p.items.length - 1, p.sel + 1);
    else if (k === "\t" || k === " ") p.folder = !p.folder;
    else if (k === "\r") {
      const it = p.items[p.sel], r = p.row, folder = p.folder;
      picker = null;
      if (it.ref === "new") return startNew({ row: r, folder });
      return act(() => moveTo(r, it.ref === "out" ? null : it.ref, folder));
    }
    return draw();
  }
  if (confirm) {
    const run = confirm.run;
    confirm = null;
    if (k === "y" || k === "Y") run(); else status = "Left as it was.";
    return draw();
  }
  status = "";

  if (focus === "search") {
    if (k === "\x1b") { if (query) { query = ""; sel = 0; applyFilter(); } else focus = "list"; }
    else if (k === "\r" || DOWN.slice(0, 2).includes(k)) focus = "list";
    else if (k === "\x7f" || k === "\b") { query = query.slice(0, -1); sel = 0; applyFilter(); }
    else if (k === "\x15") { query = ""; sel = 0; applyFilter(); }
    else if (isText(k)) { query += k; sel = 0; top = 0; applyFilter(); }
    return draw();
  }

  // Keys that work in both panes.
  if (k === "/") { focus = "search"; return draw(); }
  if (k === "n") return startNew(null);
  if (k === "\x12") { refresh(); return draw(); }
  if (k === "l") { liveOnly = !liveOnly; sel = 0; top = 0; applyFilter(); return draw(); }
  if (k === "a") { showAll = !showAll; sel = 0; top = 0; status = showAll ? "Showing copies, app and automated runs too." : "Showing only threads you started."; draw(); refresh(); return draw(); }
  if (k === "q") return quit();
  if (k === "o") return startSort();
  if (k === "s") { toggleSidebar(); return draw(); }
  if (k === "p") { togglePreview(); return draw(); }
  if (k === "c") return chatAbout();
  if (k === "[" || k === "]") { resizeSidebar(k === "[" ? -2 : 2); return draw(); }

  if (focus === "side") {
    if (UP.includes(k)) selectSide(side - 1);
    else if (DOWN.includes(k)) selectSide(side + 1);
    else if (k === RIGHT || k === "\r" || k === "\t") focus = "list";
    else if (k === "r") { const w = currentWs(); if (w) edit = { kind: "rename", value: w.name, ws: w }; }
    else if (k === "d") return deleteWorkspace();
    else if (k === "\x1b") return quit();
    return draw();
  }

  // focus === "list"
  if (UP.includes(k)) sel = Math.max(0, sel - 1);
  else if (DOWN.includes(k)) sel = Math.min(view.length - 1, sel + 1);
  else if (NEXT_DATE.includes(k)) jumpSection(1);
  else if (PREV_DATE.includes(k)) jumpSection(-1);
  else if (k === `${ESC}5~`) sel = Math.max(0, sel - 10);
  else if (k === `${ESC}6~`) sel = Math.min(view.length - 1, sel + 10);
  else if (k === `${ESC}H` || k === `${ESC}1~` || k === "g") sel = 0;
  else if (k === `${ESC}F` || k === `${ESC}4~` || k === "G") sel = Math.max(0, view.length - 1);
  else if (k === LEFT) {
    if (W < 64) focus = "side";                     // too narrow for both: step straight in
    else if (ui.sidebar === "hidden") toggleSidebar(); // first ←: show it
    else focus = "side";                            // second ←: go into it
  }
  else if (k === RIGHT) { if (ui.sidebar !== "hidden" && W >= 64) toggleSidebar(); }
  else if (k === "\t" && sideW()) focus = "side";
  else if (k === "\r") { if (view[sel]) return resume(view[sel]); }
  else if (k === "m") { if (view[sel]) return openPicker(view[sel]); }
  else if (k === "v") { if (view[sel]) return openReader(view[sel]); }
  else if (k === "x") { if (view[sel]) return closeLive(view[sel]); }
  else if (k === "\x1b") { if (query) { query = ""; sel = 0; applyFilter(); } else return quit(); }
  draw();
}

// ---------- start ----------
mineSet = core.ancestors();
if (FRAME) {
  const [fw, fh] = FRAME.split("x").map((n) => parseInt(n, 10));
  W = fw || 100; H = fh || 30;
  query = valueOf("--search") || "";
  liveOnly = flag("--live");
  refresh();
  if (WS_FILTER) selectSide(sideItems().findIndex((w) => w.id && w.id === WS.find(WS.load(), WS_FILTER)?.id));
  focus = valueOf("--focus") || "list";
  if (flag("--hide-sidebar")) ui.sidebar = "hidden";
  if (flag("--no-preview")) ui.preview = "hidden";
  if (flag("--read") && view[valueOf("--select") ? Math.min(parseInt(valueOf("--select"), 10) || 0, view.length - 1) : 0]) {
    sel = Math.min(parseInt(valueOf("--select"), 10) || 0, Math.max(0, view.length - 1));
    reader = { row: view[sel], turns: core.messages(view[sel], READ_TURNS), top: Infinity, lines: null };
  }
  if (valueOf("--sidebar-width")) ui.sidebarWidth = parseInt(valueOf("--sidebar-width"), 10);
  sel = Math.min(parseInt(valueOf("--select"), 10) || 0, Math.max(0, view.length - 1));
  if (flag("--fake-review")) { // dev: the review screen with made-up suggestions
    const names = ["Billing", "Machine upkeep", null];
    openReview({ model: "fake", seconds: 0, items: view.slice(0, 12).map((row, i) => ({ row, workspace: names[i % 3], isNew: i % 3 === 1, reason: names[i % 3] ? "made-up reason" : "" })) });
    if (valueOf("--review-sel")) { review.sel = parseInt(valueOf("--review-sel"), 10); reviewKey(" "); }
    return;
  }
  if (flag("--picker") && view[sel]) openPicker(view[sel]); else draw();
  return;
}
refresh();
if (WS_FILTER) selectSide(sideItems().findIndex((w) => w.id && w.id === WS.find(WS.load(), WS_FILTER)?.id));
enterScreen();
process.stdin.on("data", onKey);
out.on("resize", draw);
process.on("exit", () => { try { out.write(`${ESC}?25h`); } catch {} });
draw();

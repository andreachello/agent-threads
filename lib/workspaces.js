"use strict";
// Workspaces: named groups of threads. threads keeps them in its own file,
// ~/.threads/workspaces.json (THREADS_HOME moves it); the agents' files are
// never touched.
//
//   {
//     "version": 1,
//     "workspaces": [{ "id": "k3x9q2", "name": "Billing", "folders": ["/Users/me/code/billing"], "createdAt": "…" }],
//     "assign": { "thread:th_71bc…": "k3x9q2", "claude:6f6852c1-…": "k3x9q2", "codex:01a2…": null }
//   }
//
// A thread the engine knows is kept by its engine thread id ("thread:th_…"), so
// a chat and its copy in another agent move together; others by "agent:id".
//
// A thread lands in a workspace in one of two ways:
//   by hand    assign["agent:id"] = workspace id, or null to keep it out of every workspace
//   by folder  its cwd is inside one of a workspace's folders (the deepest match wins)
// By hand wins. Every change re-reads the file first, so other tools can write it too.

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const DIR = process.env.THREADS_HOME || path.join(os.homedir(), ".threads");
const FILE = path.join(DIR, "workspaces.json");

const empty = () => ({ version: 1, workspaces: [], assign: {} });

function load() {
  let text;
  try { text = fs.readFileSync(FILE, "utf8"); } catch (e) { if (e.code === "ENOENT") return empty(); throw e; }
  let d;
  try { d = JSON.parse(text); } catch { throw new Error(`${FILE} isn't valid JSON; fix or move it (threads won't overwrite it)`); }
  return { version: 1, workspaces: Array.isArray(d.workspaces) ? d.workspaces : [], assign: d.assign && typeof d.assign === "object" ? d.assign : {} };
}

function save(d) {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + "\n");
  fs.renameSync(tmp, FILE); // atomic: readers never see half a file
}

// Read, change, write. fn gets the data and returns what the caller wants back.
function update(fn) { const d = load(); const res = fn(d); save(d); return res; }

const keyOf = (row) => (row.thread ? `thread:${row.thread}` : `${row.agent}:${row.id}`);
const ownKey = (row) => `${row.agent}:${row.id}`;
const norm = (p) => path.resolve(p.replace(/^~(?=$|\/)/, os.homedir())).replace(/\/+$/, "");

// A workspace by id, or by name (case ignored), or by a unique name prefix.
function find(d, ref) {
  if (!ref) return null;
  const r = String(ref).toLowerCase();
  const exact = d.workspaces.find((w) => w.id === ref || w.name.toLowerCase() === r);
  if (exact) return exact;
  const pre = d.workspaces.filter((w) => w.name.toLowerCase().startsWith(r));
  return pre.length === 1 ? pre[0] : null;
}
function mustFind(d, ref) {
  const w = find(d, ref);
  if (!w) throw new Error(`no workspace "${ref}"${d.workspaces.length ? `; there are: ${d.workspaces.map((x) => x.name).join(", ")}` : "; create one with: threads ws new <name>"}`);
  return w;
}

function create(name, { folders = [] } = {}) {
  name = String(name || "").trim();
  if (!name) throw new Error("a workspace needs a name");
  if (/^(all|none)$/i.test(name)) throw new Error(`"${name}" is reserved`);
  return update((d) => {
    if (d.workspaces.some((w) => w.name.toLowerCase() === name.toLowerCase())) throw new Error(`there's already a workspace called "${name}"`);
    const w = { id: crypto.randomBytes(4).toString("hex"), name, folders: [...new Set(folders.map(norm))], createdAt: new Date().toISOString() };
    d.workspaces.push(w);
    return w;
  });
}

function rename(ref, name) {
  name = String(name || "").trim();
  if (!name) throw new Error("a workspace needs a name");
  return update((d) => {
    const w = mustFind(d, ref);
    if (d.workspaces.some((x) => x !== w && x.name.toLowerCase() === name.toLowerCase())) throw new Error(`there's already a workspace called "${name}"`);
    w.name = name;
    return w;
  });
}

// Deleting a workspace only ungroups its threads; no conversation is touched.
function remove(ref) {
  return update((d) => {
    const w = mustFind(d, ref);
    d.workspaces = d.workspaces.filter((x) => x !== w);
    for (const [k, v] of Object.entries(d.assign)) if (v === w.id) delete d.assign[k];
    return w;
  });
}

function addFolder(ref, folder) {
  return update((d) => {
    const w = mustFind(d, ref);
    const f = norm(folder);
    // A folder belongs to one workspace; move it if another had it.
    for (const x of d.workspaces) x.folders = (x.folders || []).filter((y) => y !== f);
    w.folders.push(f);
    return { workspace: w, folder: f };
  });
}

function removeFolder(ref, folder) {
  return update((d) => {
    const w = mustFind(d, ref);
    const f = norm(folder);
    if (!(w.folders || []).includes(f)) throw new Error(`${w.name} doesn't include ${f}`);
    w.folders = w.folders.filter((y) => y !== f);
    return { workspace: w, folder: f };
  });
}

// Put threads in a workspace by hand. ref null = keep them out of every
// workspace; ref undefined = back to automatic (by folder).
function assign(rows, ref) {
  return update((d) => {
    const w = ref === null || ref === undefined ? null : mustFind(d, ref);
    for (const row of rows) {
      delete d.assign[ownKey(row)]; // from before the engine named its thread
      delete d.assign[keyOf(row)];
      if (ref !== undefined) d.assign[keyOf(row)] = w ? w.id : null;
    }
    return w;
  });
}

// Which workspace a thread is in: { workspace, how: "hand" | "folder" } or null.
function resolver(d = load()) {
  const byId = new Map(d.workspaces.map((w) => [w.id, w]));
  const rules = [];
  for (const w of d.workspaces) for (const f of w.folders || []) rules.push({ f, w });
  rules.sort((a, b) => b.f.length - a.f.length); // deepest folder first
  return (row) => {
    for (const k of new Set([keyOf(row), ownKey(row)])) {
      if (!Object.prototype.hasOwnProperty.call(d.assign, k)) continue;
      const v = d.assign[k];
      if (v === null) return null;
      if (byId.has(v)) return { workspace: byId.get(v), how: "hand" };
    }
    const cwd = row.cwd || "";
    const hit = rules.find(({ f }) => cwd === f || cwd.startsWith(f + "/"));
    return hit ? { workspace: hit.w, how: "folder" } : null;
  };
}

module.exports = { FILE, load, find, create, rename, remove, addFolder, removeFolder, assign, resolver, keyOf, ownKey };

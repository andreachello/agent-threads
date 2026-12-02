"use strict";
// Sorting threads into workspaces with Claude.
//
// suggest() describes unsorted threads (title, folder, first and last ask, all
// shortened) and the existing workspaces (with a few example titles) to the
// `claude` CLI, and gets back a proposal: a workspace (existing or new) for each
// thread it's confident about. Nothing changes until apply().
//
// The claude run is locked down: no tools, no MCP servers, none of the user's
// settings (so no hooks: nothing the user installed sees or copies the run), no
// transcript saved, in an empty temporary folder.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const WS = require("./workspaces");

const clip = (s, n) => { s = (s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
const tilde = (p) => (p && p.startsWith(os.homedir()) ? "~" + p.slice(os.homedir().length) : p || "");

// Threads worth sorting: started by you, in no workspace, not deliberately kept
// out of all of them. Most recent first, up to limit.
function candidates(rows, { limit = 150 } = {}) {
  const d = WS.load();
  return rows
    .filter((r) => r.origin === "you" && !r.workspace && ![WS.keyOf(r), WS.ownKey(r)].some((k) => Object.prototype.hasOwnProperty.call(d.assign, k)))
    .filter((r) => r.title && !/^\(new session/.test(r.title))
    .slice(0, limit);
}

const SCHEMA = {
  type: "object",
  properties: {
    new_workspaces: {
      type: "array",
      items: { type: "object", properties: { name: { type: "string" }, about: { type: "string" } }, required: ["name", "about"] },
    },
    assignments: {
      type: "array",
      items: {
        type: "object",
        properties: { thread: { type: "string" }, workspace: { type: ["string", "null"] }, reason: { type: "string" } },
        required: ["thread", "workspace", "reason"],
      },
    },
  },
  required: ["new_workspaces", "assignments"],
};

// For one workspace: which of these threads belong in it.
function buildIntoPrompt(threads, allRows, into) {
  const w = WS.find(WS.load(), into);
  const examples = allRows.filter((r) => r.workspace?.id === w?.id).slice(0, 8).map((r) => `    - ${clip(r.title, 80)}`);
  const about = [`- ${w ? w.name : into}`, ...((w && w.folders) || []).map((f) => `    folder: ${tilde(f)}`),
    ...(examples.length ? ["    threads already in it:", ...examples] : [])].join("\n");
  const threadText = threads.map((r, i) => [
    `t${i + 1}`, `folder: ${tilde(r.cwd) || "?"}`, `title: ${clip(r.title, 100)}`,
    r.lastPrompt && r.lastPrompt !== r.title ? `latest ask: ${clip(r.lastPrompt, 120)}` : "",
  ].filter(Boolean).join(" | ")).join("\n");
  return `Someone keeps their AI coding conversations ("threads") in workspaces. They want to fill this one:
${about}

Its name is the main clue to what belongs: a product, a client, a project, or a kind of work.

Threads not in any workspace yet:
${threadText}

For every thread, set workspace to "${w ? w.name : into}" if it clearly belongs there, otherwise null.
- The folder is a strong hint but not proof: a general folder like the home directory holds unrelated work.
- Only put in threads you're reasonably sure about. Leaving one out is better than a wrong guess.
- reason: a few words on why, no full sentences.
- thread: the thread's handle, like "t12". new_workspaces: always empty.
Return every thread exactly once.`;
}

function buildPrompt(threads, allRows, { allowNew }) {
  const d = WS.load();
  const wsText = d.workspaces.length
    ? d.workspaces.map((w) => {
      const examples = allRows.filter((r) => r.workspace?.id === w.id).slice(0, 6).map((r) => `    - ${clip(r.title, 80)}`);
      return [`- ${w.name}`, ...(w.folders || []).map((f) => `    folder: ${tilde(f)}`), ...(examples.length ? ["    examples:", ...examples] : ["    (no threads yet)"])].join("\n");
    }).join("\n")
    : "(none yet)";
  const threadText = threads.map((r, i) => [
    `t${i + 1}`,
    `folder: ${tilde(r.cwd) || "?"}`,
    `title: ${clip(r.title, 100)}`,
    r.lastPrompt && r.lastPrompt !== r.title ? `latest ask: ${clip(r.lastPrompt, 140)}` : "",
    r.lastSaid ? `latest reply: ${clip(r.lastSaid, 140)}` : "",
  ].filter(Boolean).join(" | ")).join("\n");

  return `You're organizing someone's AI coding conversations ("threads") into workspaces: groups for a product, a client, or a recurring kind of work, so they can find related threads together.

Existing workspaces:
${wsText}

Threads to sort:
${threadText}

For every thread, choose the workspace it belongs in.
- Prefer an existing workspace when it fits.
${allowNew
    ? `- You may propose new workspaces (list them in new_workspaces) when at least 3 threads share a clear product, client or kind of work that no existing workspace covers. Use short, plain names (1–3 words, like "Billing service" or "Client contracts"). Propose at most 6.`
    : "- Don't propose new workspaces; use only the existing ones."}
- The folder is a strong hint but not proof: a general folder like the home directory or a scratch folder holds unrelated work, so judge those by what the thread is about.
- If you're not reasonably sure, set workspace to null. Leaving a thread unsorted is better than a wrong guess.
- reason: a few words on why (e.g. "desktop app release"), no full sentences.
- thread: the thread's handle, like "t12".
Return every thread exactly once.`;
}

// Ask Claude. Returns { child, done: Promise<proposal> } so callers can cancel.
// proposal: { items: [{ row, workspace: name|null, isNew, reason }], newWorkspaces: [{ name, about }], model, seconds }
// into: a workspace's name, to find only the threads that belong in it.
function suggest(allRows, { limit = 150, model = "sonnet", allowNew = true, into = null, timeoutMs = 240000 } = {}) {
  if (into) allowNew = false;
  const threads = candidates(allRows, { limit });
  if (!threads.length) return { child: null, cancel: () => {}, done: Promise.resolve({ items: [], newWorkspaces: [], model, seconds: 0, empty: true }) };
  const prompt = into ? buildIntoPrompt(threads, allRows, into) : buildPrompt(threads, allRows, { allowNew });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "threads-sort-"));
  const args = [
    "-p", "--model", model, "--output-format", "json", "--json-schema", JSON.stringify(SCHEMA),
    "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--settings", JSON.stringify({ disableAllHooks: true }),
    "--no-session-persistence",
  ];
  const started = Date.now();
  const child = spawn("claude", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(prompt);
  // claude exits with an error code when stopped, so remember why we stopped it.
  let stopped = null;
  const cancel = () => { if (!stopped) { stopped = "cancelled"; child.kill("SIGTERM"); } };
  const done = new Promise((resolve, reject) => {
    let outText = "", errText = "";
    const timer = setTimeout(() => { stopped = "timeout"; child.kill("SIGTERM"); }, timeoutMs);
    child.stdout.on("data", (b) => (outText += b));
    child.stderr.on("data", (b) => (errText += b));
    child.on("error", (e) => { clearTimeout(timer); reject(new Error(`couldn't run claude: ${e.message}`)); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
      if (stopped === "cancelled") return reject(new Error("cancelled"));
      if (stopped === "timeout") return reject(new Error("Claude took too long; try again or sort fewer threads (-n)"));
      if (signal) return reject(new Error(`claude was stopped (${signal})`));
      let res;
      try { res = JSON.parse(outText); } catch { return reject(new Error(`claude failed${code ? ` (exit ${code})` : ""}: ${clip(errText || outText, 200)}`)); }
      if (res.is_error || !res.structured_output) return reject(new Error(`claude couldn't sort: ${clip(res.result || res.subtype || errText, 200)}`));
      const p = toProposal(res.structured_output, threads, { allowNew, model, seconds: Math.round((Date.now() - started) / 1000) });
      // Filling one workspace: only what goes in it, not the rest as "not sure".
      if (into) { const name = (WS.find(WS.load(), into) || { name: into }).name; p.items = p.items.filter((x) => x.workspace === name); p.into = name; }
      resolve(p);
    });
  });
  return { child, cancel, done, count: threads.length };
}

function toProposal(out, threads, { allowNew, model, seconds }) {
  const existing = new Map(WS.load().workspaces.map((w) => [w.name.toLowerCase(), w.name]));
  const newWs = new Map();
  for (const n of out.new_workspaces || []) {
    const name = clip(n.name, 40);
    if (allowNew && name && !existing.has(name.toLowerCase())) newWs.set(name.toLowerCase(), { name, about: clip(n.about, 120) });
  }
  const seen = new Set();
  const items = [];
  for (const a of out.assignments || []) {
    const i = parseInt(String(a.thread).replace(/^t/, ""), 10) - 1;
    const row = threads[i];
    if (!row || seen.has(i)) continue;
    seen.add(i);
    let workspace = a.workspace ? String(a.workspace).trim() : null;
    let isNew = false;
    if (workspace) {
      const key = workspace.toLowerCase();
      if (existing.has(key)) workspace = existing.get(key);
      else if (allowNew) { if (!newWs.has(key)) newWs.set(key, { name: clip(workspace, 40), about: "" }); workspace = newWs.get(key).name; isNew = true; }
      else workspace = null;
    }
    items.push({ row, workspace, isNew, reason: clip(a.reason, 80) });
  }
  // Threads Claude skipped count as "not sure".
  threads.forEach((row, i) => { if (!seen.has(i)) items.push({ row, workspace: null, isNew: false, reason: "" }); });
  // Only keep new workspaces something was actually put in.
  const used = new Set(items.filter((x) => x.isNew).map((x) => x.workspace.toLowerCase()));
  return { items, newWorkspaces: [...newWs.values()].filter((n) => used.has(n.name.toLowerCase())), model, seconds };
}

// File the chosen items: create new workspaces, then put each thread in its
// workspace by hand. Returns { moved, created }.
function apply(items) {
  const chosen = items.filter((x) => x.workspace);
  const created = [];
  const d = WS.load();
  for (const name of [...new Set(chosen.filter((x) => x.isNew).map((x) => x.workspace))]) {
    if (!WS.find(d, name) || WS.find(d, name).name.toLowerCase() !== name.toLowerCase()) { WS.create(name); created.push(name); }
  }
  const byWs = new Map();
  for (const x of chosen) { if (!byWs.has(x.workspace)) byWs.set(x.workspace, []); byWs.get(x.workspace).push(x.row); }
  for (const [name, rows] of byWs) WS.assign(rows, name);
  return { moved: chosen.length, created };
}

module.exports = { candidates, suggest, apply, buildPrompt, buildIntoPrompt };

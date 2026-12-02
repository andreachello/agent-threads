"use strict";
// Run with: npm test (node --test). Each case builds a throwaway home folder
// with made-up Claude Code and Codex transcripts and runs the CLI against it,
// so nothing on this machine is read or changed.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const BIN = path.join(__dirname, "..", "bin", "threads.js");
const line = (o) => JSON.stringify(o) + "\n";
const CLAUDE_ID = "11111111-1111-4111-8111-111111111111";
const APP_ID = "22222222-2222-4222-8222-222222222222";
const CODEX_ID = "01a00000-0000-7000-8000-000000000001";
const COPY_ID = "01a00000-0000-7000-8000-000000000002";

function home({ engine } = {}) {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "threads-test-"));
  const proj = path.join(h, ".claude", "projects", "-work-billing");
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(h, ".claude", "sessions"), { recursive: true });
  fs.writeFileSync(path.join(proj, `${CLAUDE_ID}.jsonl`),
    line({ type: "user", entrypoint: "cli", cwd: "/work/billing", gitBranch: "main", timestamp: "2026-01-02T10:00:00Z", message: { role: "user", content: "fix the invoice rounding" } }) +
    line({ type: "assistant", cwd: "/work/billing", timestamp: "2026-01-02T10:01:00Z", message: { role: "assistant", content: [{ type: "text", text: "Rounding now happens per line." }] } }) +
    line({ type: "ai-title", aiTitle: "Invoice rounding" }));
  fs.writeFileSync(path.join(proj, `${APP_ID}.jsonl`),
    line({ type: "user", entrypoint: "sdk-ts", cwd: "/work/billing", timestamp: "2026-01-02T09:00:00Z", message: { role: "user", content: "run by an app" } }));
  const day = path.join(h, ".codex", "sessions", "2026", "01", "02");
  fs.mkdirSync(day, { recursive: true });
  const rollout = (id, originator, ask, at) =>
    line({ type: "session_meta", payload: { id, cwd: "/work/site", originator, timestamp: at } }) +
    line({ type: "response_item", timestamp: at, payload: { type: "message", role: "user", content: [{ type: "input_text", text: ask }] } }) +
    line({ type: "response_item", timestamp: at, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } });
  fs.writeFileSync(path.join(day, `rollout-2026-01-02T11-00-00-${CODEX_ID}.jsonl`), rollout(CODEX_ID, "codex_cli_rs", "make the header sticky", "2026-01-02T11:00:00Z"));
  fs.writeFileSync(path.join(day, `rollout-2026-01-02T08-00-00-${COPY_ID}.jsonl`), rollout(COPY_ID, "handoff-tool", "fix the invoice rounding", "2026-01-02T08:00:00Z"));
  if (engine) {
    const fake = path.join(h, "fake-engine");
    fs.writeFileSync(fake, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify({ chats: engine })}\nEOF\n`, { mode: 0o755 });
    return { h, env: { THREADS_ENGINE: fake, THREADS_COPY_ORIGINATORS: "handoff-tool" } };
  }
  return { h, env: { THREADS_ENGINE: "off", THREADS_COPY_ORIGINATORS: "handoff-tool" } };
}

function run({ h, env }, args) {
  return execFileSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: h, THREADS_HOME: path.join(h, ".threads"), ...env },
  });
}
const json = (ctx, args = []) => JSON.parse(run(ctx, ["--json", ...args]));

test("lists Claude Code and Codex threads a person started", () => {
  const rows = json(home());
  const ids = rows.map((r) => r.id);
  assert.deepStrictEqual(ids.sort(), [CLAUDE_ID, CODEX_ID].sort());
  const c = rows.find((r) => r.id === CLAUDE_ID);
  assert.strictEqual(c.title, "Invoice rounding");
  assert.strictEqual(c.lastSaid, "Rounding now happens per line.");
  assert.strictEqual(c.branch, "main");
  assert.deepStrictEqual(c.resumeArgv, ["claude", "-r", CLAUDE_ID]);
  const x = rows.find((r) => r.id === CODEX_ID);
  assert.strictEqual(x.title, "make the header sticky");
  assert.deepStrictEqual(x.resumeArgv, ["codex", "resume", CODEX_ID]);
});

test("--all adds app runs and copies, with their origin", () => {
  const rows = json(home(), ["--all"]);
  assert.strictEqual(rows.find((r) => r.id === APP_ID).origin, "app");
  assert.strictEqual(rows.find((r) => r.id === COPY_ID).origin, "copy");
});

test("--agent and --search filter", () => {
  const ctx = home();
  assert.deepStrictEqual(json(ctx, ["--agent", "codex"]).map((r) => r.agent), ["codex"]);
  assert.deepStrictEqual(json(ctx, ["--search", "invoice"]).map((r) => r.id), [CLAUDE_ID]);
});

test("workspaces: by folder, by hand, and back", () => {
  const ctx = home();
  run(ctx, ["ws", "new", "Billing", "--folder", "/work/billing"]);
  let rows = json(ctx);
  assert.strictEqual(rows.find((r) => r.id === CLAUDE_ID).workspace, "Billing");
  assert.strictEqual(rows.find((r) => r.id === CODEX_ID).workspace, null);
  run(ctx, ["ws", "add", "Billing", CODEX_ID]);
  assert.strictEqual(json(ctx).find((r) => r.id === CODEX_ID).workspace, "Billing");
  run(ctx, ["ws", "auto", CODEX_ID]);
  assert.strictEqual(json(ctx).find((r) => r.id === CODEX_ID).workspace, null);
  assert.deepStrictEqual(json(ctx, ["--workspace", "Billing"]).map((r) => r.id), [CLAUDE_ID]);
});

test("with an engine: thread ids, copies move together, other agents listed", () => {
  const ctx = home({
    engine: [
      { agent: "claude", id: CLAUDE_ID, thread: "th_a", title: "Invoice rounding", cwd: "/work/billing", lastActive: 1 },
      { agent: "codex", id: COPY_ID, thread: "th_a", title: "fix the invoice rounding", cwd: "/work/billing", lastActive: 1 },
      { agent: "cursor", label: "Cursor", id: "cur-1", thread: "th_b", title: "Mobile nav", cwd: "/work/site", lastActive: 1767312000000 },
    ],
  });
  const rows = json(ctx, ["--all"]);
  assert.strictEqual(rows.find((r) => r.id === CLAUDE_ID).thread, "th_a");
  const cur = rows.find((r) => r.id === "cur-1");
  assert.strictEqual(cur.agent, "cursor");
  assert.strictEqual(cur.resume, null);
  run(ctx, ["ws", "new", "Billing"]);
  run(ctx, ["ws", "add", "Billing", CLAUDE_ID]);
  const after = json(ctx, ["--all"]);
  assert.strictEqual(after.find((r) => r.id === COPY_ID).workspace, "Billing", "the copy moved with it");
});

test("works when the engine is missing or broken", () => {
  const ctx = home();
  ctx.env = { THREADS_ENGINE: path.join(ctx.h, "no-such-engine") };
  const rows = json(ctx);
  assert.ok(rows.some((r) => r.id === CLAUDE_ID));
});

// ---------- Gemini CLI and opencode ----------
const GEM_ID = "33333333-3333-4333-8333-333333333333";
const GEM_OLD = "44444444-4444-4444-8444-444444444444";
const OC_ID = "ses_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const OC_OLD = "ses_bbbbbbbbbbbbbbbbbbbbbbbbbb";

function moreAgents(ctx) {
  const { h } = ctx;
  const proj = path.join(h, ".gemini", "tmp", "billing");
  fs.mkdirSync(path.join(proj, "chats"), { recursive: true });
  fs.writeFileSync(path.join(proj, ".project_root"), "/work/billing\n");
  fs.writeFileSync(path.join(proj, "chats", "session-2026-01-03T10-00-33333333.jsonl"),
    line({ sessionId: GEM_ID, startTime: "2026-01-03T10:00:00Z", lastUpdated: "2026-01-03T10:00:00Z", kind: "main" }) +
    line({ id: "m0", timestamp: "2026-01-03T10:00:00Z", type: "user", content: [{ text: "<session_context>\nsetup\n</session_context>" }] }) +
    line({ id: "m1", timestamp: "2026-01-03T10:00:05Z", type: "user", content: [{ text: "add a tax column" }] }) +
    line({ id: "m2", timestamp: "2026-01-03T10:00:09Z", type: "gemini", content: "Added the tax column." }) +
    line({ $set: { lastUpdated: "2026-01-03T10:00:09Z" } }));
  fs.writeFileSync(path.join(proj, "chats", "session-2025-12-01T09-00-44444444.json"), JSON.stringify({
    sessionId: GEM_OLD, startTime: "2025-12-01T09:00:00Z", lastUpdated: "2025-12-01T09:01:00Z",
    messages: [{ id: "a", timestamp: "2025-12-01T09:00:00Z", type: "user", content: "older gemini chat" },
      { id: "b", timestamp: "2025-12-01T09:01:00Z", type: "gemini", content: "An answer." }],
  }));

  const oc = path.join(h, ".local", "share", "opencode");
  fs.mkdirSync(oc, { recursive: true });
  let sqlite = false;
  try {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(path.join(oc, "opencode.db"));
    db.exec(`CREATE TABLE session_v2 (id TEXT, directory TEXT, title TEXT, slug TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
             CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);`);
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, NULL, ?, ?, NULL)").run(OC_ID, "/work/site", null, "glowing-star", 1767430000000, 1767430060000);
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, NULL, ?, NULL, ?, ?, NULL)").run("ses_empty", "/work/site", "kind-tiger", 1767430000000, 1767430000000);
    const msg = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)");
    msg.run("m1", OC_ID, "model-switched", 1, 1767430000000, "{}");
    msg.run("m2", OC_ID, "user", 2, 1767430010000, JSON.stringify({ text: "<system_instruction>\nYou are in an app.\n</system_instruction>\nmake the footer smaller" }));
    msg.run("m3", OC_ID, "assistant", 3, 1767430060000, JSON.stringify({ content: [{ type: "tool", name: "read" }, { type: "text", text: "The footer is smaller now." }] }));
    db.close();
    sqlite = true;
  } catch {}
  const st = path.join(oc, "storage");
  const put = (rel, o) => { fs.mkdirSync(path.dirname(path.join(st, rel)), { recursive: true }); fs.writeFileSync(path.join(st, rel), JSON.stringify(o)); };
  put(`session/proj1/${OC_OLD}.json`, { id: OC_OLD, directory: "/work/old", title: "Old opencode chat", time: { created: 1764000000000, updated: 1764000060000 } });
  put(`message/${OC_OLD}/msg_1.json`, { id: "msg_1", sessionID: OC_OLD, role: "user", time: { created: 1764000000000 } });
  put(`part/msg_1/prt_1.json`, { id: "prt_1", messageID: "msg_1", type: "text", text: "rename the old module" });
  put(`message/${OC_OLD}/msg_2.json`, { id: "msg_2", sessionID: OC_OLD, role: "assistant", time: { created: 1764000060000 } });
  put(`part/msg_2/prt_2.json`, { id: "prt_2", messageID: "msg_2", type: "text", text: "Renamed it." });
  return sqlite;
}

test("Gemini CLI: new and old chat files, resumable by id", () => {
  const ctx = home();
  moreAgents(ctx);
  const rows = json(ctx, ["--agent", "gemini"]);
  const g = rows.find((r) => r.id === GEM_ID);
  assert.strictEqual(g.title, "add a tax column", "Gemini's own setup text isn't a title");
  assert.strictEqual(g.lastSaid, "Added the tax column.");
  assert.strictEqual(g.cwd, "/work/billing");
  assert.deepStrictEqual(g.resumeArgv, ["gemini", "--resume", GEM_ID]);
  assert.strictEqual(rows.find((r) => r.id === GEM_OLD).lastSaid, "An answer.");
});

test("opencode: SQLite and the older JSON store, resumable by id", () => {
  const ctx = home();
  const sqlite = moreAgents(ctx);
  const rows = json(ctx, ["--agent", "opencode"]);
  if (sqlite) {
    const o = rows.find((r) => r.id === OC_ID);
    assert.strictEqual(o.title, "make the footer smaller", "an app's instructions aren't a title");
    assert.strictEqual(o.lastSaid, "The footer is smaller now.");
    assert.strictEqual(o.origin, "you");
    assert.deepStrictEqual(o.resumeArgv, ["opencode", "-s", OC_ID]);
    assert.ok(!rows.some((r) => r.id === "ses_empty"), "a chat where nothing was said is skipped");
  }
  const old = rows.find((r) => r.id === OC_OLD);
  assert.strictEqual(old.title, "Old opencode chat");
  assert.strictEqual(old.lastPrompt, "rename the old module");
  assert.strictEqual(old.lastSaid, "Renamed it.");
});

test("workspaces work across all four agents", () => {
  const ctx = home();
  moreAgents(ctx);
  run(ctx, ["ws", "new", "Billing", "--folder", "/work/billing"]);
  const inWs = json(ctx, ["--workspace", "Billing"]).map((r) => r.agent).sort();
  assert.deepStrictEqual([...new Set(inWs)], ["claude", "gemini"]);
});

test("Codex: a compressed rollout (.jsonl.zst) is read, and remembered", (t) => {
  const zlib = require("zlib");
  if (!zlib.zstdCompressSync) return t.skip("this Node has no zstd");
  const ctx = home();
  const day = path.join(ctx.h, ".codex", "sessions", "2026", "01", "02");
  const plain = path.join(day, `rollout-2026-01-02T11-00-00-${CODEX_ID}.jsonl`);
  fs.writeFileSync(`${plain}.zst`, zlib.zstdCompressSync(fs.readFileSync(plain)));
  fs.rmSync(plain);
  const x = json(ctx).find((r) => r.id === CODEX_ID);
  assert.strictEqual(x.title, "make the header sticky");
  assert.strictEqual(x.lastSaid, "Done.");
  assert.ok(fs.existsSync(path.join(ctx.h, ".threads", "codex-compressed.json")));
  assert.strictEqual(json(ctx).find((r) => r.id === CODEX_ID).title, "make the header sticky", "the same from what was kept");
});

test("an engine's import, and a web chat that opens by its url", () => {
  const ctx = home({ engine: [] });
  // An engine that imports: it keeps what it was given and lists it after.
  const kept = path.join(ctx.h, "kept.json");
  fs.writeFileSync(ctx.env.THREADS_ENGINE, `#!/bin/sh
if [ "$1" = import ]; then
  echo '[{"agent":"chatgpt","label":"ChatGPT","id":"c-1","title":"Plan a trip","lastActive":1767312000000,"url":"https://chatgpt.com/c/c-1"}]' > "${kept}"
  echo '{"chats":1,"name":"ChatGPT"}'; exit 0
fi
printf '{"chats":%s}' "$(cat "${kept}" 2>/dev/null || echo '[]')"
`, { mode: 0o755 });
  assert.match(run(ctx, ["import", path.join(ctx.h, "export.zip")]), /Imported 1 chat from ChatGPT/);
  const c = json(ctx).find((r) => r.id === "c-1");
  assert.strictEqual(c.agent, "chatgpt");
  assert.strictEqual(c.url, "https://chatgpt.com/c/c-1");
  assert.strictEqual(c.resume, null);
});

test("import without an engine says so", () => {
  const ctx = home();
  assert.throws(() => run(ctx, ["import", "x.zip"]), /no engine/);
});

test("Soba, through its SDK: connect once, then its chats are listed", (t) => {
  try { require.resolve("@soba-so/threads-sdk"); } catch { return t.skip("no @soba-so/threads-sdk"); }
  const ctx = home();
  delete ctx.env.THREADS_ENGINE;
  ctx.env.PATH = "/usr/bin:/bin";
  ctx.env.SOBA_HOME = path.join(ctx.h, ".soba");
  fs.mkdirSync(path.join(ctx.env.SOBA_HOME, "bin"), { recursive: true });
  // A stand-in for Soba's soba-threads: a line of JSON in, a line out.
  fs.writeFileSync(path.join(ctx.env.SOBA_HOME, "bin", "soba-threads"), `#!${process.execPath}
require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
  const { id, method } = JSON.parse(l);
  const result = method === "connect" ? { protocol: 1, access: "all" }
    : { total: 2, threads: [
        { id: "claude-code:${CLAUDE_ID}", runtime: "claude-code", title: "", folder: "", at: 1, thread: "th_1", apps: ["Terminal"] },
        { id: "chatgpt:c-9", runtime: "chatgpt", title: "Plan a trip", folder: "", at: 1767312000000, apps: [] },
        // Enough more that the answer is well over a pipe's 64 KB.
        ...Array.from({ length: 1500 }, (_, i) => ({ id: "cursor:c" + i, runtime: "cursor", name: "Cursor", title: "a chat about the thing number " + i, folder: "/work/x", at: 1, apps: [] })) ] };
  process.stdout.write(JSON.stringify({ id, result }) + "\\n");
});
`, { mode: 0o755 });
  assert.ok(!json(ctx).some((r) => r.agent === "chatgpt"), "nothing from Soba before connecting");
  assert.match(run(ctx, ["connect"]), /Connected/);
  const rows = json(ctx);
  const web = rows.find((r) => r.id === "c-9");
  assert.strictEqual(web.agent, "chatgpt");
  assert.strictEqual(web.url, "https://chatgpt.com/c/c-9");
  assert.strictEqual(rows.find((r) => r.id === CLAUDE_ID).thread, "th_1");
  assert.ok(json(ctx, ["--all", "-n", "5000"]).filter((r) => r.agent === "cursor").length >= 300, "all of a big answer arrives");
});

test("the preview: a thread's last turns, read from its end", () => {
  const ctx = home();
  const frame = run(ctx, ["--frame", "100x30", "--hide-sidebar", "--search", "invoice"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.match(frame, /you\s+fix the invoice rounding/);
  assert.match(frame, /✻ claude\s+Rounding now happens per line\./);
  assert.match(run(ctx, ["--frame", "160x30", "--hide-sidebar", "--search", "invoice"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""), /p hide preview/);
  // Hidden, the turns go back under the row.
  const off = run(ctx, ["--frame", "100x30", "--hide-sidebar", "--search", "invoice", "--no-preview"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.doesNotMatch(off, /p hide preview/);
  // Codex too, and repeats of the same words are said once.
  const sticky = run(ctx, ["--frame", "100x30", "--hide-sidebar", "--search", "sticky"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.match(sticky, /you\s+make the header sticky/);
  assert.match(sticky, /◎ codex\s+Done\./);
});

test("older threads are grouped by month", () => {
  const frame = run(home(), ["--frame", "100x30", "--hide-sidebar", "--no-preview"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  // The made-up chats are from 2 January 2026.
  const y = new Date().getFullYear();
  assert.match(frame, y === 2026 ? /JANUARY\b(?! 2026)/ : /JANUARY 2026/);
  assert.doesNotMatch(frame, /OLDER/);
});

test("an empty workspace offers to add threads with Claude", () => {
  const ctx = home();
  run(ctx, ["ws", "new", "Billing"]);
  const frame = run(ctx, ["--frame", "110x24", "--workspace", "Billing", "--no-preview"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.match(frame, /Billing is empty\./);
  assert.match(frame, /o\s+Add threads with Claude/);
  const wide = run(ctx, ["--frame", "170x24", "--workspace", "Billing", "--no-preview"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.match(wide, /o add threads with Claude/);
  // What Claude is asked: this workspace, and the unsorted threads.
  const prompt = (() => {
    process.env.THREADS_HOME = path.join(ctx.h, ".threads");
    delete require.cache[require.resolve("../lib/workspaces")]; delete require.cache[require.resolve("../lib/sorter")];
    const sorter = require("../lib/sorter");
    return sorter.buildIntoPrompt([{ cwd: "/work/billing", title: "fix the invoice rounding" }], [], "Billing");
  })();
  delete process.env.THREADS_HOME;
  assert.match(prompt, /fill this one:\n- Billing/);
  assert.match(prompt, /set workspace to "Billing" if it clearly belongs there/);
});

test("v reads a thread in full, paragraphs and all", () => {
  const ctx = home();
  const proj = path.join(ctx.h, ".claude", "projects", "-work-billing");
  const long = "First paragraph of a long answer that goes on well past one line of the screen, so it has to wrap onto the next line and the one after that.\n\nSecond paragraph.";
  fs.appendFileSync(path.join(proj, `${CLAUDE_ID}.jsonl`),
    line({ type: "user", cwd: "/work/billing", timestamp: "2026-01-02T10:02:00Z", message: { role: "user", content: "explain it fully" } }) +
    line({ type: "assistant", cwd: "/work/billing", timestamp: "2026-01-02T10:03:00Z", message: { role: "assistant", content: [{ type: "text", text: long }] } }));
  const frame = run(ctx, ["--frame", "80x30", "--hide-sidebar", "--search", "invoice", "--read"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.match(frame, /explain it fully/);
  assert.match(frame, /First paragraph of a long answer/);
  assert.match(frame, /and the one after that\./, "every word, wrapped");
  assert.match(frame, /\n\s*\n\s+Second paragraph\./, "paragraphs kept");
  assert.match(frame, /enter reopen it/);
});

test("the preview: the whole last reply, line by line; preview off, none of it", () => {
  const ctx = home();
  const proj = path.join(ctx.h, ".claude", "projects", "-work-billing");
  fs.appendFileSync(path.join(proj, `${CLAUDE_ID}.jsonl`),
    line({ type: "user", cwd: "/work/billing", timestamp: "2026-01-02T10:02:00Z", message: { role: "user", content: "what changed?" } }) +
    line({ type: "assistant", cwd: "/work/billing", timestamp: "2026-01-02T10:03:00Z", message: { role: "assistant", content: [{ type: "text", text: "Three things changed, each written out in full so the reply runs well past the width of one line:\n- rounding per line\n- totals in cents\n- tax last" }] } }));
  const frame = run(ctx, ["--frame", "90x30", "--hide-sidebar", "--search", "invoice"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.match(frame, /you\s+what changed\?/);
  assert.match(frame, /Three things changed/);
  assert.match(frame, /\n\s+- rounding per line\n\s+- totals in cents\n\s+- tax last/);
  const off = run(ctx, ["--frame", "90x30", "--hide-sidebar", "--no-preview", "--search", "invoice"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.doesNotMatch(off, /what changed|Three things|rounding per line/);
  assert.match(off, /\/work\/billing · main/, "where it is, still");
});

test("c: a chat with Claude about the workspace, told what's in it", (t) => {
  const ctx = home();
  run(ctx, ["ws", "new", "Billing", "--folder", "/work/billing"]);
  const frame = run(ctx, ["--frame", "190x24", "--workspace", "Billing", "--no-preview"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.match(frame, /c chat about Billing/);
  const all = run(ctx, ["--frame", "190x24", "--no-preview"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.match(all, /c chat about workspaces/);
  // What Claude is told (in this process, so its settings are put back after).
  const was = { THREADS_HOME: process.env.THREADS_HOME, HOME: process.env.HOME, THREADS_ENGINE: process.env.THREADS_ENGINE };
  t.after(() => { for (const [k, v] of Object.entries(was)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  process.env.THREADS_HOME = path.join(ctx.h, ".threads");
  process.env.HOME = ctx.h;
  for (const m of ["../lib/workspaces", "../lib/chat", "../lib/core", "../lib/engine"]) delete require.cache[require.resolve(m)];
  const core = require("../lib/core"), chat = require("../lib/chat"), WS = require("../lib/workspaces");
  process.env.THREADS_ENGINE = "off";
  const rows = core.collect({ limit: 50 });
  const text = chat.context({ ws: WS.find(WS.load(), "Billing"), rows, cmd: "threads" });
  assert.match(text, /from the workspace "Billing" \(folders: \/work\/billing\)/);
  assert.match(text, new RegExp(`claude ${CLAUDE_ID} \\| Invoice rounding`));
  assert.match(text, /threads ws add <ws\|none> <thread id>/);
  assert.match(chat.context({ ws: null, rows, cmd: "threads" }), /- Billing \(1 threads/);
});

test("each workspace has its own chat: c in the footer, kept out of the threads", () => {
  const ctx = home();
  run(ctx, ["ws", "new", "Billing", "--folder", "/work/billing"]);
  const id = JSON.parse(run(ctx, ["ws", "--json"])).find((w) => w.name === "Billing").id;
  // Billing's chat is the existing Claude thread, as far as threads can tell.
  fs.writeFileSync(path.join(ctx.h, ".threads", "chats.json"), JSON.stringify({ [id]: CLAUDE_ID }));
  const frame = run(ctx, ["--frame", "120x24", "--workspace", "Billing", "--no-preview"]).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.match(frame, /c chat about Billing/);
  assert.doesNotMatch(frame, /Chat about Billing/, "not a line in the list");
  assert.doesNotMatch(frame, /Invoice rounding/, "the workspace's chat isn't one of its threads");
  const all = JSON.parse(run(ctx, ["--json", "--all"]));
  assert.ok(all.some((r) => r.title === "Chat about Billing"), "listed with --all");
});

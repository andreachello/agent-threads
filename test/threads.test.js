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

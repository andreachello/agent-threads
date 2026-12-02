"use strict";
// Optional: an engine, a program that knows more about this machine's chats
// than the agents' own files say. threads works without one.
//
// An engine is any command that prints, on stdout, JSON like this:
//
//   { "chats": [ {
//       "agent":  "claude",           // threads' agent name (claude, codex, cursor, …)
//       "id":     "6f6852c1-…",       // the agent's own session id
//       "thread": "th_71bc…",         // optional: one id for a conversation that exists in
//                                     //   several agents (a chat and its copy share it)
//       "title":  "Invoice rounding", // optional
//       "cwd":    "/Users/me/billing",// optional
//       "lastActive": 1767312000000,  // optional, ms epoch
//       "app":    "Terminal",         // optional: the app it's open in now, or null
//       "label":  "Cursor",           // optional: the agent's display name
//       "url":    "https://…"         // optional: where it opens, for a chat on a website
//   } ] }
//
// An engine may also take `import <path>`: bring in chats from a file (a site's
// "Export data" zip, say), printing JSON about what it brought in, or failing
// with a message on stderr.
//
// For agents threads reads itself, the engine adds `thread`, `app`, and a title
// when there is none. Chats from agents threads can't read are listed as the
// engine describes them; they can't be reopened from threads.
//
// Which command: THREADS_ENGINE=<path>; else Soba, once `threads connect` was
// answered yes (soba.mjs); else `threads-engine` on the PATH.
// THREADS_ENGINE=off turns it off. Asking can be slow, so the answer is kept in
// ~/.threads/engine.json, read from there at once, and asked again in the
// background when it's older than FRESH_MS.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawn } = require("child_process");

const DIR = process.env.THREADS_HOME || path.join(os.homedir(), ".threads");
const CACHE = path.join(DIR, "engine.json");
const FRESH_MS = 30_000;
const TIMEOUT_MS = 8_000;

const SOBA = path.join(__dirname, "soba.mjs");
const SOBA_CONNECTED = path.join(DIR, "soba.json");
// Soba's SDK is an optional dependency: there when it installed.
function hasSobaSdk() {
  for (const m of ["@soba-so/threads-sdk", "@soba-so/sdk/local"]) { try { require.resolve(m); return true; } catch {} }
  return false;
}

// The engine command, as [program, ...args], or null.
function command() {
  const env = process.env.THREADS_ENGINE;
  if (env === "off" || env === "0") return null;
  if (env) return [env];
  if (fs.existsSync(SOBA_CONNECTED) && hasSobaSdk()) return [process.execPath, SOBA, "list"];
  for (const dir of (process.env.PATH || "").split(":")) {
    const p = dir && path.join(dir, "threads-engine");
    if (p && fs.existsSync(p)) return [p];
  }
  return null;
}

// Ask Soba to let threads read the person's chats: they answer in the Soba app.
// Waits for the answer. Returns what Soba said, or throws.
function connectSoba() {
  if (!hasSobaSdk()) throw new Error("Soba's SDK (@soba-so/sdk) isn't installed with threads");
  const res = require("child_process").spawnSync(process.execPath, [SOBA, "connect"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (res.status !== 0) throw new Error((res.stderr || "").trim() || "Soba didn't answer");
  try { fs.rmSync(CACHE, { force: true }); } catch {}
  return JSON.parse(res.stdout);
}

function readCache() {
  try { return JSON.parse(fs.readFileSync(CACHE, "utf8")); } catch { return null; }
}

function writeCache(chats) {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = `${CACHE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), chats }), { mode: 0o600 });
  fs.renameSync(tmp, CACHE);
}

// Ask the engine now and keep the answer. Returns the chats, or throws.
function ask() {
  const cmd = command();
  if (!cmd) throw new Error("no engine");
  const out = execFileSync(cmd[0], cmd.slice(1), {
    encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
  });
  const chats = JSON.parse(out).chats;
  if (!Array.isArray(chats)) throw new Error("the engine answered without chats");
  writeCache(chats);
  return chats;
}

// Ask again in a process of its own, so nothing waits for it.
function askLater() {
  try { spawn(process.execPath, [__filename, "--refresh"], { detached: true, stdio: "ignore" }).unref(); } catch {}
}

// The engine's chats, or null when there's no engine.
// wait: ask now if nothing is kept yet (true), or never wait (false).
let asked = false;
function chats({ wait = true } = {}) {
  if (!command()) return null;
  const kept = readCache();
  if (kept && Array.isArray(kept.chats)) {
    if (Date.now() - kept.at > FRESH_MS && !asked) { asked = true; askLater(); }
    return kept.chats;
  }
  if (!wait) { if (!asked) { asked = true; askLater(); } return null; }
  try { return ask(); } catch (e) { process.emitWarning(`threads: the engine: ${e.message}`); return null; }
}

// "agent:id" -> engine chat, for joining with what the adapters found.
function index(list) {
  const m = new Map();
  for (const c of list || []) if (c && c.agent && c.id) m.set(`${c.agent}:${c.id}`, c);
  return m;
}

// Hand a file to the engine to import. Returns what it printed (parsed), or throws.
function importFile(file) {
  const cmd = command();
  if (!cmd) throw new Error("there's no engine to import with (see THREADS_ENGINE in the README)");
  const res = require("child_process").spawnSync(cmd[0], [...cmd.slice(1).filter((a) => a !== "list"), "import", file], { encoding: "utf8", timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error((res.stderr || "").trim() || `the engine couldn't import ${file}`);
  try { fs.rmSync(CACHE, { force: true }); } catch {} // ask again next time
  try { return JSON.parse(res.stdout); } catch { return { output: res.stdout.trim() }; }
}

module.exports = { CACHE, command, ask, chats, index, importFile, connectSoba };

if (require.main === module && process.argv[2] === "--refresh") {
  try { ask(); } catch {}
}

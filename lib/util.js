"use strict";
// Helpers shared by the core and the adapters.

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

// ---------- processes ----------
function processTable() {
  const out = execFileSync("ps", ["-Ao", "pid=,ppid=,rss=,comm="], { encoding: "utf8" });
  const procs = new Map();
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (m) procs.set(+m[1], { pid: +m[1], ppid: +m[2], rss: +m[3] * 1024, comm: m[4] });
  }
  const kids = new Map();
  for (const p of procs.values()) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p.pid);
  }
  return { procs, kids };
}

// Our own ancestors: a session that is running this command must not close itself by accident.
function ancestors(table = processTable()) {
  const seen = new Set();
  let p = process.ppid;
  while (p > 1 && !seen.has(p)) { seen.add(p); p = table.procs.get(p)?.ppid || 0; }
  return seen;
}

function treeRss(pid, { procs, kids }) {
  let total = 0;
  const stack = [...(kids.get(pid) || [])];
  while (stack.length) {
    const c = stack.pop();
    total += procs.get(c)?.rss || 0;
    stack.push(...(kids.get(c) || []));
  }
  return total;
}

// Working directory of a process (macOS and Linux).
function cwdOf(pid) {
  try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch {}
  try {
    const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const line = out.split("\n").find((l) => l.startsWith("n"));
    return line ? line.slice(1) : "";
  } catch { return ""; }
}

// Full command line of a process.
function argsOf(pid) {
  try { return execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { return ""; }
}

// Every process's full command line, read once per process table.
function allArgs(table) {
  if (table.args) return table.args;
  table.args = new Map();
  try {
    const out = execFileSync("ps", ["-Ao", "pid=,args="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    for (const line of out.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(.*)$/);
      if (m) table.args.set(+m[1], m[2]);
    }
  } catch {}
  return table.args;
}

// A folder agents' scratch runs live in, not a person's project.
const isTempDir = (p) => /^(\/private)?\/(tmp|var\/folders)\//.test(p || "");

// When a process started, ms epoch.
function startOf(pid) {
  try {
    const s = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
    return Date.parse(s) || 0;
  } catch { return 0; }
}

// ---------- transcripts ----------
// Compressed transcripts (Codex compresses rollouts it's done with: .jsonl.zst),
// read whole into memory; the last few are kept. Null where Node can't read zstd.
const zstd = require("zlib").zstdDecompressSync || null;
const unpackedKept = new Map();
function unpacked(file) {
  if (!zstd) throw new Error("this Node can't read zstd (22.15 or later can)");
  if (unpackedKept.has(file)) return unpackedKept.get(file);
  const buf = zstd(fs.readFileSync(file));
  unpackedKept.set(file, buf);
  while (unpackedKept.size > 4) unpackedKept.delete(unpackedKept.keys().next().value);
  return buf;
}
const isZst = (file) => file.endsWith(".zst");
// A transcript's size as text (its unpacked size when compressed).
const textSize = (file, size) => (isZst(file) ? unpacked(file).length : size);

function readSlice(file, start, len) {
  if (isZst(file)) { const b = unpacked(file); return b.toString("utf8", Math.min(start, b.length), Math.min(start + len, b.length)); }
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    return buf.toString("utf8", 0, n);
  } finally { fs.closeSync(fd); }
}

function jsonLines(text, dropFirst) {
  const lines = text.split("\n");
  if (dropFirst) lines.shift();
  const out = [];
  for (const l of lines) {
    if (!l || l[0] !== "{") continue;
    try { out.push(JSON.parse(l)); } catch {}
  }
  return out;
}

// The start and end of a JSONL transcript, without reading the whole file.
function headAndTail(file, size, HEAD = 48 * 1024, TAIL = 192 * 1024) {
  size = textSize(file, size);
  const head = jsonLines(readSlice(file, 0, Math.min(size, HEAD)), false);
  const tailStart = Math.max(0, size - TAIL);
  const tail = tailStart > 0 ? jsonLines(readSlice(file, tailStart, TAIL), true) : head;
  return { head, tail };
}

// Text as it was written, for reading in full: tags and attachment
// placeholders out, paragraphs and lines kept, spaces tidied.
const tidy = (s) => (s || "")
  .replace(/<[^>\n]+>/g, " ")
  .replace(/\[(Image #\d+|external unsupported block[^\]]*)\]/g, " ")
  .replace(/\r/g, "")
  .split("\n").map((l) => l.replace(/[ \t]+/g, " ").trimEnd()).join("\n")
  .replace(/\n{3,}/g, "\n\n").trim();

// The last n turns of a conversation, from its messages in order: a turn is
// what one side said before the other spoke ({ who: "you" | "agent", text }).
const TURN_MAX = 40000;
function lastTurns(said, n) {
  const turns = [];
  for (const m of said) {
    if (!m.text) continue;
    const last = turns[turns.length - 1];
    if (last && last.who === m.who && last.text.endsWith(m.text)) continue; // written twice
    if (last && last.who === m.who) last.text = (last.text + "\n\n" + m.text).slice(-TURN_MAX);
    else turns.push({ who: m.who, text: m.text.slice(0, TURN_MAX) });
  }
  return turns.slice(-n);
}
// The last n turns of a JSONL transcript. said(lines) turns its lines into
// messages; a long run of tool output can hide the talk, so it reads further
// back (256 KB, 1 MB, 4 MB) until there are n turns or the file is read.
function tailTurns(file, n, said) {
  const size = textSize(file, fs.statSync(file).size);
  let turns = [];
  for (const TAIL of [256 * 1024, 1024 * 1024, 4 * 1024 * 1024]) {
    const start = Math.max(0, size - TAIL);
    turns = lastTurns(said(jsonLines(readSlice(file, start, size - start), start > 0)), n);
    if (turns.length >= n || start === 0) break;
  }
  return turns;
}

// Recursively list files under dir whose name passes test. Missing dirs give [].
function walk(dir, test, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, test, out);
    else if (test(e.name)) {
      try {
        const st = fs.statSync(full);
        if (st.size > 0) out.push({ file: full, name: e.name, size: st.size, mtime: st.mtimeMs });
      } catch {}
    }
  }
  return out;
}

// Plain one-line text: no tags, no attachment placeholders, single spaces.
const clean = (s) => (s || "")
  .replace(/<[^>]+>/g, " ")
  .replace(/\[(Image #\d+|external unsupported block[^\]]*)\]/g, " ")
  .replace(/\s+/g, " ").trim();

module.exports = {
  processTable, ancestors, treeRss, cwdOf, argsOf, allArgs, isTempDir, startOf,
  readSlice, jsonLines, headAndTail, tailTurns, lastTurns, walk, clean, tidy, isZst, canZstd: !!zstd,
};

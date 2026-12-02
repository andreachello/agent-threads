"use strict";
// Agents' logos, drawn as pictures in terminals that can draw them:
//   kitty's graphics protocol: kitty, Ghostty, Rex, cmux
//   iTerm2's inline images:    iTerm2, WezTerm
// Anywhere else (Apple's Terminal, tmux, a pipe) the list keeps its text marks
// (marks.js). THREADS_IMAGES=off turns pictures off; =kitty or =iterm picks one.
//
// The logos are from Simple Icons (CC0, simpleicons.org); each is its company's
// trademark, shown only to say which agent a thread is from. Simple Icons has
// none for OpenAI or Antigravity, so Codex, ChatGPT and Antigravity stay marks.

const fs = require("fs");
const path = require("path");

const DIR = path.join(__dirname, "..", "assets", "logos");
// threads' agent -> logo file.
const LOGO = {
  claude: "claude", "claude-ai": "claude", "claude-cowork": "claude",
  gemini: "gemini", cursor: "cursor", "cursor-agent": "cursor", windsurf: "windsurf",
  opencode: "opencode", "lm-studio": "lm-studio", ollama: "ollama",
  "copilot-cli": "copilot", "github-copilot-chat": "copilot",
};
const FILES = [...new Set(Object.values(LOGO))];

function protocol(env = process.env, tty = process.stdout.isTTY) {
  const want = (env.THREADS_IMAGES || "").toLowerCase();
  if (want === "off" || want === "0" || want === "none") return null;
  if (want === "kitty" || want === "iterm") return want;
  if (!tty || env.TMUX || env.STY) return null; // multiplexers need passthrough; not worth it
  const prog = env.TERM_PROGRAM || "";
  if (prog === "iTerm.app" || prog === "WezTerm") return "iterm";
  if (["rex", "ghostty", "kitty"].includes(prog) || /kitty|ghostty/.test(env.TERM || "") || env.KITTY_WINDOW_ID || env.GHOSTTY_RESOURCES_DIR) return "kitty";
  return null;
}

let data = null; // file -> base64 PNG
function load() {
  if (data) return data;
  data = {};
  for (const f of FILES) { try { data[f] = fs.readFileSync(path.join(DIR, `${f}.png`)).toString("base64"); } catch {} }
  return data;
}

// A logo stands in the text as one private-use character and a space (two
// cells), then is drawn over them once the frame is written.
const BASE = 0xe000;
const token = (agent) => {
  const f = LOGO[agent];
  const i = f ? FILES.indexOf(f) : -1;
  return i >= 0 && load()[f] ? String.fromCharCode(BASE + i) + " " : null;
};
const TOKEN_RE = /[-]/;

const ESC = "\x1b";
const kittyId = (i) => 7700 + i;

// Written once, when the screen opens: kitty keeps the pictures by id.
function setup(proto) {
  if (proto !== "kitty") return "";
  let s = "";
  FILES.forEach((f, i) => {
    const b = load()[f];
    if (!b) return;
    for (let at = 0; at < b.length; at += 4096) {
      const more = at + 4096 < b.length ? 1 : 0;
      s += `${ESC}_G${at === 0 ? `a=t,f=100,t=d,i=${kittyId(i)},q=2,` : ""}m=${more};${b.slice(at, at + 4096)}${ESC}\\`;
    }
  });
  return s;
}
// Before a frame: kitty's pictures float over the text, so last frame's go.
const clear = (proto) => (proto === "kitty" ? `${ESC}_Ga=d,d=a,q=2${ESC}\\` : "");
// When the screen closes.
const teardown = (proto) => (proto === "kitty" ? `${ESC}_Ga=d,d=A,q=2${ESC}\\` : "");

// One picture at the cursor, two cells wide and one tall.
function picture(proto, i) {
  if (proto === "kitty") return `${ESC}_Ga=p,i=${kittyId(i)},c=2,r=1,C=1,q=2${ESC}\\`;
  const b = load()[FILES[i]];
  return `${ESC}]1337;File=inline=1;width=2;height=1;preserveAspectRatio=1:${b}\x07`;
}

// The frame's lines, tokens made spaces, and what then draws each logo in place:
// cursor to its row and column, then the picture. `width` counts a line's cells
// up to a point (the caller's, which knows its colours).
function render(proto, lines, width) {
  let after = "";
  const plain = lines.map((line, row) => {
    let out = line, m;
    while ((m = TOKEN_RE.exec(out))) {
      const col = width(out.slice(0, m.index)) + 1;
      after += `${ESC}[${row + 1};${col}H` + picture(proto, m[0].charCodeAt(0) - BASE);
      out = out.slice(0, m.index) + " " + out.slice(m.index + 1);
    }
    return out;
  });
  return { lines: plain, after };
}

module.exports = { protocol, token, setup, clear, teardown, render, LOGO };

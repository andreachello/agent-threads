"use strict";
// One character for each agent, drawn in its colour in the list instead of its
// name. Text, not the companies' logos: a picture in a terminal works in only a
// few of them, and these line up everywhere. THREADS_NAMES=1 shows names instead.
const MARKS = {
  claude: ["✻", "38;5;173"],          // Claude Code's own spinner mark
  "claude-ai": ["✻", "38;5;173"],
  "claude-cowork": ["✻", "38;5;180"],
  codex: ["◎", "38;5;110"],
  chatgpt: ["◎", "38;5;72"],
  gemini: ["✦", "38;5;75"],           // Gemini's sparkle
  antigravity: ["▲", "38;5;69"],
  opencode: ["▣", "38;5;250"],
  cursor: ["◆", "38;5;255"],
  "cursor-agent": ["◆", "38;5;255"],
  windsurf: ["≋", "38;5;79"],
  "lm-studio": ["▤", "38;5;141"],
  ollama: ["◉", "38;5;252"],
  "copilot-cli": ["◐", "38;5;141"],
  "github-copilot-chat": ["◐", "38;5;141"],
};

// [mark, colour] for an agent: its own, or the first letter of its name.
function markOf(agent) {
  return MARKS[agent] || [String(agent || "?").charAt(0).toUpperCase(), "38;5;244"];
}

module.exports = { MARKS, markOf };

// Optional: Soba (soba.so), through its threads SDK (@soba-so/threads-sdk, MIT;
// or @soba-so/sdk/local, the same code), as an engine.
//
//   node soba.mjs connect   ask the person, in the Soba app, to let threads read
//                           their chats (waits for the answer)
//   node soba.mjs list      every chat Soba knows, in threads' engine format (see
//                           engine.js), on stdout. Never asks: once said no, or
//                           the yes is taken back, it stops and says so.
//
// Soba reads the chats of every AI app on the computer, keeps one id for a
// conversation carried between agents, and knows which app each was in. It
// answers only once the person has said yes in Soba, and that yes can be taken
// back there at any time.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const APP = "threads"
// Kept once the person said yes: threads uses Soba only then.
export const CONNECTED = path.join(process.env.THREADS_HOME || path.join(os.homedir(), ".threads"), "soba.json")

// Soba's names for where a chat is from, as threads names agents.
const AGENT = {
  "claude-code": "claude",
  "gemini-cli": "gemini",
  "antigravity-transcripts": "antigravity",
  "antigravity-agent": "antigravity",
  app: "shared",
}
const LABEL = {
  "claude-ai": "claude.ai", chatgpt: "ChatGPT", cursor: "Cursor", "cursor-agent": "Cursor CLI",
  windsurf: "Windsurf", antigravity: "Antigravity", "copilot-cli": "Copilot CLI", "github-copilot-chat": "Copilot Chat",
  "lm-studio": "LM Studio", ollama: "Ollama", "claude-cowork": "Claude Cowork", "mistral-vibe": "Mistral Vibe",
  grok: "Grok Build", auggie: "Augment", aider: "Aider", goose: "Goose", crush: "Crush", continue: "Continue",
  kiro: "Kiro", factory: "Droid", "qwen-code": "Qwen Code", amp: "Amp", cline: "Cline", "roo-code": "Roo Code",
  "kilo-code": "Kilo Code", pi: "Pi", openhands: "OpenHands", kimi: "Kimi Code", codebuff: "Codebuff", zed: "Zed",
  shared: "Shared by an app", imported: "Imported",
}
// Chats on a website open there.
const URL = { "claude-ai": (id) => `https://claude.ai/chat/${id}`, chatgpt: (id) => `https://chatgpt.com/c/${id}` }

async function connect() {
  const sdk = await import("@soba-so/threads-sdk").catch(() => import("@soba-so/sdk/local"))
  const { connectThreads, threadsAvailable } = sdk
  if (!threadsAvailable()) throw Object.assign(new Error("Soba isn't on this computer."), { code: "not_installed" })
  return connectThreads({ app: APP })
}

function shown(t) {
  const i = t.id.indexOf(":")
  const runtime = i > 0 ? t.id.slice(0, i) : t.runtime
  const id = i > 0 ? t.id.slice(i + 1) : t.id
  const agent = AGENT[runtime] || runtime
  return {
    agent, id, thread: t.thread || null, title: t.title || "", cwd: t.folder || "",
    lastActive: Math.round(t.at) || 0, app: (t.apps && t.apps[0]) || null,
    // A newer Soba names each one and links a site's; an older one doesn't.
    label: t.name || LABEL[agent] || LABEL[runtime] || undefined,
    url: t.url || (URL[runtime] ? URL[runtime](id) : undefined),
  }
}

async function main() {
  const what = process.argv[2]
  if (what === "import") {
    process.stderr.write("With Soba, import an export in the Soba app; threads lists what Soba has.\n")
    process.exit(1)
  }
  let soba
  try {
    // Listing never waits on a question to the person: a yes already given answers at once.
    soba = what === "connect"
      ? await connect()
      : await Promise.race([connect(), new Promise((_, no) => setTimeout(() => no(Object.assign(new Error("Soba asked again: run `threads connect`."), { code: "not_allowed" })), 5000))])
  } catch (e) {
    if (what !== "connect" && (e.code === "not_allowed" || e.code === "declined" || e.code === "not_installed")) fs.rmSync(CONNECTED, { force: true })
    process.stderr.write(`${e.message}\n`)
    process.exit(e.code === "declined" ? 3 : e.code === "not_installed" ? 4 : 1)
  }
  try {
    if (what === "connect") {
      const said = { access: soba.access, folder: soba.folder ?? null, at: Date.now() }
      fs.mkdirSync(path.dirname(CONNECTED), { recursive: true })
      fs.writeFileSync(CONNECTED, JSON.stringify(said), { mode: 0o600 })
      process.stdout.write(JSON.stringify(said))
      return
    }
    const chats = []
    let cursor
    do {
      const page = await soba.list({ limit: 500, ...(cursor === undefined ? {} : { cursor }) })
      for (const t of page.threads) chats.push(shown(t))
      cursor = page.next
    } while (cursor !== undefined)
    process.stdout.write(JSON.stringify({ chats }))
  } finally {
    soba.close()
  }
}

// Exit only once stdout is written: a pipe takes a big answer in pieces, and
// exiting earlier cuts it off (at 64 KB on macOS).
const flushed = () => new Promise((r) => process.stdout.write("", r))
main().then(() => flushed().then(() => process.exit(0)), (e) => {
  process.stderr.write(`${e.message}\n`)
  process.exit(1)
})

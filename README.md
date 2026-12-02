# agent-threads

Every AI coding session on this machine, across agents, in one list: Claude Code, Codex, Gemini CLI and opencode. Find an old conversation, see which ones are running and how much memory they use, close the idle ones, reopen one in the right folder, and group them into workspaces.

```sh
npm install -g agent-threads
threads
```

In the screen, the bottom shows the last few turns of the thread you're on, and follows you as you move with ↑/↓, so you can skim many chats without opening any. `p` hides it or shows it again. `v` reads the thread in full: its last 40 turns, every word, paragraphs kept, opening at the end; ↑↓ and space scroll, Enter reopens it, Esc goes back. Threads are grouped by date (today, yesterday, this week, then by month); Shift+↓ and Shift+↑ (or `}` and `{`) jump a group at a time. Apple's Terminal doesn't pass Shift+↓/↑ on unless a profile key sends them (`\033[1;2B` and `\033[1;2A`), so there `}` and `{` are the keys.

You can use it as:

- **a CLI**, `threads`: an interactive screen, plus `--list`, `--json` and `--close`. Run `threads --help` to see the options.
- **a stable JSON interface** that agent development environments can read without knowing any agent's file formats.
- **a Node library**: `require("agent-threads")` gives you `collect`, `messages` (a thread's last turns), `close` and `resumeLine`.

It only reads each agent's own files. It changes only two things: it closes a running session (SIGTERM) when you ask it to, and it keeps its own workspaces in `~/.threads`. Node 18 or later, on macOS or Linux. No dependencies.

## Engines (optional)

An engine is any program that knows more about your chats than the agents' own files say: one id for a conversation that was carried from one agent to another, which app a chat is open in, or chats from agents `threads` can't read. If a `threads-engine` command is on your PATH (or `THREADS_ENGINE=<path>` names one), `threads` runs it and joins in what it says. Without one, `threads` works on its own. `THREADS_ENGINE=off` turns it off.

The engine prints JSON on stdout:

```jsonc
{ "chats": [ {
  "agent": "claude",              // threads' agent name: claude, codex, cursor, …
  "id": "6f6852c1-…",             // the agent's own session id
  "thread": "th_71bc…",           // optional: shared by a chat and its copies in other agents
  "title": "Invoice rounding",    // optional
  "cwd": "/Users/me/billing",     // optional
  "lastActive": 1767312000000,    // optional, ms epoch
  "app": "Terminal",              // optional: the app it's open in now
  "label": "Cursor"               // optional: the agent's display name
} ] }
```

- Chats that share a `thread` are in the same workspace: move one and the others follow.
- Chats from agents `threads` has no reader for are listed with what the engine gives. They can't be reopened from here.
- A chat with a `url` (one on a website) opens in the browser with Enter.
- An engine may also take `import <file>`: `threads import <file>` hands it the file, and it prints JSON like `{ "chats": 12, "name": "ChatGPT" }`, or fails with a message on stderr.
- The answer is kept in `~/.threads/engine.json` and asked for again in the background when it's more than 30 s old, so a slow engine doesn't slow the screen down.

### Soba

[Soba](https://soba.so) reads the chats of every AI app on your computer (Cursor, Windsurf, Antigravity, Claude Cowork, LM Studio and more, plus claude.ai and ChatGPT exports you give it), and knows when one conversation went on in another agent. If the Soba app is installed, threads can list what it knows:

```sh
threads connect      # Soba asks you, in its app; answer there
```

Soba is used only after you say yes, and you can take that back in Soba at any time; threads then stops using it. It's read through [`@soba-so/threads-sdk`](https://www.npmjs.com/package/@soba-so/threads-sdk) (MIT), installed with threads as an optional dependency; the Soba app it talks to isn't open source. Nothing leaves your computer. `THREADS_ENGINE` still wins over Soba, and Soba over a `threads-engine` on the PATH.

### Claude desktop, claude.ai and ChatGPT

Their chats live on the sites' servers (the ChatGPT app's local copy is encrypted), so they're brought in from each site's own export, through an engine that can import them:

1. **claude.ai** (and the Claude desktop app): Settings → Privacy → Export data. **ChatGPT** (and its app): Settings → Data controls → Export data.
2. A download link arrives by email. Save the zip.
3. `threads import ~/Downloads/<the export>.zip`, or, with Soba, import it in the Soba app

The chats then show in `threads`, and Enter opens one on the site. A new export of the same site replaces the last one.

## Agents

| Agent | `agent` | Reads | Live detection | Resume |
|---|---|---|---|---|
| Claude Code | `claude` | `~/.claude/projects/*/<id>.jsonl` | `~/.claude/sessions/<pid>.json` | `claude -r <id>` |
| Codex | `codex` | `~/.codex/sessions/**/rollout-*.jsonl`, and `.jsonl.zst` once Codex compresses them (Node 22.15+); names from `session_index.jsonl` | `codex` processes, matched by the open transcript, then by folder and start time | `codex resume <id>` |
| Gemini CLI | `gemini` | `~/.gemini/tmp/<project>/chats/session-*.jsonl` (and the older `.json`), folder from `.project_root` | `gemini` processes, matched to the newest chat in their folder | `gemini --resume <id>` |
| opencode | `opencode` | `~/.local/share/opencode/opencode.db` (needs Node 22.5+), and the older `storage/` JSON files | `opencode` processes, by `-s <id>`, else the newest chat in their folder | `opencode -s <id>` |

Planned: Cursor Agent (`~/.cursor/chats`). An [engine](#engines-optional) can list chats from any other agent.

Chats in temporary folders (`/tmp`, `/var/folders`) count as `automated`. What's read from a compressed Codex chat is kept in `~/.threads/codex-compressed.json` (readable only by you), so each is unpacked once. An app's instructions at the start of a chat (as agent managers add) are left out of its title.

In the list, each agent is a mark in its colour: ✻ Claude, ◎ Codex (and ChatGPT), ✦ Gemini, ▣ opencode, ◆ Cursor, ≋ Windsurf, ▲ Antigravity; others by their first letter. `threads --agents` shows the key. `THREADS_NAMES=1 threads` shows names instead.

## JSON contract (`threads --json`)

The output is an array, with live threads first and then the most recently active. Each item looks like this:

```jsonc
{
  "agent": "claude",              // adapter name
  "id": "6f6852c1-…",             // the agent's own session id
  "origin": "you",                // you | copy | app | automated (see below)
  "thread": "th_71bc0cdee58beb8528", // the engine's thread id, or null
  "app": "Terminal",              // app a running thread is open in, from the engine, or null
  "workspace": "Billing",           // workspace name, or null
  "workspaceId": "k3x9q2",        // stable id, or null
  "project": "ai",                // basename of cwd
  "cwd": "/Users/me/ai",
  "branch": "main",               // "" when unknown
  "title": "…",
  "lastPrompt": "…",              // last user message
  "lastSaid": "…",                // last agent message
  "lastActive": "2026-12-02T13:52:05.523Z",
  "minutesSinceActive": 0,
  "file": "/…/transcript.jsonl",  // null if there is no transcript yet
  "resume": "cd /Users/me/ai && claude -r 6f6852c1-…",  // shell line, or null
  "resumeArgv": ["claude", "-r", "6f6852c1-…"],         // run in cwd; null if not resumable
  "self": false,                  // true for the session that ran this command
  "live": [{ "pid": 20971, "kind": "interactive", "rssBytes": 0, "childRssBytes": 0 }]
}
```

### Who started a thread (`origin`)

| `origin` | Meaning | How it's detected |
|---|---|---|
| `you` | A person started it in the CLI, an IDE or the agent's app | default |
| `copy` | Mirrored from another agent by a handoff tool | Codex `originator` is one you list in `THREADS_COPY_ORIGINATORS` or `copyOriginators` in `~/.threads/config.json` |
| `app` | An app drove the agent through its SDK (e.g. a chat app built on it) | Claude `entrypoint: sdk-*` |
| `automated` | A script or test run | Codex `originator: "codex_exec"`; Claude `sdk-*` in a temp folder |

Only `you` threads are listed by default; running threads always are. `--all` (or `^a` in the screen) includes the rest.

Fields are only ever added, never renamed or removed. Filter with `--all`, `--agent claude,gemini`, `--live`, `--idle <min>`, `--search "<words>"` and `-n <closed per agent>`.

## Workspaces

Workspaces group threads, for example by client, product or kind of work. They live in `threads`' own file, `~/.threads/workspaces.json` (set `THREADS_HOME` to move it), and nothing in any agent's files changes. A thread is in at most one workspace, in one of two ways:

- **By hand:** you moved it there, or you kept it out of every workspace.
- **By folder:** its `cwd` is inside one of the workspace's folders. If several folders match, the deepest one wins.

A move by hand always wins over a folder.

In the screen, workspaces are a sidebar on the left. Press ← to go to it, ↑↓ to pick one and → to see its threads. In the thread list, `m` moves the selected thread (press `tab` in that menu to bring its whole folder along) and `n` creates a workspace. In the sidebar, `r` renames and `d` deletes the selected workspace. ←/→ step between three states: in the sidebar, in the list with the sidebar showing, and in the list with it hidden. So → twice from the sidebar hides it, and ← twice from a hidden sidebar brings you back into it. `s` also hides or shows it. While it's hidden, the header names the workspace you're in. `[` and `]` make it narrower or wider. Both are remembered in `~/.threads/ui.json`. Other keys: `/` searches, `enter` opens a thread, `x` closes a running one, `l` shows running threads only, `a` shows copies, and `q` quits. From the shell:

```bash
threads ws                                  # list workspaces (--json for tools)
threads ws new Billing --folder ~/code/billing
threads ws add Billing 6f6852c1             # by hand; "none" keeps a thread out of all
threads ws auto 6f6852c1                     # undo: back to grouping by folder
threads ws folder Billing ~/code/invoices     # --remove to undo
threads ws rename Billing "Billing app"
threads ws rm "Billing app"                  # ungroups its threads, nothing else
threads --json --workspace Billing            # "none" for threads in no workspace
```

### Sorting with Claude

Press `o` in the screen, or run `threads ws sort`, and Claude proposes a workspace for each unsorted thread you started. It prefers your existing workspaces, may suggest a few new ones where at least 3 threads share a theme, and leaves a thread unsorted when it isn't sure. Nothing changes until you accept:

- **In the screen,** the proposal opens in the list pane with everything ticked. `space` ticks or unticks a thread (on a heading, the whole group), `enter` files the ticked ones, and `esc` discards. While Claude works (usually 10–30 seconds) the list stays usable, and `c` cancels.
- **For one workspace,** select it and press `o` (an empty one offers this in the list): Claude looks through your 300 most recent unsorted threads and suggests only the ones that belong in it, judging mostly by its name and any folders and threads it already has. You tick them the same way.
- **To talk it through,** each workspace has its own chat with Claude, at the top of its list (All has one too). Press `c`: the first time it starts, after that it carries on where you left off. It opens that knows that workspace's threads, your other workspaces and your unsorted threads, and can move threads, and make, rename or delete workspaces, with `threads`' own commands (the only thing it's allowed to run). It asks before big changes. Quit it to come back to the list.
- **From the shell,** `threads ws sort` prints the proposal. `--apply` asks again and files it, `--no-new` keeps to existing workspaces, `--model` picks the model (default `sonnet`), `-n` caps how many threads are sent (default 150), and `--json` prints the proposal as JSON.

Only short descriptions are sent to Claude, through your own `claude` login: each thread's title, folder, and its latest ask and reply, cut to about 140 characters each, plus your workspace names with a few example titles. It runs through your `claude` CLI with no tools, no MCP servers, none of your settings or hooks, and no transcript saved, in an empty temporary folder. Threads it files count as moved by hand, so `threads ws auto <id>` undoes one.

Other tools can read the file directly, or use `require("threads").workspaces`. Every change re-reads the file and replaces it in one step, so two writers don't corrupt it.

## Adding an agent

Add `lib/adapters/<name>.js` that exports `{ name, label, threads({ table, limit, all }) }`, and register it in `ADAPTERS` in `lib/core.js`. `threads()` returns rows in the model documented at the top of `lib/core.js`:

- Include every live session.
- Include up to `limit` of the most recent closed sessions. Unless `all` is set, count and include only those with `origin: "you"`.
- Set `origin` on every row.
- Set `resume` to `null` when the agent can't reopen a session by id.

The helpers in `lib/util.js` cover processes, cwd, reading the head and tail of a transcript, and walking directories.

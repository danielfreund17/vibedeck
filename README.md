# VibeDeck

A lean macOS terminal built for running many coding agents at once — organized in two dimensions, with every tab showing what's going on in it.

![VibeDeck: scopes in the top bar, tagged session tabs with PR and ticket status in the sidebar](docs/images/sidebar-tags.png)

- **Scopes** (top bar) — one per project/folder. Switching scopes swaps which sessions you see.
- **Sessions** (sidebar) — terminal tabs within the active scope. Run whatever you like in them: a shell, a coding agent (Claude Code, pi, …), a dev server.

Each session is your login shell running on its own pty, wired straight to the terminal — the same way a native terminal (Warp/iTerm/VS Code) works — so rendering is clean and fast, and modern TUIs behave exactly as they would anywhere else.

> A session's scope is an organizational label (its default working directory). It does **not** sandbox the session — any session can still touch any file on your machine.

## Features at a glance

| | |
|---|---|
| ♛ **Scope Orchestrator** | One pinned "king" session per scope (`⌘0`) that sees every worker tab's status, reads transcripts/output, spawns workers, sends prompts, tags tabs, and waits for completions |
| 🔔 **Needs-attention highlight** | A tab lights up when something changes while you're elsewhere — its agent finished or is asking you something, a PR's CI failed — and resets once you look |
| 🏷️ **Session tags** | Mark tabs `in progress`, `needs review`, `needs QA`, `blocked`, … or your own tags; filter the sidebar by tag |
| 🔀 **PRs & tickets on every tab** | Each tab shows the PRs its agent opened (with live CI / review state) and the tickets it worked on |
| 💾 **Agent session snapshots** | Remembers which pi / Claude Code conversation runs in which tab and brings them all back after a quit or reboot |
| ⌨️ **Command palette** | ⌘⇧P for every action; ⌘P to fuzzy-find and open repos |
| ✍️ **Auto-named tabs** | Tabs name themselves from the terminal title — with the pi extension, from the first meaningful prompt (double-click to rename) |
| 🖼️ **Agent-friendly terminal** | ⇧⏎ newlines, paste an image as a file path, ⌘-click links, kitty keyboard protocol |

## Scope Orchestrator

When a project has ten tabs running in parallel, you want one place that sees the whole board and can kick off or nudge work for you. Every horizontal scope gets one optional pinned **Orchestrator** tab at the top of its sidebar (`⌘0`, or click **♛ Orchestrator**).

It's a normal terminal running **pi**, **Claude Code**, or any agent you prefer — wired to VibeDeck over a local, token-authenticated Unix socket (`vibedeck-ctl`, automatically on `PATH` inside VibeDeck):

- **Rich scope brief** — `vibedeck-ctl brief` gives a one-shot dossier of every worker tab (live **and** stopped): its goal, latest conclusion, tags, attention, ticket titles, PR titles + CI/review state, and recently edited files — built deterministically from an incremental stripped transcript index (zero extra LLM calls).
- **Instant full-history search** — `vibedeck-ctl search <query> [--regex] [--archived]` searches across all tabs in the scope (names, tags, ticket/PR titles, URLs, and full conversation history) in milliseconds, returning ranked tabs with turn numbers and snippets.
- **Inspect any tab** — `vibedeck-ctl read <target> [--grep PATTERN] [--around TURN] [--terminal]` reads recent turns, jumps straight to a matching turn in a long session (even on stopped tabs), or reads the ANSI-stripped terminal tail.
- **Trigger & reply** — `vibedeck-ctl send <target> <message>` sends instructions to a worker tab:
  - for **`pi` tabs** (with the companion extension), messages go through native `pi.sendUserMessage()` (`--follow-up` or `--steer`), even while `pi` is busy;
  - for **Claude Code** and plain shells, messages are sent idle-safely via bracketed paste (refusing if the tab is busy, waiting on a prompt, or currently focused by you unless `--force` is passed).
- **Spawn & organize** — `vibedeck-ctl spawn [--name ...] [--agent pi|claude|shell] [--tag ...] [--prompt ...]`, plus `tag`, `untag`, `rename`, `focus`, and `close`.
- **Event-driven waiting** — `vibedeck-ctl wait [target ...] [--all] [--timeout SECS]` wakes up as soon as a worker finishes, asks a question, or exits (no polling).

**Quick launch:** `⌘⇧P` → **Start Orchestrator with pi** or **Start Orchestrator with Claude Code** opens the pinned tab and launches the agent with VibeDeck's built-in orchestrator instructions (for `pi` with the companion extension, running plain `pi` inside the Orchestrator tab injects those instructions automatically).

**Local customization (gitignored):** add an optional `orchestrator` block to `local/config.json` (see `examples/local/`) to auto-launch your preferred agent, choose the default worker agent, or append team/stack-specific workflow instructions via `promptFile`:

```jsonc
{
  "orchestrator": {
    "command": "pi",
    "workerAgent": "pi",
    "promptFile": "./orchestrator.md"
  }
}
```

**Guardrails:** each Orchestrator is scoped strictly to its own horizontal scope; worker tabs have read-only access by default (`status` / `read`), while mutations (`send`, `spawn`, `tag`, `close`) are restricted to the Orchestrator tab.

## Needs attention

With a dozen agents working in parallel, it's easy to forget which tab you owe a visit. VibeDeck highlights a tab when something changed in it **while you weren't looking**, and clears the highlight once you've looked — until the next change.

- **What counts as a change**
  - the agent **finished** (pi with the [companion extension](#install--run), Claude Code — read from its title spinner);
  - the agent is **asking you something** — a question or confirmation dialog in pi (orange dot);
  - the tab **rang the bell** or sent a desktop notification (BEL, OSC 9 / 99 / 777 — e.g. Claude Code with its notification channel set to *Terminal Bell*);
  - anything else (a build, a plain shell, an agent without state reporting) **streamed output for a few seconds and went quiet**;
  - one of its **PRs or tickets changed state**: CI failed or passed, changes requested, approved, merged, closed.
- **Where it shows:** the tab's status dot turns yellow — orange when the agent is asking you something (hover it for what happened and when), a count on the scope chip in the top bar (so you see flagged tabs in other scopes too), and the Dock badge.
- **Reviewed = looked at it:** showing the tab for about a second with the window focused (flicking past with ⌘⇧\\ doesn't count), or typing into it.
- **⌘J** — jump to the tab that has waited longest for a look. ⌘⇧P → **Mark All Tabs as Reviewed** clears everything.
- Highlights live in memory only; they don't survive a restart (the shells don't either).

## Session tags

When a dozen agents are running, the question is *which ones need me?* Tags answer it at a glance: colored pills on each tab's second line.

![Add Tag picker listing the default tags with how many tabs use each](docs/images/add-tag.png)

- **Add Tag…** (⌘⇧P) — pick from the shared tag list. Type to search; the closest match is preselected.
- **Starts with a useful list:** `exploration`, `in progress`, `needs review`, `needs QA`, `needs monitoring`, `done monitoring`, `blocked`, `done` — each with its own color.
- **Make your own:** type a name that doesn't exist yet and press Enter — it's created, added to the list for every tab, and given a stable color.

  ![Typing a new tag name offers to create it](docs/images/create-tag.png)

- **Remove a tag** — hover a pill and click its **×**, or ⌘⇧P → **Remove Tag…**.
- **Filter Tabs by Tag…** — show only the tabs with one tag (e.g. everything that `needs QA`). Switching sessions (⌘⇧' / ⌘⇧\\, ⌘1–9) stays within the filtered tabs; **Show all** clears it.

  ![Sidebar filtered to the two tabs tagged needs QA](docs/images/filter.png)

- **Delete Tag from List…** — retire a tag everywhere (asks first if tabs still use it).
- Tags are saved with your layout and in agent session snapshots, so they survive restarts and restores.

## PRs & tickets per tab

An agent tab rarely maps to one branch: it `cd`s into worktrees inside subshells, opens PRs in three repos, or delegates work that lands as a PR somewhere else. So VibeDeck doesn't guess from the tab's directory — it tracks **what the agent actually did**:

- **PRs** — every PR the agent opened (`gh pr create`, or a GitHub MCP `create_pull_request` tool), read from the agent's own transcript (pi and Claude Code).
- **Tickets** — ids your [ticket trackers](#ticket-trackers) recognise in the agent's shell commands and their output (optional).

Each tab gets up to two chips with live status, most urgent first — `CI ✗`, `changes requested`, `CI …`, `open`, `approved`, `draft`, then `merged` / `closed`. A ticket chip rolls up its PRs: `ABC-123 · 3 PRs · CI ✗`. Click a chip to open it (tickets with PRs open the list); finished work only shows when nothing live is left.

- Status comes from your local `gh` CLI (one batched GraphQL call, every 2 min for open PRs and right after `gh pr merge/ready/…` or `git push` in that tab).
- ⌘⇧P → **Show Work Items…**, **Attach PR or Ticket…** (e.g. a PR a remote agent opened), **Detach PR or Ticket…** (it won't come back automatically), **Refresh PR & Ticket Status**.
- From inside a tab — any agent or script — `vibedeck-attach <PR URL | ticket id> …` does the same as **Attach** (`integrations/bin/vibedeck-attach`; put it on your `PATH`).

### Ticket trackers

Ticket support is configured per machine, in a **local config folder that's never committed** (like a `.env`). Copy the example and edit it:

```bash
cp -R examples/local local    # gitignored; `npm start` reads ./local
```

`npm run install-app` links `~/Library/Application Support/vibedeck/local` to the checkout's `local/`, so the installed app uses it too (or set `VIBEDECK_CONFIG_DIR`). `local/config.json`:

```jsonc
{
  "trackers": [
    {
      "name": "jira",                       // [a-z0-9_-]; refs are stored as "jira:ABC-123"
      "label": "{id}",                      // chip text
      "url": "https://acme.atlassian.net/browse/{id}",
      "id": "^([A-Z][A-Z0-9]+-\\d+)$",      // what "Attach…" accepts (first capture group = id)
      "detect": {
        "command": ["\\bjira\\s+issue\\s+view\\s+([A-Z][A-Z0-9]+-\\d+)"],   // regexes on shell commands
        "output": [{ "when": "\\bjira\\s+issue\\s+create\\b", "match": "/browse/([A-Z][A-Z0-9]+-\\d+)" }]
      },
      "resolve": "./resolve-jira.js",       // optional, relative to the config folder
      "watch": ["~/.cache/my-tool/state.json"], // optional: re-resolve when these change
      "refreshSeconds": 300
    }
  ]
}
```

A **resolver** is any executable (`.js` files run with VibeDeck's bundled Node) that turns ids into details. It gets `{"tickets": ["ABC-1", …]}` on stdin and prints `{"tickets": {"ABC-1": {"title": "…", "state": "In Review", "url": "…", "prs": ["https://github.com/o/r/pull/7"], "done": false}}}` — every field optional. `prs` lets a ticket pull in PRs that were opened elsewhere (by CI, a teammate, a remote agent). Config errors show up in the app's log and never break the terminal; without a config, VibeDeck just tracks PRs.

## Agent session snapshots

Quitting VibeDeck (or rebooting) kills the shells — but VibeDeck remembers which **pi** / **Claude Code** conversation was running in which tab and offers to resume them all on the next launch.

![Launch prompt offering to restore 6 agent sessions, with one skipped because its worktree is gone](docs/images/restore-offer.png)

- **When:** once a day (checked every 15 min while the app runs), on quit (before the shells are killed), and on demand — ⌘⇧P → **Save Session Snapshot**. Empty snapshots (no agents running) are never written, so a fresh launch can't shadow a good one.
- **Restore:** on launch VibeDeck offers to restore the latest snapshot; any time later use ⌘⇧P → **Restore Latest Snapshot…** (or **Restore Snapshot…** to pick an older one). Each tab's shell types `cd <dir> && pi --session <id>` / `claude --resume <id>`, starting tabs ~1s apart. Tabs already running an agent are skipped, closed tabs are recreated (with their names and tags), and missing worktrees/session files are reported.
- **Flags:** `--dangerously-skip-permissions`, `--permission-mode`, `--model`, `--agent` (Claude) and `--provider`, `--model`, `--thinking` (pi) carry over; nothing else does (no prompts, no `--api-key`).
- **How agents are identified:** VibeDeck finds the agent process under each tab's shell. Claude Code's own `~/.claude/sessions/<pid>.json` gives the session id (resumed from the project directory recorded in its transcript); pi needs the companion extension (`integrations/pi/vibedeck-session-title.ts`), which registers its session in `<userData>/agent-registry/`. pi sessions started before the extension was installed need a `/reload` to be captured.
- **Storage:** `<userData>/snapshots/*.json` (last 14 daily + last 10 of each other kind).
- **Snapshot a running VibeDeck from outside** (e.g. before upgrading from a build without on-quit snapshots): `node scripts/snapshot-running.js`.

## Command palette

Two palettes, both fuzzy-searched:

- **⌘P — repos.** Register a **parent folder** like `~/git-repos` once, then fuzzy-search every git repo under it and press Enter to open it as a scope.
- **⌘⇧P — commands.** Tags, snapshots, rename, PRs & tickets — everything that isn't a keyboard shortcut lives here.

![Command palette filtered to "tag"](docs/images/command-palette.png)

## Persistence

VibeDeck remembers your **layout** — scopes, session names, tags, and working directories — and restores it on the next launch, reopening a fresh shell in each session's directory. The shells themselves do **not** survive quitting the app: a process running in a session dies on ⌘Q. Agent conversations come back through [snapshots](#agent-session-snapshots); for anything else that must keep running across a restart, start `tmux` (or `screen`) inside a session yourself.

## Requirements

- macOS (developed/tested there; Linux likely works with minor tweaks)
- [Node.js](https://nodejs.org) 18+

## Install & run

```bash
npm install     # installs deps, rebuilds node-pty for Electron, vendors xterm assets
npm start
```

Open a repo as a scope with `⌘P` (or the `+` in the top bar), or open any folder manually. Then add sessions with **+ New session** in the sidebar (or ⌘T).

Optional: symlink the pi companion extension so pi sessions get auto-named tabs, snapshot support, PR/ticket tracking, and precise "finished / asking you" highlights:

```bash
ln -s "$PWD/integrations/pi/vibedeck-session-title.ts" ~/.pi/agent/extensions/
ln -s "$PWD/integrations/bin/vibedeck-attach" ~/.local/bin/   # optional: attach PRs/tickets from a tab
```

## Build a macOS app

One command — build, install to `/Applications`, and launch:

```bash
npm run install-app
```

Or step by step:

```bash
npm run icon                  # (re)generate build/icon.icns from build/icon.svg — optional
npm run dist                  # -> dist/VibeDeck-<version>-arm64.dmg  (unsigned)
bash scripts/install-app.sh   # copy the built app into /Applications + launch
```

Prefer to install by hand? Open the `.dmg` and drag **VibeDeck** to Applications. The build is **unsigned**; a *downloaded* copy may be blocked on first launch — right-click the app → **Open** once, or run `xattr -dr com.apple.quarantine /Applications/VibeDeck.app`. (A locally built copy isn't quarantined.)

## How it works

```
Electron renderer (UI)  ──IPC──►  main process  ──►  node-pty  ──►  your login shell
   scopes × sessions                pty manager                       (zsh -l, in the scope's dir)
```

- Each session is a login shell on a dedicated pty; the terminal (xterm.js) talks straight to it — no multiplexer in between.
- The app owns the scope→session model (including the tag list and each tab's tags) in `state.json` in Electron's userData dir. That layout persists; the shells don't.
- The main process tails each tab's agent transcript (found the same way as for [snapshots](#agent-session-snapshots)) for PRs and tickets; the renderer stores them per tab in `state.json`. GitHub status uses your `gh` CLI (VibeDeck adds Homebrew paths, since apps launched from Finder get a bare `PATH`); failures show on the chip instead of hiding it.
- The optional `integrations/pi/vibedeck-session-title.ts` companion extension lets pi emit contextual terminal titles (so VibeDeck can auto-name tabs from the first meaningful prompt) and register its session for snapshots and PR/ticket tracking.
- VibeDeck speaks the [kitty keyboard protocol](https://sw.kovidgoyal.net/kitty/keyboard-protocol/) so modified keys (like Shift+Enter) reach apps unambiguously, and ⌘V pastes a clipboard **image** as a temp-file path so agents can attach it.

## Keyboard

- `⌘P` — repo palette (search repos under your parent folders, open as a scope)
- `⌘⇧P` — command palette (tags, snapshots, rename, PRs & tickets, …)
- `⌘T` — new session in the active scope (or `Ctrl`+`Shift`+backtick, VS Code style) · `⌘W` — close the active session
- `⌘0` — open or focus the active scope's **Orchestrator** tab
- `⌘1`–`⌘9` — jump to a worker session in the active scope (within the tag filter, if one is on)
- `⌘⇧[` / `⌘⇧]` — previous / next scope (the top bar)
- `⌘⇧'` / `⌘⇧\` — previous / next session (the sidebar)
- `⌘C` / `⌘V` — copy the selection / paste · `⌘A` — select all
- `⇧⏎` (Shift+Enter) — insert a newline instead of submitting (works in Claude Code, pi, and any app that speaks the keyboard protocol)
- **Paste an image** — copy an image (screenshot, browser "Copy Image", …) and `⌘V`: VibeDeck saves it to a temp PNG and types the path, so Claude Code / pi attach it (like a drag-and-drop)
- `⌘`+click a terminal URL (`Ctrl`+click off macOS) — open the link in your default browser
- Drag session tabs in the sidebar to reorder them
- Double-click a scope or session tab to rename it (or ⌘⇧P → **Rename Current Tab…**)

## Roadmap

- Let agents set their own tab's tags (e.g. `needs review` when a PR opens)
- Opt-in persistent sessions (reattach a background shell across restarts)
- Split panes within a session
- Drag to reorder scopes
- Configurable theme and font

## License

MIT — see [LICENSE](LICENSE).

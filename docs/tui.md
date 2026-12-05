# pocket-tui: Pi Pocket in a terminal

`pocket-tui` is a modern terminal client for a Pi Pocket server. It is a daily-driver companion to the web app: the server runs the sessions as usual, and the web app and `pocket-tui` can open the same session at the same time — both see every message, streaming reply, tool call, approval, subagent, and person present.

It is designed for [Rex](https://www.superlogical.com/rex/docs/what-is-rex) panes from 40 columns (iPhone) to 200+ columns (desktop), and works in any modern terminal or multiplexer (`tmux`, Ghostty, kitty, iTerm2, Alacritty, WezTerm).

## Install and run

`pocket-tui` ships with Pi Pocket:

- From an npm install: `pocket-tui` is on your `PATH`.
- From a git checkout: run `node bin/pocket-tui.js`.

```sh
pocket-tui login                           # once: paste an invite or sign-in link
pocket-tui                                 # open the session picker
pocket-tui --session 12                    # open session #12 directly
pocket-tui --url http://127.0.0.1:8080     # connect to a specific server
pocket-tui --no-mouse                      # leave the mouse to the terminal
pocket-tui logout                          # forget the saved sign-in
```

Server selection order: `--url`, then `PI_POCKET_URL`, then the server from your last `pocket-tui login`.

### Options and environment variables

| Flag / env                                                  | Default                          | Purpose                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--url URL` / `PI_POCKET_URL`                               | last `login`                     | Base URL of the Pi Pocket server (HTTPS required for non-loopback hosts by default)                                                                                                                                                                              |
| `--allow-insecure-http` / `PI_POCKET_ALLOW_INSECURE_HTTP=1` | off                              | Allow plain `http://` to a non-loopback host (use only on a trusted private network or tunnel)                                                                                                                                                                   |
| `--session ID`, `-s ID`                                     | picker                           | Open session `#ID` immediately                                                                                                                                                                                                                                   |
| `--mouse` / `--no-mouse` / `POCKET_TUI_MOUSE=1\|0`          | on                               | Mouse capture. On: the wheel scrolls the transcript and a drag selects text in the app (hold `Shift` while dragging for the terminal's own selection). Off: the mouse is the terminal's, the wheel does nothing in the app, and you scroll with `PgUp` / `PgDn`. |
| `--clipboard MODE` / `POCKET_TUI_CLIPBOARD`                 | `terminal` over SSH, else `both` | Clipboard copy policy: `terminal` (OSC 52 only, 100 KiB cap; requires `set -s set-clipboard on` in tmux), `native`, `both`, or `off`.                                                                                                                            |
| `POCKET_TUI_KEYS`                                           | defaults                         | Optional JSON object remapping action IDs to key patterns (e.g. `{"openModelPicker":["alt+m"]}`).                                                                                                                                                                |
| `PI_POCKET_TOKEN`                                           | saved file                       | Bearer token (must be paired with `PI_POCKET_URL`; stripped from the environment at startup)                                                                                                                                                                     |
| `COLORTERM`                                                 | auto                             | `truecolor` / `24bit` enables 24-bit Tokyo Night colors; otherwise falls back to 256-color                                                                                                                                                                       |
| `POCKET_TUI_THEME`                                          | auto-detect                      | Optional `dark` or `light` override for the user-message band tint when a multiplexer hides terminal color queries (`OSC 11` / DEC mode 2031)                                                                                                                    |
| `NO_COLOR`                                                  | unset                            | Disables all ANSI color escape codes                                                                                                                                                                                                                             |
| `POCKET_TUI_STATUS=1\|0`                                    | auto-detect                      | Force OSC 7501 Program Status reports on or off without querying the terminal                                                                                                                                                                                    |
| `POCKET_TUI_HERDR=0`                                        | auto (inside Herdr)              | Disable Herdr agent state and resume reporting when running inside a Herdr pane                                                                                                                                                                                  |

## Sign in

`pocket-tui login` asks you to paste one of:

- **An invite link** (`…/join/<code>`) from Menu → Invite in the web app. `pocket-tui` asks for your name and redeems the invite once.
- **The owner sign-in link** printed by Pi Pocket at startup (`…/login?token=…`).

Nothing echoes while you paste. After verifying with `/api/me`, `pocket-tui` saves the token to `$XDG_CONFIG_HOME/pocket-tui/credentials.json` (default `~/.config/pocket-tui/credentials.json`) with mode `0600` inside a verified private mode `0700` directory (on POSIX, symlinked or group/world-accessible directories and files are refused; on Windows, privacy relies on your `%USERPROFILE%` NTFS ACLs).

You can pass a plain server URL or a one-time invite link (`pocket-tui login https://host/join/abc123`), but `pocket-tui login` refuses sign-in links that carry a reusable token on the command line and directs you to the hidden prompt instead.

If the server rejects your sign-in (`401`), `pocket-tui` immediately clears all in-memory drafts, queued retries, stashed drafts, and cached views so nothing can carry over to another account; run `pocket-tui login` again and press `r` to reconnect.

## Screens and overlays

### Start screen & session picker

- Launching `pocket-tui` without `--session` opens immediately on a calm, non-scrolling **Start screen**:
    - **Brand block** (panes of at least 36 rows, or 30 to 35 rows when the list fits without scrolling): a compact rounded `π` mark and "Pi Pocket" wordmark with one quiet metadata line showing the server host, signed-in person, and Pi Pocket version when known. Shorter panes (such as 80×24) keep the one-line header bar.
    - **Needs you:** up to 4 active sessions waiting on you (approvals/questions first, then failed; newest first inside each). Omitted completely (no heading or filler text) when empty.
    - **Recent:** the most recently updated other active sessions, filling up to 9 numbered rows in total (fewer on very short panes so the start screen never scrolls). Rows stay calm in place during live updates and only re-sort when the "Needs you" set changes.
    - **Direct keys:** press `1`–`9` to open any painted row immediately (resolved against the last painted frame so live reorders never open the wrong session), `↑`/`↓`/`j`/`k` + `Enter` to navigate, `s` / `Tab` / `g` for the full session list, `/` to jump directly into full-list filter mode, `n` / `Ctrl+N` for a new session, `m` / `.` for the action menu, `?` / `F1` for help, and `q` / `Ctrl+C` / `Ctrl+D` to quit.
- Pressing `s` (or `Ctrl+O` / `/resume` from inside a session) opens the **full session picker**:
    - **Summary line:** one-line live tally of active sessions that need attention (`waiting`, `failed`, `limited`, `working`, `done`) in the status palette, or a calm `All quiet` line when nothing needs attention.
    - **Session list:** aligned columns with live state indicators (`!` waits on you, `●` working, `◐` provider limit wait, `✗` failed, `◆` finished/unseen, `◌` archived, `·` idle), grouped by **Recent** (`Today`, `Yesterday`, `This week`, `This month`, `Earlier`) or **Folders** (`g` or `Tab` toggles).
    - **Preview pane** (wide panes of 110+ columns, on both start screen and full list): a quiet right-hand panel that follows the selected session immediately using only the session list already in memory (title, state, tail-shortened `~` folder & worktree paths, branch, model, age, queued count, subagents, running tasks, people here, and any pending approval/question or failure text; unknown fields are omitted).
    - **Empty & no-match states:** a centered block with quick-start keys (`n` / `Ctrl+N`, `?`) when there are no sessions, or a clear no-match message with `Esc` to clear the filter.
- Press `/` to enter **filter mode** and fuzzy-filter across session number, title, and folder (`Esc` clears and exits filter mode; pressing `Esc` again with an empty filter goes back to the session you came from, or to the start screen when none was open; search also matches archived sessions).
- Press `m` (or `.`) to open the **action menu** with phone-friendly single-key shortcuts (`n` new session even when the list is empty, `r` rename, `x` archive/unarchive with confirmation, `a` toggle archived, `g` toggle grouping, `/` filter, `?` help, `q` quit). Desktop shortcuts (`Ctrl+N`, `Ctrl+R`/`F2`, `Ctrl+X`, `Ctrl+A`, `Ctrl+D`, `Tab`) also work directly.
- Switching between sessions remembers your scroll position for each session during the run.

### New session overlay (`Ctrl+N`)

Lists the current session's folder, your server-synced favorite folders (`★`), recent folders (`↺`), and subdirectories browsed live via `GET /api/fs`. Type a path directly, press `Tab` to complete/enter folders, press `Ctrl+W` to toggle creating a git worktree, and press `Enter` to start the session with your default model.

### Session view

- **Header:** one calm Tokyo Night surface bar with session title, git branch (`⎇`), shortened `~` folder, and active model chip. Gracefully hides secondary fields down to 40 columns.
- **Transcript:**
    - **User-message anchor band:** each person's message anchors its turn with a full-width tinted band (dark or light tint matched to the terminal's background via DEC mode 2031 / OSC 11, or `POCKET_TUI_THEME`), one column of padding, an accent bar (`┃`) at the left, bold text, muted `HH:MM` timestamp (and author name in shared sessions) at the right, and attachments/states inside the band, with one blank line above and below. When the terminal color scheme is unknown, in 256-color mode, or with `NO_COLOR`, the band falls back to the bar, bold text, and a `You` label line (never painting a dark band on a light terminal). Drag-selecting across the band copies the message text without padding spaces or the bar character.
    - **Sticky turn line:** when the current turn's user message scrolls above the viewport, one line pins directly under the header with the bar, the start of that message cut at a word boundary (`…`), and the muted time at the right. It updates across turns, disappears when the message is visible or at a turn start, stays steady while Pi streams, and jumps back to that message on click or `Enter` (`Shift+Tab` focuses it from the transcript).
    - **Turn jumping:** press `[` / `]` in transcript focus (or `Alt+PgUp` / `Alt+PgDn` from the composer) to jump to the previous or next person's message at the top of the viewport.
    - **Assistant prose & timestamps:** Pi's progress notes and final answers keep the normal text color with one blank line above and below, rendering full Markdown (headings, lists, quotes, width-fitting tables, inline code, and syntax-highlighted fenced code blocks). Timestamps appear only on the person's message and on the last prose block of a finished turn.
    - **Activity groups:** runs of thinking and tool calls between pieces of Pi's prose fold into one muted summary line aligned with Pi's text using the same wording as the web app (`▸ Ran 9 commands, read 1 file, used the browser · 3 failed · 1m52s`), with the failed count in error color only when non-zero. Empty thoughts never show; a thought-only run folds into the next activity group of the same turn when one follows directly (and a lone non-empty thought before prose opens straight to its words).
    - While Pi still works in a group, the folded group line shows a quiet spinner and count so far, with only the single current step directly underneath (no blank line between them); finished steps fold into the count. Failed steps stay folded inside the group count rather than forcing the group open.
    - Open or close a group with `Enter`, `→` / `←` (in transcript focus), or `Alt+E` / `Ctrl+E`. Inside an open group, each step is one line with a state mark, tool name, shortened description (trimmed shell command, tail-shortened path, or browser action + target), and duration. Press `Enter` or `v` on a step for the scrollable **full-entry detail pager** (fetching untruncated arguments/output on demand), or `e` / `Space` / `Alt+E` to expand the step inline.
    - Web-only results (artifacts, designs, browser panel, `ui` cards, images) show their clickable `web:` OSC 8 link in the detail view of a step and once in the session footer (never repeated under steps in open groups). Bare URLs in messages and notices are also OSC 8 hyperlinks.
    - `/find` (`Alt+F`) searches inside folded activity groups too: jumping to a match opens its group and selects the matching step.
    - Long sessions connect on protocol 6 (newest entries first, incremental `orderFrom` deltas) and page earlier entries automatically as you scroll up (`PgUp` / `Ctrl+Home` / selecting near top) without losing your scroll anchor.
- **Status line:** one quiet priority-ordered line above the composer showing run state / spinner, waiting counts, `↓ Latest · Ctrl+End` when scrolled up, busy send mode (`mode: steer` / `queue` / `interrupt`, shown only while Pi works and you have typed, have a queue, or pressed `Ctrl+T`), running `!` shell count, muted context % and cost, queued count, active subagents, running background tasks, and who is here or typing (the active model stays in the header without repeating below).
- **Waiting card:** lists every pending tool approval and `ask` question card (`←`/`→` or `[`/`]` switches between multiple pending cards), marks who must act and disables ineligible actions, supports `y`/`n` for approvals and arrows/`Space`/`Enter`/`Ctrl+D` for `ask` forms (with masked input for `secret` fields and non-empty validation).
- **Composer:**
    - Multi-line input: `Enter` sends; `Shift+Enter`, `Alt+Enter`, `Ctrl+J`, or `\` + `Enter` inserts a newline (so multi-line works in Rex, `tmux`, and every terminal).
    - While Pi works, `Ctrl+T` (or `/mode`) cycles delivery mode: `steer` (default), `queue` (`followUp`), or `interrupt`.
    - Press `Ctrl+Q` (or `/queue`) to open the **Queue overlay** to edit, withdraw, toggle steer/queue, or send held messages where the server permits.
    - Type `/` for slash-command autocomplete (built-ins, server extension commands, prompt templates, and `/skill:…` skills with descriptions), or `/menu` for the phone-friendly action menu.
    - Type `@` for fuzzy file-path completion relative to the session's folder (`GET /api/c/:id/files`).
    - Prefix with `!command` to run a shell command whose output is shared with Pi, or `!!command` for output visible to people, not sent to Pi. Running shell tasks appear above the composer and can be stopped independently of Pi with `/stop-shell` or `Alt+X`. Both work even when files are attached (attachments stay ready for your next message).
    - Attach local files via `Alt+A` (or `/attach [path]`). Relative paths resolve against your **local launch folder** (never the remote server's workspace) and preview the exact resolved path before uploading asynchronously with a 50 MiB regular-file cap (`Ctrl+K` cancels a pending upload or removes the last chip when the box is empty).
    - Press `↑` in an empty composer to recall earlier messages (seeded from the current session's history).

### Model & thinking picker (`Ctrl+L` or `/model`)

Groups available models by provider with fuzzy search, toggles between Pi's scoped `enabledModels` list and all models (`Tab`), and lets you cycle thinking levels (`Ctrl+T` or `←`/`→`) restricted strictly to the selected model's supported levels.

### Subagents (`Alt+S` / `/subagents`) and background tasks (`Alt+G` / `/bg`)

- **Subagents overlay:** lists every subagent in the current session inside a scrollable viewport with its live state (`waits`, `working`, `limited`, `failed`, `stopped`, `done`), model, and waiting approval summary. Press `Enter` to open a live, scrollable transcript viewer, or press `o` to open the child subagent's session directly (e.g. to answer its approval).
- **Background tasks overlay:** lists background tasks (`GET /api/c/:id/background`) inside a scrollable viewport with status and duration; press `Enter` to toggle tail output, `x` to stop a running task (with named confirmation), or `r` to refresh.

## Key reference

Press `?` (when the composer or picker filter is empty) or `F1` from anywhere to open the live help overlay generated from the same key table that powers the footer.

### Global

| Key      | Action                                           |
| -------- | ------------------------------------------------ |
| `F1`     | Open or close the help overlay                   |
| `Ctrl+O` | Open the session picker                          |
| `Ctrl+N` | Start a new session                              |
| `Ctrl+C` | Close overlay, clear non-empty composer, or quit |

### Session (composer focused)

| Key                                               | Action                                                                 |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| `Enter`                                           | Send message (or run `/` command, `!` / `!!` shell command)            |
| `Shift+Enter`, `Alt+Enter`, `Ctrl+J`, `\`+`Enter` | Insert a newline                                                       |
| `Esc`                                             | Clear transcript selection, or stop Pi while it works                  |
| `Tab`                                             | Cycle focus: composer → waiting card (if any) → transcript             |
| `Ctrl+L`                                          | Model and thinking-level picker                                        |
| `Ctrl+Q`                                          | Manage queued and held messages                                        |
| `Ctrl+T`                                          | Cycle busy send mode (`steer` / `queue` / `interrupt`)                 |
| `Ctrl+↑` / `Ctrl+↓` (`Alt+↑` / `Alt+↓`)           | Move transcript entry selection without leaving composer               |
| `Alt+F` (`Ctrl+Shift+F` / `/find`)                | Search loaded transcript entries and jump to a match                   |
| `Alt+E` (`Ctrl+E` when empty)                     | Open or fold the selected (or latest) activity group, step, or thought |
| `Alt+A` (`Ctrl+U` when empty)                     | Attach a local file by path                                            |
| `Ctrl+K` (when empty)                             | Remove last attachment chip                                            |
| `Alt+S`                                           | Open subagents overlay                                                 |
| `Alt+G`                                           | Open background tasks overlay                                          |
| `Alt+P`                                           | Show who is present and typing                                         |
| `PgUp` / `PgDn`, `Ctrl+Home` / `Ctrl+End`         | Scroll transcript (loads earlier pages near top)                       |
| `Alt+PgUp` / `Alt+PgDn`                           | Jump to previous or next person's message without leaving the composer |
| `↑` (when empty)                                  | Recall earlier messages from history                                   |
| `Ctrl+D` (when empty)                             | Quit                                                                   |

### Phone & modifier-free use (defaults)

Every essential workflow works without `Ctrl`, `Alt`, or `Fn` keys (useful on iPhone / Rex panes, macOS Mission Control, or custom `tmux` prefixes):

- **Footer affordance:** `? help` and `m menu` are pinned so they stay visible even at 40 columns.
- **Session picker:** `m` / `.` opens the action menu, `/` enters filter mode, `n` creates a new session, `j`/`k` move, `g` toggles grouping, `a` toggles archived, `r` renames, `x` archives.
- **Session & transcript:** `/menu`, `/mode`, `/attach`, `/stop-shell`, `/view`, `/queue`, `/model`, `/resume`, `/subagents`, `/bg` all run from the composer; or press `Tab` to focus the transcript and use `j`/`k` select, `u`/`d` page, `g`/`G` top/end, `v` detail pager, `c` copy, `m` action menu, `q`/`Esc` back to composer.

### Transcript focused

| Key                    | Action                                                                           |
| ---------------------- | -------------------------------------------------------------------------------- |
| `↑`/`↓` or `k`/`j`     | Select previous or next entry                                                    |
| `u`/`d`, `g`/`G`       | Page up/down or jump to top/end without `PgUp`/`Ctrl`                            |
| `[` / `]`              | Jump to previous or next person's message at the top of the viewport             |
| `Shift+Tab` → `Enter`  | Focus the sticky turn line (when shown) and jump to that turn's message          |
| `Enter`                | Open/close an activity group, or open detail view on a step inside an open group |
| `→` / `←`              | Open a folded group (or step inline) / close an open group (or step)             |
| `Space`, `e`           | Open/close a group, or expand/fold a step, thinking block, or command output     |
| `v`                    | Open full-entry scrollable detail pager (fetches untruncated data)               |
| `c` or `y`             | Fetch full entry and copy to clipboard (warns if still cut)                      |
| `m` or `.`             | Open phone-friendly session action menu                                          |
| `Tab`, `Esc`, `i`, `q` | Return focus to the composer                                                     |

### Start screen

| Key                       | Action                                        |
| ------------------------- | --------------------------------------------- |
| `1`–`9`                   | Open numbered session immediately             |
| `↑`/`↓` or `k`/`j`        | Move selection                                |
| `Enter`                   | Open highlighted session                      |
| `s` / `Tab` / `g`         | Open the full session list                    |
| `/`                       | Open the full session list with filter active |
| `n` / `Ctrl+N`            | Start a new session                           |
| `m` or `.`                | Open action menu                              |
| `?` / `F1`                | Show keyboard shortcuts                       |
| `q` / `Ctrl+C` / `Ctrl+D` | Quit `pocket-tui`                             |

### Session picker (full list)

| Key                             | Action                                                  |
| ------------------------------- | ------------------------------------------------------- |
| `/`                             | Enter filter mode (type to fuzzy-filter; `Esc` clears)  |
| `m` or `.`                      | Open phone-friendly picker action menu                  |
| `↑`/`↓`, `j`/`k`, `PgUp`/`PgDn` | Move selection                                          |
| `Enter`                         | Open selected session                                   |
| `g` / `Tab` (`Ctrl+G`)          | Toggle Recent vs Folders grouping                       |
| `n` / `Ctrl+N`                  | Start a new session                                     |
| `r` / `Ctrl+R` (`F2`)           | Rename selected session                                 |
| `x` / `Ctrl+X`                  | Archive or restore selected session (with confirmation) |
| `a` / `Ctrl+A`                  | Show or hide archived sessions                          |
| `Esc`                           | Clear filter, or go back (previous session, else start) |
| `q`                             | Return to the open session (or start screen)            |
| `Ctrl+D`                        | Quit when filter is empty                               |

### Waiting card (approvals & `ask`)

| Key                       | Action                                                     |
| ------------------------- | ---------------------------------------------------------- |
| `←`/`→` or `[`/`]`        | Switch between multiple pending approvals / questions      |
| `y` / `n`                 | Allow or decline a pending tool approval (when eligible)   |
| `↑`/`↓`, `Space`, `Enter` | Navigate, multi-select, and submit non-empty `ask` answers |
| `Ctrl+D`                  | Decline an `ask` card                                      |
| `Tab` / `Esc`             | Move to transcript or return focus to the composer         |

## Rex integration

`pocket-tui` speaks four terminal protocols cleanly with Rex:

### Program status (OSC 7501)

At startup, `pocket-tui` probes OSC 7501 support with the feature query followed by DA1 (`POCKET_TUI_STATUS=1|0` overrides). When supported, it keeps Rex's tabs and session picker updated:

| State     | Kind         | When                                                                       |
| --------- | ------------ | -------------------------------------------------------------------------- |
| `working` | —            | Pi is generating, running a tool, retrying, or waiting on a provider limit |
| `blocked` | `permission` | A tool approval waits (in this session or a subagent)                      |
| `blocked` | `question`   | An `ask` card waits for your answer                                        |
| `blocked` | `auth`       | The server refused the sign-in token (`401`)                               |
| `done`    | —            | A run finished, until you press a key in `pocket-tui`                      |
| `error`   | —            | A run ended with an error, until you press a key                           |
| `idle`    | —            | Idle, stopped by user, or in the session picker                            |

Exiting intentionally sends `state=clear`.

### Program resume (OSC 7577)

When Rex passes `OSC7577_TOKEN`, `pocket-tui` immediately strips it from `process.env` (so child processes never inherit it) and sends signed OSC 7577 reports whenever you switch sessions or resume after `SIGCONT`. On `SIGHUP`/`SIGTERM` (pane close or Rex server restart), the record stays intact so Rex can restore the exact session; on intentional quit (`Ctrl+C`/`Ctrl+D`), `clear=1` removes it.

Add this rule to `~/.config/rex/init.lua` so Rex trusts `pocket-tui` resume commands automatically:

```lua
rex.set("resume.trust.pocket-tui", {
    command = { "pocket-tui" },
    flags = {
        ["--url"] = { "keep", values = 1 },
        ["--session"] = { "keep", values = 1 },
    },
})
```

### Terminal title (OSC 2) and hyperlinks (OSC 8)

- **OSC 2:** sets the pane/tab title to `π <session title>` (or `π Pi Pocket` in the picker) and clears it on quit.
- **OSC 8:** wraps links to the web app, Markdown links, and bare URLs in messages/notices so Rex makes them clickable.

## Herdr integration

When `pocket-tui` runs inside a [Herdr](https://herdr.dev) pane, it reports its live agent state and session resume command directly through `"$HERDR_BIN_PATH"` so Herdr's sidebar, notifications, `herdr agent list`, `herdr agent wait`, and restart restore work automatically without installing a separate Herdr plugin.

### Detection and variables

Herdr reporting activates only when all of the following hold:

- `HERDR_ENV=1`
- `HERDR_PANE_ID` is non-empty
- `HERDR_BIN_PATH` is a non-empty absolute path
- `POCKET_TUI_HERDR` is not `0`

Outside Herdr (or with `POCKET_TUI_HERDR=0`), `pocket-tui` never spawns any Herdr subprocess. Subprocesses receive a minimal allowlisted environment (carrying `HERDR_SOCKET_PATH` and basic runtime paths, never `PI_POCKET_TOKEN`, `OSC7577_TOKEN`, or `XDG_CONFIG_HOME`), run in the background with at most one report in flight, coalesce rapid state bursts to the latest state, kill hanging calls after ~2 seconds, and ignore failures silently.

### Reported state

Reports identify themselves with `--source pocket-tui --agent pocket-tui`, use a strictly increasing millisecond `--seq`, and derive from the same program-status function as Rex:

| State     | `--message`                                                           | When                                                                         |
| --------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `working` | —                                                                     | Pi is generating, running a tool, retrying, or waiting on a provider limit   |
| `blocked` | `Approval waiting` / `Question waiting` (or `<N> … waiting` when > 1) | An approval, `ask` question, or subagent approval waits in the open session  |
| `idle`    | —                                                                     | Idle, run finished/errored, start screen / full list, signed out, or offline |

Pane titles continue to flow through `pocket-tui`'s existing OSC 2 title sequence (which Herdr reads automatically into `terminal_title`).

### Session resume and release

- **Resume:** Each `pane report-agent` call attaches the `pocket-tui` resume command after `--` (never carrying tokens or `--allow-insecure-http`). Inside a session, it includes `--agent-session-id <id>` and `--session <id>` and re-reports whenever you switch sessions; on the start screen and full list, both are omitted. Before sending, `pocket-tui` checks Herdr's resume argv rules (plain command name on `PATH`, no apostrophes or control characters, at most 64 arguments and 8 KiB total); if invalid (for example, when launched directly via `node bin/pocket-tui.js` without `pocket-tui` on `PATH`), state is still reported without a resume command.
- **Release:** On an intentional quit (`q`, `Ctrl+C`, `Ctrl+D`), `pocket-tui` sends `pane release-agent` and waits up to ~500 ms before exiting so Herdr clears the pane immediately. On `SIGHUP` or `SIGTERM` (pane close or Herdr server restart), it does **not** release, leaving the resume command intact so Herdr can reopen the session.
- **Disable:** Set `POCKET_TUI_HERDR=0` to turn Herdr reporting off completely.

## Architecture

`pocket-tui` is a pure client of Pi Pocket's existing HTTP/SSE routes — it makes no server changes:

- Authenticates with `Authorization: Bearer <token>` and `X-Pocket: 1`.
- Streams `/api/events?p=6` for incremental views (`orderFrom`), live deltas, presence, sessions, and folder favorites, reconnecting with exponential backoff.
- Draws with `@earendil-works/pi-tui` on the alternate screen, keeping the terminal's own background so text remains readable on both dark and light themes.
- Source files live in `src/tui/` (see [map.md](map.md#processes)).

Every asynchronous call and reset follows one lifetime rule (`src/tui/scope.ts`, `src/tui/live.ts`): state that belongs to a signed-in person lives under `live.authScope`, and screen effects (flashes, focus, overlays, paging, caches) live under its child `live.scope` for the open session. Every async request starts through `scope.call((signal) => ...)` or `live.request(work, { apply, feedback })`, and every reset registers on `scope.onClose(...)`; no continuation runs after its scope closes.

## What it does not do yet

- Inline rendering of images, artifacts, designs, `ui` surfaces, and the built-in browser panel (shows clickable OSC 8 links to the web app instead).
- People chat sidebar, shared notes editor, pins, reactions, and take-turns controls.
- Selection-based fork/resend at an earlier message, working-tree diff reviewer (`/changes`), git branch switcher sheet (`/branch`), schedules editor, memory sheet, provider OAuth login flows, and PiP panel (use the web link in the footer for these).
- Resuming Pi CLI terminal sessions (`~/.pi/agent/sessions/`).

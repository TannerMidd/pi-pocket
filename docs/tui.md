# pocket-tui: Pi Pocket in a terminal

`pocket-tui` is a terminal client for a Pi Pocket server. It is a second way to use the server, beside the web app. The server does the work, as before. The web app and `pocket-tui` can show the same session at the same time: both see each message, each answer, and each call that waits.

It is made for panes of [Rex](https://www.superlogical.com/rex/docs/what-is-rex), a terminal and multiplexer. It works in other terminals too. In Rex, it also tells the terminal what Pi does, and how to bring `pocket-tui` back after a restart.

This is a prototype. The sections below say what it does and what it does not do.

## Run it

`pocket-tui` comes with Pi Pocket. In a git checkout, run `node bin/pocket-tui.js`. An npm install puts `pocket-tui` on your `PATH`.

It needs a running Pi Pocket server, and a sign-in for that server.

```sh
pocket-tui login                       # once: paste a link when it asks
pocket-tui                             # the session picker
pocket-tui --session 12                # session 12, at once
pocket-tui --url http://127.0.0.1:8080 # another server
pocket-tui logout                      # forget the sign-in
```

The server is `--url`, else `PI_POCKET_URL`, else the server of the last `login`.

## Sign in

`pocket-tui login` asks for a link. Paste one of these:

- **An invite link** (`…/join/<code>`), from Menu → Invite in the web app. `pocket-tui` asks for your name, and uses the invite. The invite then works no more, as in a browser.
- **The sign-in link** that Pi Pocket prints when it starts (`…/login?token=…`). This signs in as the owner.

Nothing shows as you paste: the link holds a secret. `login` checks the sign-in with the server, then saves the token in `~/.config/pocket-tui/credentials.json` (or under `XDG_CONFIG_HOME`). The file has mode 600, and its folder mode 700. `pocket-tui` refuses to read the file when others can read it.

You can also give an invite link as an argument: `pocket-tui login https://host/join/abc123`. Do not put the owner's sign-in link on a command line: other users of the machine can see command lines, and the shell keeps them in its history.

Instead of a saved sign-in, a run can take the token from the `PI_POCKET_TOKEN` environment variable. `pocket-tui` never prints the token, and sends it only in the `Authorization` header.

## Use it

The picker lists the sessions you can see, the newest first. Type to filter them by number, title, or folder. A filter also finds archived sessions.

In a session, the transcript shows your messages, Pi's answers as light Markdown, and each tool call as one line with its state. Pi's answer streams in as Pi writes it.

| Key                     | What it does                                  |
| ----------------------- | --------------------------------------------- |
| Enter                   | Send the message                              |
| Shift+Enter, Ctrl+J     | A new line in the message                     |
| Esc                     | Stop Pi, while it works                       |
| Tab                     | Go to the call that waits for you, and back   |
| PgUp, PgDn, mouse wheel | Scroll the transcript                         |
| Ctrl+Home, Ctrl+End     | The start and the end of the transcript       |
| Ctrl+O                  | The session picker                            |
| Ctrl+C                  | Clear the message box; when it is empty, quit |
| Ctrl+D                  | Quit, when the message box is empty           |

When a call waits for approval, a card shows above the message box, and takes the focus if the box is empty. Press `y` to allow it, or `n` to decline it.

When Pi asks you questions (the `ask` tool), the card shows one question at a time. Use the arrows to choose, Space to mark more than one where you can, and Enter to go on. "Type my own answer" lets you type an answer. Ctrl+D declines.

A terminal cannot show some things: artifacts, designs, the Browser panel, `ui` cards, and images. For each, `pocket-tui` shows a line with the session's address in the web app. In a terminal that supports links, you can click it.

## Rex

`pocket-tui` uses two of Rex's terminal protocols. Both are open specifications, and other terminals can support them.

### Program status (OSC 7501)

[Program Status](https://www.superlogical.com/rex/docs/build/program-status) tells the terminal what the program does. Rex shows it in its tabs and its session picker.

At start, `pocket-tui` asks the terminal if it supports the protocol: it sends the query and then a request for the device attributes. A terminal that replies to the query before the attributes supports it. A terminal that does not gets no reports. `POCKET_TUI_STATUS=1` or `0` turns the reports on or off without the query.

The reports are for the session on the screen:

| State     | When                                                                            |
| --------- | ------------------------------------------------------------------------------- |
| `working` | Pi works                                                                        |
| `blocked` | A call waits for approval (`kind=permission`), or Pi asks you (`kind=question`) |
| `blocked` | The server refused the sign-in (`kind=auth`)                                    |
| `done`    | A run ended, until you press a key in `pocket-tui`                              |
| `error`   | A run failed, until you press a key                                             |
| `idle`    | At other times, and after you stop a run                                        |

Each report has `app=pocket-tui`, and a `msg` with one line of text in base64: the session's title, the call that waits, or the start of Pi's answer. When you quit, `pocket-tui` removes its record (`state=clear`).

### Program resume (OSC 7577)

[Program Resume](https://www.superlogical.com/rex/docs/build/program-resume) tells the terminal which command brings the program back after the terminal restarts.

`pocket-tui` reports only when the terminal gives it a token in `OSC7577_TOKEN`. It takes the token out of its environment at start, so that no program it starts can use it. Each report has the process id, the time, and a `mac`: the SHA-256 of the report and the token. The token itself is never sent.

The command is `pocket-tui --url <server> --session <id>`, or the same without `--session` while the picker shows. When `pocket-tui` is not on the `PATH`, the command names Node and the script by their full paths. It holds no token: the resumed run reads the saved sign-in.

`pocket-tui` reports again when you open another session, and when it continues after a stop. When you quit, it removes its record (`clear=1`). When the terminal ends it (`SIGHUP`, `SIGTERM`), it keeps the record, so that the terminal can bring it back.

## How it works

`pocket-tui` is a client of the server, as a browser tab is. It changes nothing on the server.

- It signs in with `Authorization: Bearer <token>`. The server takes this header from a request with no cookie.
- It hears `/api/events` as a tab does, with protocol 3: whole views, and the message Pi writes as what changed. It connects again after a break.
- It sends with the routes the web app uses: `POST /api/c/<id>/submit`, `POST /api/c/<id>/abort`, and `POST /api/approvals/<id>`. Each has the header `X-Pocket: 1`.
- It draws with `@earendil-works/pi-tui`, the terminal library of Pi itself, on the alternate screen.

The code is in `src/tui/` ([map.md](map.md#processes)). `bin/pocket-tui.js` runs it, as `bin/pi-pocket.js` runs the launcher: in an npm install, `bin/strip-types.js` strips the types.

## What it does not do yet

- Attachments, images, and files in a message.
- Slash commands, `!` commands, and the queue's controls (a queued message shows, and that is all).
- People's chat, notes, pins, and reactions.
- Subagents, schedules, settings, models, and providers.
- Earlier entries of a very long session load all at once: the view does not load them in parts, as the web app does.

# Remote machines

Remote machines is an experimental built-in extension. It is off by default.

In this version, it adds the **Machines** sheet for the owner, in the menu and the launcher. The sheet lists your other Pi Pockets by address and opens each one in its own tab.

## Turn it on

1. Open Menu → **Extensions** as the owner.
2. Turn on **Remote machines**.
3. Open **Machines** from the menu or the launcher.

Only the owner sees the sheet and its routes. Guests, viewers, and people invited to one session do not load it.

## Addresses

Each entry has an optional name (up to 60 characters, on one line, with no control or direction characters) and an address. An empty name defaults to the address's host.

An address must follow these rules:

- `https://` or `http://` only, with a non-empty host name, up to 2048 characters.
- No user name or password in the address.
- No query string and no fragment.
- Plain `http://` to a host outside loopback (`localhost`, `127.0.0.0/8`, `[::1]`) is marked **Not encrypted (http)**.

You can list up to 50 addresses. A row whose origin matches the current tab shows **this Pi Pocket** without an **Open** link.

## Privacy and storage

This server never contacts any address in the list. Each **Open** link opens the other Pi Pocket in a new tab with its own origin and its own sign-in; nothing is shared with it and no trust is established.

The list is stored in `x.pocket-remote/pockets.json` inside your Pi Pocket data folder (`~/.pi-pocket/` or `PI_POCKET_DIR`). The folder uses mode `0700`, the file uses mode `0600` (written atomically via rename), and Pi's tools cannot read files under `x.*` folders.

SSH workspaces and paired Pi Pocket peers will be added in later releases.

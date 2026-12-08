# Remote machines

Remote machines is an experimental built-in extension. It is off by default and available to the owner alone.

It lets you run a Pi Pocket session whose tools run on another machine over SSH. The agent, your model sign-ins, your transcripts, and your SSH keys stay on the Pi Pocket server. When enabled, this extension adds its **SSH machines** and **Other Pi Pockets** (unlinked address bookmarks) sections to the unified **Machines** sheet beside core **Paired Pi Pockets (Peers)** ([Peers guide](../peers.md)), which works independently without turning on this SSH extension.

## Turn it on

1. Open Menu → **Extensions** as the owner.
2. Turn on **Remote machines**.
3. Open **Machines** from the menu or the launcher.

Guests, viewers, and people invited to one session do not load the sheet or its routes.

## What you need

- **On the Pi Pocket server:** OpenSSH (`ssh`) 8.7 or newer on `PATH`. OpenSSH 8.7 is required because the generated SSH config uses `KnownHostsCommand` and `ForkAfterAuthentication`. Versions below 9.6 show a warning in the sheet; OpenSSH 9.9p2+ or 10.1+ is recommended.
- **Network access to the machine:** direct on your network, over Tailscale or WireGuard, or through a jump machine.
- **Non-interactive SSH sign-in:** a key file on the server, an SSH agent, or an SSH user certificate that logs in **without a prompt**. Pi Pocket runs `ssh` with `BatchMode yes`, so passwords and passphrase prompts always fail.
- **On the remote machine:** Linux, macOS, Android (Termux), or Windows on `x64` or `arm64`; a SHA-256 tool (`sha256sum`, `shasum`, or `openssl` on POSIX; PowerShell `Get-FileHash` on Windows); and about 5 MB of free space under `~/.pi/mobile/tools/` for the `pi-env` helper binary. The remote machine does not need Node.js or any open port beyond SSH.

## Add a machine

1. Open Menu → **Machines** and select **Add machine**.
2. Fill in a display name, a machine id (`a-z`, `0-9`, `-`, up to 32 characters), and the host. Optionally set user, port, an absolute path to a key file on this server, or a jump machine. You can also use **Import from my SSH config** to copy fields from an alias in `~/.ssh/config` via `ssh -G`; nothing is saved until you select **Add machine**.
3. Select **Check host key**. Pi Pocket collects the destination's host key without offering your credentials or running a command there. An already verified jump machine can authenticate normally. The sheet shows the route, the SHA-256 fingerprints, and a command to run on the destination (`ssh-keygen -lf …`).
4. Compare the fingerprint shown in the sheet with the fingerprint printed on the machine itself. A fingerprint shown over the network is not proof by itself.
5. Select **Accept this key**. Accepting sends only a short-lived one-use review token.
6. Select **Test** to verify sign-in, detect the remote platform, architecture, and home folder, and deploy the helper binary if it is missing or out of date.
7. Select **Start a session**, pick a folder (up to 500 folders are listed; for larger directories, type a path directly), and start working. A folder whose canonical path contains invisible or control characters, `<` or `>`, two or more consecutive spaces, a `..` segment, or is longer than 1,024 characters cannot be used as a session folder.

### Other ways to trust a host key

Under **Check host key → Other ways**, you can also trust a machine without scanning it over the network:

- **Copy from my `known_hosts`:** looks up matching entries for that host and port in the server's `~/.ssh/known_hosts` with `ssh-keygen -F`, shows the key count and SHA-256 fingerprints, and copies them into Pi Pocket's own `known_hosts` when you accept.
- **Trust an SSH certificate authority:** paste one CA public key line, review its key type and SHA-256 fingerprint, and save a `@cert-authority pocket-<id> …` entry. Machines trusted this way show **Trusted through a certificate authority** and the CA fingerprint in the list.

> [!NOTE]
> **Certificate principal limit in this version:** Pi Pocket sets `HostKeyAlias pocket-<id>` in its generated SSH config, so OpenSSH checks a host certificate's principals against `pocket-<id>`, not the machine's hostname. The machine's host certificate must list `pocket-<id>` among its principals, for example:
>
> ```bash
> ssh-keygen -s ca_key -I <id> -h -n pocket-<id>,<host> host_key.pub
> ```

### Host key changed

If a machine presents a different host key than the one Pi Pocket accepted — including a key of another type (for example `ed25519` when `ecdsa` was accepted) — Pi Pocket stops connecting to it and marks it **Host key changed**. A changed host key can mean an attack (someone intercepting the connection) or a reinstalled machine.

Pi Pocket refuses to accept a new key or a second key type alongside an already accepted key (HTTP 409). Verify why the key changed out of band first. If the change is expected, open **Forget the old key**, confirm, and then scan and compare the new fingerprint before accepting it.

## "My SSH config" mode

Turn on **Use my SSH config** on a machine when its alias in `~/.ssh/config` relies on `ProxyCommand` or other OpenSSH rules that managed fields do not express.

This mode carries extra risk:

- `~/.ssh/config` can run arbitrary programs on the Pi Pocket server (for example through `ProxyCommand` or `Match exec`).
- Local Pi Pocket sessions can edit `~/.ssh/config`.
- Jump hops defined inside `~/.ssh/config` are checked against that config's own `known_hosts`; Pi Pocket enforces its own `known_hosts` file only on the destination alias.

Pi Pocket puts its hardening options **first** in its generated `ssh_config.user` file (in OpenSSH, the first value wins), before including `~/.ssh/config`:

`BatchMode yes`, `ClearAllForwardings yes`, `ForwardAgent no`, `ForwardX11 no`, `ControlMaster no`, `ControlPath none`, `ControlPersist no`, `RemoteCommand none`, `PermitLocalCommand no`, `SendEnv -*`, `ConnectTimeout 15`, `ServerAliveInterval 15`, `ServerAliveCountMax 3`, `StrictHostKeyChecking yes`, `CheckHostIP no`, `NoHostAuthenticationForLocalhost no`, `VerifyHostKeyDNS no`, `UpdateHostKeys no`, `Tunnel no`, `GSSAPIDelegateCredentials no`, `GatewayPorts no`, `RequestTTY no`, `KnownHostsCommand none`, `AddKeysToAgent no`, `ForkAfterAuthentication no`, and `LogLevel INFO`.

**"My SSH config" is refused** when the Pi Pocket data folder's path contains characters outside `[A-Za-z0-9._/-]` (such as spaces or quotes), because OpenSSH passes `-F` through a shell when running jump hops.

## Jump machines

A managed machine can set **Jump through** to another managed machine, and that one to another. Cycles are refused.

On a jump machine, the key's line in `authorized_keys` must permit port forwarding (`restrict,port-forwarding`): a jump is a forward. A machine that is only a destination works with `restrict` alone.

Accept each jump machine's host key before checking the machine behind it. If a hop is not yet trusted, the sheet shows **Accept `<hop>` first** and lets you review the hop directly. A machine that another machine jumps through cannot be removed until you edit or remove the dependent machine.

Like "My SSH config" mode, jump machines are refused when the data folder's path contains characters outside `[A-Za-z0-9._/-]`.

## Sessions on a machine

A session on an SSH machine has a working address of `ssh://<id><path>` (for example `ssh://dev/srv/app`). Core enforces workspace isolation on it:

- **What works:** `read`, `write`, `edit`, `bash`, `!` and `!!` shell commands, `subagent`, `schedule`, `goal`, `plan`, `codemode`, inline `artifact`, session-scoped `memory`, `ask`, `ui`, `tool_search`, **model-only image attachments** (attaching, pasting, or dropping PNG, JPEG, GIF, WebP, or HEIC images up to 5 MB when using an image-capable model; images stay on the Pi Pocket server and go only to the model, never to the remote machine, with no server file path inserted into the message), **owner-only read-only workspace inspection on POSIX remotes** (Linux, macOS, Android/Termux: **Files** panel, **Changes** and diff review, current branch badge and **Branch** sheet, and **`@` file suggestions** with explicit **Send them along**), **owner-only confirmed remote Git revert and local-branch switching on idle POSIX remotes opened at a standard repository root** (restoring one tracked modified or deleted regular file back to `HEAD`, or switching to an existing local branch without `--force`), and **explicit owner-only file upload into this session's private remote folder** (from the **Files** panel's Upload button on idle POSIX remotes: pick a file up to 10 MB, confirm the target machine and constrained `<session-cwd>/.pi-pocket-uploads/session-<id>/` folder, and publish a private `0600` file with a server-generated filename without overwriting existing entries, widening `IssuedUploadsDoc`, sending implicit model input, or auto-opening/executing the file).
- **Workspace inspection, Git write & remote upload limits:** Remote Files, Changes, branch inspection, `@` suggestions, single-file revert, local-branch switching, and explicit remote session file upload are **POSIX-only** (Windows remotes and Windows-shaped paths are explicitly withheld; remote file upload also withholds on older `pi-env` daemons lacking `fsyncdir` rather than reducing safety) and **owner-only** (guests, viewers, one-session participants, remote agents, and peer sessions do not receive remote workspace controls or write authority; pathname-based checks and final-component `O_NOFOLLOW` are best-effort confinement rather than a descriptor-anchored sandbox). Remote Git writes and remote file uploads additionally require an **idle** session where the owner is the current driver (no running Pi turn, compaction, `!` shell command, or concurrent Pi Pocket remote workspace mutation) and bind to the current session folder and machine/trust generation. Remote Git writes require a session opened directly at the **canonical repository root** (subfolders of an ancestor repository, bare repositories, linked worktrees, submodules, and symbolic-link `.git` entries are conservatively refused) and a **fresh pinned preflight confirmation** bound to the physical remote filesystem identity (`st_dev`/`st_ino`) of both the canonical root and `.git` directory (failing closed when physical identity cannot be verified on the remote host), `HEAD`, and exact file version/SHA-256 or target branch commit. Deleting untracked or never-committed newly added files is **not supported remotely**; secret files (`.env*` non-templates and `/.pi/agent/auth.json`), symlinks, merge conflicts, renamed/copied files, and submodule entries are also withheld from revert. Configured Git hooks, fsmonitor, external diff/textconv/clean/smudge drivers, network protocols, submodule recursion, and automatic Git maintenance/gc are disabled on every remote Git call. Explicit remote file uploads stay completely separate from composer paste/attach (which remains M2 model-only images on SSH sessions), enforce bounded size (10 MB), chunk count, concurrency, and wall-clock time, stage inside an exclusively created `0700` staging directory, verify `0700`/`0600` ownership/modes and exact byte length + SHA-256 via `O_NOFOLLOW` readback, publish atomically with no-clobber POSIX hard-linking (`ln -P -T --` on Linux/Android, `/bin/link` on macOS; failing closed on filesystems without hard links or POSIX modes), remove only verified `(st_dev, st_ino)` temporary entries via single-file remove + empty-dir `rmdir`, and audit only nonsecret summary metadata (never file contents, raw untrusted filenames, or server paths). **True POSIX path and local account limits:** restrictive `0700`/`0600` modes protect against other local accounts on the remote host, not against processes running under the **same remote SSH user account** (or root); Pi Pocket serializes its own turns, `!` commands, folder changes, Git writes, and uploads and rechecks authority/identity right before dispatch/publication, **but pathname-based checks are pre-dispatch checks rather than descriptor-anchored (`openat2`/`linkat`) atomic locks against unrelated OS processes or external sessions under the same remote account**. Unknown-outcome mutations or uploads after a transport drop are never retried automatically; refresh Files, Changes, or Branches to inspect remote state first.
- **What does not work yet:** remote deletion of untracked or newly added files, creating new remote branches or tracking remote branches, arbitrary user-specified remote upload paths, file downloads (`/download`), showing files in a file manager (reveal), broad remote filesystem browsing (`/api/fs`), remote image previews (`/file`), Windows remote Files/Changes/branch/`@`/Git/upload inspection and writes, background tasks, the built-in browser, host MCP tools, project and global memory writes, and git worktrees.

If you switch to a text-only model and interrupt a run with a text message, any images the interrupt cannot put back in the queue appear in **Held**. You can edit those messages, or switch back to an image-capable model and send them. Other queued text continues normally.

## Owner-only steering and owner-only Lancet Guard

Only you (the live, unscoped owner) can add, edit, trust, disable, or remove a machine, start/fork/move a session on one, or steer an `ssh://` session. **Guests cannot steer remote machines** (neither SSH machines nor paired Pi Pockets): there is no guest-steering toggle or grant, and stale enable fields are ignored on disk read and rejected on write.

- **Read-only visibility preserved:** guests and viewers who can see a shared remote SSH session can still read the transcript, chat, and react, but cannot send messages, run `!` commands, stop runs, manipulate queues, change settings, attach model-only images, inspect/mutate remote Files/Changes/Git/uploads, or steer remotely via PiP or Agent Teams (including indirect guest-origin calls, schedules, goals, or queued/replayed work).
- **Owner-only Lancet Guard decisions:** on any `ssh://` session (and any subagent whose root session is on `ssh://`), only the current human owner can allow **or deny** a Lancet Guard request. Guests, viewers, peer approval relays, and agent paths (including PiP's `approvals` deny tool) are refused with `403`. Ordinary personal interactive asks (`ask` tool) keep their normal requester semantics, and local or `gondolin://` sessions are unaffected.
- **Machine availability & revocation:** disabling or removing a machine, forgetting its host key, or observing a changed host key immediately refreshes live room views and prunes/aborts unauthorized queued, held, or in-flight work on that machine's sessions and subagents.

The system prompt tells the model the machine's name, id, remote path, and detected platform instead of this server's folder and platform, and leaves out this server's `AGENTS.md` files and skills. The Remote machines extension reads ancestor `AGENTS.md` files from the remote machine (up to 5 files, 32 KB per file, 64 KB total, 5-second timeout, cached for 60 seconds) and fences their text as untrusted remote data.

Machine events (a changed host key, accepting or forgetting a key, turning a machine off or on, and removing a machine) also appear as activity lines in up to the 20 newest unarchived sessions on that machine.

## When things go wrong

- **Lost connection:** an in-flight command is reported as interrupted and is never rerun automatically. On POSIX remotes, the helper daemon stops its child process group when the connection drops. Because `pi-env` streams file writes directly to the target file, a connection drop mid-write can leave a partial file.
- **Server restart:** running remote tool calls resume as interrupted. During shutdown, Pi Pocket closes the durable harness first and closes SSH connections afterward (bounded to 5 seconds).
- **Turning the module off or reloading it:** connections close right away, running commands end as failed, and existing sessions on `ssh://` addresses stay read-only until the module is turned back on.
- **Dead or unreachable machine:** connection attempts fail within about 20 seconds (`ConnectTimeout 15` and an 18-second cap on initial platform detection).
- **Quiet command limit:** Pi Pocket's quiet-command timeout stops remote `bash` commands that produce no output for the configured limit, the same as local sessions.

## Remove a machine

Removing a machine closes its connection, stops running commands, forgets its host key, deletes it from `machines.json`, and rebuilds the generated SSH config files. Existing sessions on that machine stay read-only.

If the machine had an `identityFile` with a readable `.pub` file beside it on this server, the sheet shows that public key line after removal so you can delete it from `~/.ssh/authorized_keys` on the remote machine to revoke access.

## The audit log

Every machine lifecycle event (`add`, `edit`, `enable`, `disable`, `key-accept`, `key-forget`, `key-changed-seen`, `daemon-deploy`, `connect`, `disconnect`, `test`, `remove`, `session-start`) and every mutating remote tool or shell action (`tool` for `bash`, `write`, `edit`; `tool-blocked`; `exec` for `!` commands) is appended to `x.pocket-remote/audit.jsonl`. Read-only tool calls such as `read` are not logged.

Hidden values are redacted, control and escape sequences are stripped, and fields are capped (500 characters for subject and folder, 300 for error and detail). The file rotates at 5 MiB and keeps one previous file (`audit.jsonl.1`), so up to about 10 MiB of history is kept. Select **Activity** on a machine in the Machines sheet to read its newest entries (up to 1,000 for each request), and the last 20 cleaned connection log lines, which are kept in memory only. The sheet reads the current file; the previous file (`audit.jsonl.1`) is for you to read on the server.

## Where things are stored

All data lives under `<dataDir>/x.pocket-remote/` (mode `0700`; nothing is created on disk while zero machines and zero other Pi Pockets are saved):

- `machines.json` (mode `0600`, written atomically; a damaged file is kept once as `machines.json.damaged`)
- `ssh_config` and `ssh_config.user` (mode `0600`, generated OpenSSH `-F` configs)
- `known_hosts` (mode `0600`, accepted host keys and `@cert-authority` lines)
- `audit.jsonl` and `audit.jsonl.1` (mode `0600`, append-only audit log)
- `pockets.json` (mode `0600`, other Pi Pockets list; a damaged file is kept once as `pockets.json.damaged`)

Core's secret guard blocks Pi's tools from reading files under `x.*` folders inside the Pi Pocket data folder.

## Other Pi Pockets

The lower section of the **Machines** sheet lists up to 50 other Pi Pocket servers by address:

- `https://` or `http://` only, with a non-empty host name, up to 2,048 characters, and no credentials, query string, or fragment.
- Plain `http://` outside loopback (`localhost`, `127.0.0.0/8`, `[::1]`) is marked **Not encrypted (http)**.
- An entry matching the current tab's origin shows **this Pi Pocket** without an **Open** link.

This server never contacts any address in the list. Each **Open** link opens the other Pi Pocket in a new tab with its own origin and its own sign-in; nothing is shared with it and no trust is established.

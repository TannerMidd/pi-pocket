# Remote machines

Remote machines is an experimental built-in extension. It is off by default and available to the owner alone.

It lets you run a Pi Pocket session whose tools run on another machine over SSH. The agent, your model sign-ins, your transcripts, and your SSH keys stay on the Pi Pocket server. When enabled, this extension adds its **SSH machines** and **Other Pi Pockets** (unlinked address bookmarks) sections to the unified **Machines** sheet beside core **Paired Pi Pockets (Peers)** ([Peers guide](../peers.md)), which works independently without turning on this SSH extension. For architecture diagrams comparing SSH execution/human tools with paired Pi Pockets, see [remote-machines-architecture.md](../remote-machines-architecture.md).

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

- **What works:** `read`, `write`, `edit`, `bash`, `!` and `!!` shell commands, `subagent`, `schedule`, `goal`, `plan`, `codemode`, inline `artifact`, session-scoped `memory`, `ask`, `ui`, `tool_search`, **`remote_mcp`** (owner-configured per-machine stdio MCP servers on `ssh://`; host MCP tools remain blocked), **model-only image attachments** (attaching, pasting, or dropping PNG, JPEG, GIF, WebP, or HEIC images up to 5 MB when using an image-capable model; images stay on the Pi Pocket server and go only to the model, never to the remote machine, with no server file path inserted into the message), **owner-only read-only workspace inspection on POSIX remotes** (Linux, macOS, Android/Termux: **Files** panel, **Changes** and diff review, current branch badge and **Branch** sheet, and **`@` file suggestions** with explicit **Send them along**), **owner-only confirmed remote Git revert and local-branch switching on idle POSIX remotes opened at a standard repository root** (restoring one tracked modified or deleted regular file back to `HEAD`, or switching to an existing local branch without `--force`), and **explicit owner-only file upload into this session's private remote folder** (from the **Files** panel's Upload button on idle POSIX remotes: pick a file up to 10 MB, confirm the target machine and constrained `<session-cwd>/.pi-pocket-uploads/session-<id>/` folder, and publish a private `0600` file with a server-generated filename without overwriting existing entries, widening `IssuedUploadsDoc`, sending implicit model input, or auto-opening/executing the file).
- **Workspace inspection, Git write & remote upload limits:** Remote Files, Changes, branch inspection, `@` suggestions, single-file revert, local-branch switching, and explicit remote session file upload are **POSIX-only** (Windows remotes and Windows-shaped paths are explicitly withheld; remote file upload also withholds on older `pi-env` daemons lacking `fsyncdir` rather than reducing safety) and **owner-only** (guests, viewers, one-session participants, remote agents, and peer sessions do not receive remote workspace controls or write authority; pathname-based checks and final-component `O_NOFOLLOW` are best-effort confinement rather than a descriptor-anchored sandbox). Remote Git writes and remote file uploads additionally require an **idle** session where the owner is the current driver (no running Pi turn, compaction, `!` shell command, or concurrent Pi Pocket remote workspace mutation) and bind to the current session folder and machine/trust generation. Remote Git writes require a session opened directly at the **canonical repository root** (subfolders of an ancestor repository, bare repositories, linked worktrees, submodules, and symbolic-link `.git` entries are conservatively refused) and a **fresh pinned preflight confirmation** bound to the physical remote filesystem identity (`st_dev`/`st_ino`) of both the canonical root and `.git` directory (failing closed when physical identity cannot be verified on the remote host), `HEAD`, and exact file version/SHA-256 or target branch commit. Deleting untracked or never-committed newly added files is **not supported remotely**; secret files (`.env*` non-templates and `/.pi/agent/auth.json`), symlinks, merge conflicts, renamed/copied files, and submodule entries are also withheld from revert. Configured Git hooks, fsmonitor, external diff/textconv/clean/smudge drivers, network protocols, submodule recursion, and automatic Git maintenance/gc are disabled on every remote Git call. Explicit remote file uploads stay completely separate from composer paste/attach (which remains M2 model-only images on SSH sessions), enforce bounded size (10 MB), chunk count, concurrency, and wall-clock time, stage inside an exclusively created `0700` staging directory, verify `0700`/`0600` ownership/modes and exact byte length + SHA-256 via `O_NOFOLLOW` readback, publish atomically with no-clobber POSIX hard-linking (`ln -P -T --` on Linux/Android, `/bin/link` on macOS; failing closed on filesystems without hard links or POSIX modes), remove only verified `(st_dev, st_ino)` temporary entries via single-file remove + empty-dir `rmdir`, and audit only nonsecret summary metadata (never file contents, raw untrusted filenames, or server paths). **True POSIX path and local account limits:** restrictive `0700`/`0600` modes protect against other local accounts on the remote host, not against processes running under the **same remote SSH user account** (or root); Pi Pocket serializes its own turns, `!` commands, folder changes, Git writes, and uploads and rechecks authority/identity right before dispatch/publication, **but pathname-based checks are pre-dispatch checks rather than descriptor-anchored (`openat2`/`linkat`) atomic locks against unrelated OS processes or external sessions under the same remote account**. Unknown-outcome mutations or uploads after a transport drop are never retried automatically; refresh Files, Changes, or Branches to inspect remote state first.
- **What does not work yet:** remote deletion of untracked or newly added files, creating new remote branches or tracking remote branches, arbitrary user-specified remote upload paths, file downloads (`/download`), showing files in a file manager (reveal), broad remote filesystem browsing (`/api/fs`), remote image previews (`/file`), Windows remote Files/Changes/branch/`@`/Git/upload/loopback-preview/terminal access, non-Linux detached job managers (macOS `launchd`, Windows services, Android/Termux), general remote service discovery or unit-file editing, live browser hosting or SSH port forwarding, the built-in browser, host MCP tools, project and global memory writes, and git worktrees.

If you switch to a text-only model and interrupt a run with a text message, any images the interrupt cannot put back in the queue appear in **Held**. You can edit those messages, or switch back to an image-capable model and send them. Other queued text continues normally.

## Owner-only steering and owner-only Lancet Guard

Only you (the live, unscoped owner) can add, edit, trust, disable, or remove a machine, start/fork/move a session on one, or steer an `ssh://` session. **Guests cannot steer remote machines** (neither SSH machines nor paired Pi Pockets): there is no guest-steering toggle or grant, and stale enable fields are ignored on disk read and rejected on write.

- **Read-only visibility preserved:** guests and viewers who can see a shared remote SSH session can still read the transcript, chat, and react, but cannot send messages, run `!` commands, stop runs, manipulate queues, change settings, attach model-only images, inspect/mutate remote Files/Changes/Git/uploads, or steer remotely via PiP or Agent Teams (including indirect guest-origin calls, schedules, goals, or queued/replayed work).
- **Owner-only Lancet Guard decisions:** on any `ssh://` session (and any subagent whose root session is on `ssh://`), only the current human owner can allow **or deny** a Lancet Guard request. Guests, viewers, peer approval relays, and agent paths (including PiP's `approvals` deny tool) are refused with `403`. Ordinary personal interactive asks (`ask` tool) keep their normal requester semantics, and local or `gondolin://` sessions are unaffected.
- **Machine availability & revocation:** disabling or removing a machine, forgetting its host key, or observing a changed host key immediately refreshes live room views and prunes/aborts unauthorized queued, held, or in-flight work on that machine's sessions and subagents.

The system prompt tells the model the machine's name, id, remote path, and detected platform instead of this server's folder and platform, and leaves out this server's `AGENTS.md` files and skills. The Remote machines extension reads ancestor `AGENTS.md` files from the remote machine (up to 5 files, 32 KB per file, 64 KB total, 5-second timeout, cached for 60 seconds) and fences their text as untrusted remote data.

Machine events (a changed host key, accepting or forgetting a key, turning a machine off or on, and removing a machine) also appear as activity lines in up to the 20 newest unarchived sessions on that machine.

## Remote MCP servers

You can configure stdio MCP servers per SSH machine in Menu → **Machines** → **MCP servers** (or through the owner-only HTTP CRUD routes under `/api/x/remote-machines/machines/:id/mcp`). Each machine keeps its own server list in `x.pocket-remote/machines.json` (up to 16 servers per machine). There is zero leakage of this server's host MCP tools and zero reuse of host MCP configs, host sign-ins, or host `commandEnv`.

> [!WARNING]
> Each configured remote MCP server runs as code under your remote SSH account when Pi calls it. Only add executables and arguments you trust on that machine.

The Machines sheet keeps this warning visible whenever remote MCP servers are listed or configured.

- **Configuration model:** Each server takes a server id (`a-z`, `0-9`, `-`, up to 32 characters), a display name, a single executable path or program name (1–512 characters, no whitespace, no leading `-`), a literal one-argument-per-line list (up to 32 arguments, 1,024 characters per argument, 8,192 characters combined argv; no shell quoting or splitting; blank lines are ignored), and an enable/disable toggle. Removing a server requires a two-step confirmation. Extra fields such as `env`, `commandEnv`, `url`, `headers`, `oauth`, `auth`, `shell`, `cwd`, or `transport` are rejected. Listing and configuring servers spawns no SSH connections or remote processes, and no command strings or hidden values are saved in browser storage.
- **Authority and scope:** Pi reaches configured servers through the `remote_mcp` tool (`list_servers`, `list_tools`, `call`), which is available only to the live, unscoped owner on trusted `ssh://` sessions (for that session's own machine only). It is blocked off-SSH (including local and `gondolin://` sessions) and for guests, viewers, invitees, and peer sessions.
- **Transport and runtime bounds:** Each call runs a per-call disposable remote process directly from `argv` (no shell) via `pi-env` `openProcess` and `@earendil-works/pi-mcp` `PipeTransport` + `McpClient` (`capabilities: {}`, with server-supplied `initialize.instructions` ignored). Calls enforce bounded concurrency (2 per machine, 4 total), stdio caps (256 KiB per JSON-RPC message, 512 KiB and 2,000 lines of stdout, 64 KiB of stderr never forwarded raw), `tools/list` pagination caps (up to 10 pages, 64 tools), connect/request/idle/total wall-clock deadlines (15 s connect, 30 s request/idle), 16 KiB reply caps, and `CoreSecrets` argument path blocking (including nested path fields inside `arguments`). Tool lists, outputs, and errors are redacted for session-scoped hidden values and framed as untrusted data (`defang`).
- **Fail-closed teardown and audit:** Calls fail closed (`not_supported`, with no local spawn fallback) when the remote `pi-env` daemon lacks the `"process"` feature. Active remote MCP processes terminate immediately when a server is disabled, edited, or removed, when the machine or a jump hop changes or is disabled/removed, when a host key changes or is forgotten, or when the owner token rotates. Configuration changes and runtime calls or blocks write only non-secret summary entries to `x.pocket-remote/audit.jsonl` (never raw arguments, outputs, stderr, or secrets).

## Loopback port preview

On a ready, trusted POSIX SSH machine, you can open Menu → **Machines** → **More** → **Preview port** to inspect one HTTP response from a port listening on that remote machine's loopback interface (`127.0.0.1`).

> [!IMPORTANT]
> **Preview is not browser hosting or port forwarding.** Loopback port preview is a deliberately limited, one-shot inert plain-text check (`GET http://127.0.0.1:<port>/`). It does not open any local or remote network listener, does not enable SSH port forwarding (`-L`/`-R`/`-D`), does not render HTML or interactive web pages, and does not provide a general localhost-browsing proxy.

- **Explicit owner confirmation required:** Opening the Machines sheet or the **Preview port** view sends zero requests and never polls automatically. You enter a base-10 port (`1`–`65535`), review the exact fixed `GET http://127.0.0.1:<port>/` request and target machine, check the confirmation box, and select **Fetch preview once**. Confirmation resets after each fetch and whenever the port or machine state changes.
- **Owner-only, pinned connection:** Only the live, unscoped owner can use **Preview port** or `POST /api/x/remote-machines/machines/:id/loopback-preview`. Guests, viewers, session-scoped invitees, peers, and models have no access and there is no agent tool for it. Live owner authorization, machine configuration, and pinned host-key trust are verified before dispatch and again before delivery; closing the sheet, rotating owner authorization, or editing/disabling/untrusting the machine immediately cancels any in-flight preview.
- **Fixed request and transport bounds:** Runs `curl` directly via the existing pinned SSH `pi-env` daemon (`openProcess`, no shell) with `-q` first (ignoring remote `.curlrc`), `--no-location --max-redirs 0` (never following redirects), `--no-netrc`, `--noproxy * --proxy ""` plus cleared proxy environment variables, `--proto =http`, `-4`, `--http1.1`, `Accept-Encoding: identity`, and `Connection: close`. No custom URLs, paths, HTTP methods, headers, cookies, or credentials are accepted.
- **Hard caps and content refusals:** Enforces a 10-second wall-clock deadline, bounded concurrency (2 per machine, 4 total), and hard streaming byte caps (16 KiB headers, 16 KiB body, 8 KiB stderr) enforced directly on received bytes rather than trusting `Content-Length`. Redirects (`3xx`), compressed responses (`Content-Encoding` or gzip/zlib/zstd magic bytes), active web content (`text/html`, `image/svg+xml`, JavaScript, XML, WebAssembly), binary/non-text payloads (including NUL bytes or invalid UTF-8), missing or non-allowlisted `Content-Type` headers, unsupported charsets, and malformed HTTP responses are explicitly refused. Accepted plain-text/JSON responses are sanitized (stripping terminal escapes and unsafe control/bidi characters), redacted for hidden values, and shown strictly as inert plain text inside `<pre>`.
- **Zero model or log leakage:** Preview responses are never injected into model prompts, transcripts, memory, artifacts, `audit.jsonl`, `machineLog`, or browser storage.
- **Prerequisites and unavailable state:** Requires a POSIX remote machine (Linux, macOS, or Android/Termux) with a `pi-env` daemon that supports the `"process"` feature and `curl` installed on the remote `PATH`. Windows remotes, older `pi-env` daemons without `"process"`, and machines without `curl` show an explicit unavailable state without falling back to a local spawn or shell.

## Human terminal

On a ready, trusted POSIX SSH machine, you can open Menu → **Machines** → **More** → **Terminal** for a short-lived human-owner terminal over that machine's existing pinned SSH `pi-env` connection (`openTerminal`).

> [!IMPORTANT]
> **Human-owner terminal only — inert plain text, no persistence, no agent access.** The terminal runs only when the live, unscoped owner explicitly confirms and opens it from the Machines sheet. Models, agents, peers, guests, viewers, and session-scoped users have no access and there is no agent tool for it.

- **Explicit confirmation and fixed launch parameters:** Opening the **Terminal** view sends zero requests. You must check the confirmation box and select **Open terminal** to start a remote login shell in your remote home directory with `TERM=dumb`. Callers cannot choose arbitrary programs, arguments, environment variables, hosts, or SSH forwardings. Input controls stay disabled until the terminal is confirmed and open, and Pi Pocket never sends automatic startup commands, scripts, or reconnect replays.
- **Short-lived capability binding and immediate invalidation:** Every read, input write, resize, and close is bound to a single short-lived `owner + machine + trust/auth pin + capability` token sent only in POST JSON bodies (never in URLs). Disabling/editing/removing the machine, forgetting or seeing a changed host key, rotating owner authorization, disconnecting, closing the view, or unloading the extension immediately kills the PTY and wipes its in-memory output buffer.
- **Inert text rendering and strict bounds:** Untrusted PTY output is decoded as UTF-8, stripped of all ANSI/VT escape sequences (including escapes split across chunks), carriage returns, unsafe control characters, and bidi overrides, scrubbed for Tailscale check URLs, redacted for hidden owner values, and rendered strictly as plain text inside `<pre>` (no HTML, clickable links, terminal emulator escape execution, clipboard writes, or file writes). Nothing from the terminal (bytes, input, output, or history) is persisted to disk, written to `audit.jsonl` or `machineLog`, or delivered to models. Limits enforce 4 KiB per input write, a 64 KiB rolling output buffer (16 KiB per read), bounded resize dimensions (`20–200` columns × `5–60` rows), 5-minute inactivity timeout (polling reads do not extend idle time), 30-minute hard lifetime, and concurrency caps (`1` active terminal per machine, `2` total).
- **Conservative M5 busy protection (minimal tradeoff):** Because an interactive shell can `cd` into any folder under your remote SSH account, Pi Pocket applies conservative machine-wide coordination without core-wide rework: opening a terminal is refused (`409`) while a Pi session turn or tracked remote `bash` command is running on that machine, and while a human terminal is open on that machine, M5 remote workspace writes (Git revert, local-branch switch, and file upload) are withheld across that machine's sessions and any pending write preflight is invalidated until the terminal closes. This extension-level guard does not impose OS-level filesystem locks against Pi turns started after the terminal opens or unrelated external SSH sessions under the same remote account; close the terminal before running concurrent workspace edits.
- **Prerequisites and unavailable state:** Requires a supported POSIX remote machine (Linux, macOS, or Android/Termux) whose `pi-env` daemon negotiates protocol 1 PTY support. Windows remotes and daemons without PTY support fail plainly with an explicit unavailable state and never fall back locally.

## Detached named jobs

On a ready, trusted Linux SSH machine, you can open Menu → **Machines** → **More** → **Jobs** to check status, start, or stop a small owner-allowlisted set of already-installed Linux `systemd --user` services (up to 8 non-template `*.service` units per machine, stored locally in `x.pocket-remote/machines.json`). Because the remote OS user manager owns the service, a running detached job keeps running when the SSH connection drops.

> [!IMPORTANT]
> **Owner-only existing user services — no arbitrary commands, unit editing, or agent access.** Pi Pocket invokes only literal fixed `systemctl --user` commands (`show`, `start`, `stop`) for your explicitly allowlisted non-template `.service` unit names. Models, agents, peers, guests, viewers, and session-scoped users have no access and there is no agent tool for detached jobs.

- **Strict allowlist and alias rejection:** Only plain non-template `*.service` names are accepted (no `@` templates, paths, wildcards, spaces, or flags; no extra parameters). Before starting or stopping, Pi Pocket runs a read-only `systemctl --user show` check and refuses aliases where systemd's canonical `Id` does not match the allowlisted unit name, or units that are not `loaded`. Pi Pocket never installs programs, creates or edits unit files, runs general service discovery, changes enable/linger/restart policies, touches system (`--system`) services, or sends arbitrary shell/PID kills.
- **Explicit owner confirmation and uncertain outcomes:** Opening **Jobs** reads only your local allowlist and any in-memory last-known snapshot (zero automatic SSH calls). **Check status** is read-only and returns only bounded fixed fields (`loadState`, `activeState`, `subState`, `result`, and systemd's opaque `invocationId` — never raw journal logs, environment variables, credentials, PIDs, or command lines), shown distinctly as **Live** versus **Last known** or **Unknown**. **Start** and **Stop** require explicit per-action confirmation naming the exact machine and unit. If the SSH link drops or times out after a start or stop is dispatched, Pi Pocket marks the outcome **Uncertain**, never retries automatically, never declares success, and clears confirmation so you can reconnect and run a fresh read-only **Check status** for the same binding.
- **Local removal leaves remote jobs alone:** Removing a job entry from Pi Pocket (or removing a machine) cancels in-flight status checks and clears local state only; it never stops or restarts the remote service.
- **Platform, manager, and session limits:**
    - **Linux `systemctl --user` only:** macOS (`launchd`), Windows, and Android/Termux are not supported and show an explicit **Unavailable** state rather than pretending POSIX support implies a user job manager. Linux machines without `systemctl`, without an active systemd user bus (e.g. containers or non-systemd init), or with an older `pi-env` daemon lacking `"process"` also show an explicit **Unavailable** state.
    - **Logout and reboot limits:** A `systemd --user` service survives SSH disconnects, but unless lingering (`loginctl enable-linger`) or boot policies are configured separately on the remote host by the owner, the remote OS may still stop user services when all user sessions log out or when the remote machine restarts. Pi Pocket does not configure lingering, run-at-login, or restart policies.

## Tailscale SSH check mode

When an SSH connection test (**Machines → Test**) receives a recognized Tailscale SSH check-mode banner on stderr **after** host-key validation succeeds, Pi Pocket shows a dedicated transient card with your short-lived `https://login.tailscale.com/a/…` check URL strictly as **inert plain text**.

- **Owner-initiated only:** Pi Pocket never opens the URL, renders no clickable link (`<a href>`), makes zero outbound requests to Tailscale, shows no QR code, never auto-copies to the clipboard, and never auto-retries. Copying (**Copy URL**) and retrying (**Test again**) happen only when you choose them.
- **Strict allow-list and precedence:** Detection accepts only an exact `https://login.tailscale.com/a/<id>` URL (no userinfo, ports, query strings, fragments, redirects, or other domains) in Tailscale check-mode banner context. Unknown or changed host-key alerts always take precedence and are never overridden. OpenSSH hardening options (`BatchMode yes`, `StrictHostKeyChecking yes`, and all forwardings disabled) are never weakened.
- **Zero leakage:** Raw stderr and credential-like Tailscale auth URLs are scrubbed and never written to connection logs (`machineLog`), `audit.jsonl` (which records only a non-secret `test` event with `detail: "tailscale-check"` and no URL), `machines.json`, shared state, model or tool errors, session transcripts, notifications, guest responses, browser history, or persistent UI storage.
- **Known `pi-env` and `BatchMode yes` limitations:**
    - Pi Pocket keeps OpenSSH `BatchMode yes`, so if Tailscale SSH emits its check URL only during interactive keyboard-interactive authentication (rather than on stderr/banner), or if an outer connection timeout (`detectPlatform` 18-second bound) expires before `ssh` prints stderr, no check URL is available.
    - In addition, `pi-env@1.8.0`'s `detectPlatform` retries with a Windows probe after a POSIX `SshError`, so only stderr from the failing SSH step is inspected.
    - Whenever no valid check URL is surfaced, Pi Pocket fails closed with safe actionable text advising you to complete the check manually via `ssh` and retry.
- **Verification scope:** Remote MCP transport, authority, isolation, budgets, and revocation are verified over real disposable loopback `sshd` + `pi-env`; the Machines sheet Remote MCP and Tailscale check card UI are verified in fresh mobile (`390×844`) and desktop (`1440×900`) Chromium profiles; and Tailscale SSH check mode is verified in **simulated stub-`ssh` loopback mode** (no physical Tailscale host or live tailnet was tested).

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

Every machine lifecycle event (`add`, `edit`, `enable`, `disable`, `key-accept`, `key-forget`, `key-changed-seen`, `daemon-deploy`, `connect`, `disconnect`, `test` — including `detail: "tailscale-check"` — `remove`, `session-start`) and every mutating remote tool or shell action (`tool` for `bash`, `write`, `edit`, `remote_mcp`; `tool-blocked`; `exec` for `!` commands) is appended to `x.pocket-remote/audit.jsonl`. Read-only tool calls such as `read` are not logged, and remote MCP arguments/outputs/stderr and Tailscale auth URLs are never written to the audit log.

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

# Peers (linked Pi Pockets)

Peers lets you link your own Pi Pocket servers on different machines so you—and optionally your Team leads and PiP—can see, drive, and orchestrate sessions across them from one single-origin app.

Each link is **one-way**: home server **A** calls peer server **B**; **B** never calls **A** and stores no address or credential for **A** (unless both owners separately opt into [one-way status reports](#one-way-opt-in-status-reports), where **B** sends bounded enum-only status updates to an explicit address entered by **B**'s owner). For two-way access, create one link in each direction. Links never chain (strictly **one hop**).

Peers is **off by default**, **owner only**, and works **independently of the optional Remote machines (SSH) extension**. Guests, viewers, and one-session invitees cannot manage paired Pi Pockets or steer remote sessions over a peer link (there is no guest-steering grant on paired Pi Pockets; legitimate authenticated peer principals carrying authorized owner work from a paired server continue to work within their link ceiling).

## How Peers compares to SSH machines and bookmarks

The **Machines** sheet (Menu → **Machines**, or `Mod+K` → **Machines**) keeps three distinct kinds of machine clearly separated:

| Kind                          | Where the agent runs                                                             | Trust & setup                                                                                                                   |
| ----------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **Paired Pi Pocket (Peer)**   | On the other Pi Pocket server (using that server's own model sign-ins and files) | Opt-in core feature; Ed25519 identity keys, pinned fingerprint comparison, human confirmation on B, explicit permission ceiling |
| **SSH machine** (`ssh://`)    | On this server; only file/shell tools run on the remote host over SSH            | Optional **Remote machines** extension; pinned SSH host key or SSH CA                                                           |
| **Other Pi Pockets bookmark** | On the other Pi Pocket server in its own browser tab                             | Optional **Remote machines** extension; address bookmark only — **not a trust relationship**                                    |

## Turn Peers on

1. Sign in as the **owner** on both Pi Pocket servers (**A** and **B**).
2. Open Menu → **Machines** (or `Mod+K` → **Machines**).
3. Select **Turn Peers on**.

While Peers is off, `/peer/v1/*` answers `404` and no identity key is created on disk. Turning Peers on creates an Ed25519 key at `<dataDir>/x.pocket-peers/identity.json` (mode `0600`) and displays this server's SHA-256 fingerprint.

## Network & TLS requirements

- **HTTPS is required** for remote peers. **`--access tailscale-serve`** is the recommended setup because Tailscale Serve gives you automatic HTTPS inside your tailnet without a third party reading your traffic.
- Plain `http://` is accepted **only** for loopback addresses (`127.0.0.0/8`, `[::1]`, `localhost`) for local testing.
- Redirects are never followed. Downgrading a paired link from `https://` to `http://` is refused.
- **TLS-terminating third-party tunnels** (such as Cloudflare Quick Tunnels `*.trycloudflare.com`, ngrok, or localtunnel) are blocked unless you explicitly acknowledge the warning and opt in per link: signatures stop forgery and replay, but the tunnel provider terminates TLS and can read traffic.

## Pair two Pi Pockets

Pairing starts on peer server **B** (the machine being accessed) and finishes with human confirmation on **B**:

1. **Configure shared folder labels on B (optional, required to start sessions):**
   In **Machines** on **B**, open **Shared folders** (or add folders directly in the offer form) to map short **canonical labels** (for example `App`) to absolute local paths on **B**. Only the label is sent to **A**; local filesystem paths never leave **B**.
2. **Create a one-time pairing offer on B:**
   Select **Let another Pi Pocket connect** on **B**.
    - Review the **shell-equivalent access** warning: granting `start` and `message` on a peer gives it a shell on **B** as **B**'s user, equivalent to a steering guest.
    - Enter **B**'s reachable HTTPS address (opt in if using a TLS-terminating tunnel).
    - Pick a **preset** (and adjust overrides if needed):
        - **Drive** (suggested for your own machines): `list`, `read`, `start`, `message`, `stop`, reaching **all ordinary sessions** on **B** (never PiP, workspace sessions, or another link's sessions), with `allowAgents` selected by default (`approve` and `allowWorktree` off by default).
        - **Orchestrate**: `list`, `read`, `start`, `message`, `stop`, fenced to **only sessions this link starts** (`peerOrigin`), with `allowAgents` selected by default (`approve` and `allowWorktree` off by default).
        - **Watch**: `list`, `read` on all ordinary sessions — read-only, changes nothing, people only (`allowAgents` off by default).
    - **Agent access (`allowAgents`):** Selected by default in new **Orchestrate** and **Drive** presets and off by default in **Watch** (existing and legacy links never silently gain agent rights). When enabled on **B**, unchecking it before creating the offer leaves the link people-only, and unchecking it in **Narrow permissions** on **B** revokes agent access immediately without re-pairing. On **A**, the per-link **Agents may use `<machine>`** switch defaults on for a newly paired link **only** when **B** granted both `allowAgents` and `start` (it defaults off on **Watch** / read-only links even if `allowAgents` was opted in on **B**, and fails closed to off on legacy links). Within the link's granted scopes and limits, **A**'s owner-attributed local PiP and Team leads can start, message, read, stop, and archive their own workers on **B**; ordinary in-reach reads require an eligible owner-only source (shared leads cannot read unrelated sessions on **B**); and agents can never approve Lancet Guard requests even when human-only `approve` is also granted.
    - **Isolated Git worktrees (`allowWorktree`, off in every preset by default):** Opt in explicitly at pairing (requires `start` scope and a normal host-folder link) if you want people, Team leads, or PiP on **A** to request isolated **B**-local git worktree starts for pinned git repository roots. Existing links never silently gain worktree access, and unchecking it in **Narrow permissions** revokes it immediately.
    - **Sandbox-only mode (`sandboxOnly`, off by default, requires Gondolin on B):** Opt in on **B** (with **Orchestrate** / `own` reach, no host folders, and no worktrees) so every session started over the link runs in a fresh, empty, offline **B**-managed Gondolin micro-VM instead of on **B**'s host folders. See [Sandbox-only peer grants](#sandbox-only-peer-grants-gondolin-micro-vms).
    - **Remote Lancet Guard approvals (`approve`, off in every preset by default):** Opt in explicitly only at new pairing if you want **A**'s authenticated human owner to answer Lancet Guard approvals for sessions started by this link on **B**. Existing links never silently gain `approve`, and unchecking it in **Narrow permissions** revokes it immediately without re-pairing.
    - Set allowed models (defaults to **B**'s subagent models), spend limit (USD, optional), max running sessions (default `4`), starts/hour (default `20`), messages/hour (default `120`), and offer lifetime (up to 15 minutes).
    - Select **Create pairing string**. The one-time secret is kept **in memory only** on **B** (never written to disk, ends on first use, expiry, restart, or 5 failed proofs).
3. **Connect on home server A:**
   Open **Machines** → **Connect to a Pi Pocket** on **A**, review the shell-equivalent warning, and paste the pairing string.
    - Before sending any proof, **A** previews **B**'s address and expected fingerprint (and checks any TLS-terminating tunnel opt-in), fetches **B**'s unauthenticated descriptor, and stops unless **B**'s public key matches the pinned fingerprint.
    - **A** proves the one-time secret via HMAC without sending the secret itself; both request and reply are signed by each server's Ed25519 key.
    - The browser never stores or logs the pairing string or secret and clears the input immediately.
4. **Confirm fingerprint on B:**
   Back on **B**'s **Machines** sheet, under **Pending confirmations**, compare **A**'s displayed SHA-256 fingerprint with **A**'s fingerprint shown in **A**'s sheet, then click **Confirm fingerprint** (or **Reject**).
5. **Probe from A:**
   On **A**, click **Probe** (or **Probe peer now**). **A** sends a signed empty `POST /peer/v1/probe` to confirm **B** activated the link and accepts its pinned identity before any session list or content request is sent.

## See and drive peer sessions from A

Everything on **A** stays strictly **single-origin** (`connect-src 'self'` is unchanged): your browser talks only to **A**'s `/api/peers/outgoing/*` routes, and **A** signs, validates, and redacts every request and reply.

- **Session list:** Each paired peer gets its own collapsible section showing its status badge (`Ready`, `Offline`, `Probe required`, `Confirm on peer`, `Degraded`), quick **+** button to start a new session (when `start` is granted), and relayed session rows. Dead or offline peers show their own status note and never stall local sessions or other healthy peers.
- **Priority & Peek:** Relayed peer sessions appear in **Priority** (`Needs you`, `Working`, `Ready to read`) and in **Peek** tiles alongside local sessions, badged with the peer's machine name.
- **Relayed session view:** Clicking a relayed session opens a dedicated **plain-text** read/drive view:
    - All peer titles, steps, tool summaries, worktree branch badges, and transcript text render strictly as **escaped plain text** — no peer HTML, scripts, iframes, artifacts, Files, Changes, uploads, or browser panels.
    - **Open on `<machine>`** is a plain external link (`target="_blank" rel="noopener noreferrer"`) to **B**'s own origin and sign-in, carrying no credentials.
    - Live updates stream via bounded long-polling with explicit **Load more entries** pagination.
    - **Approvals (explicit human-only opt-in `approve`):**
        - Without `approve` (the default for every preset and all existing links), Lancet Guard approvals cannot be answered through the relay. The row, Peek tile, and read view show **"Waiting for approval on `<machine>`"** with an **Open on `<machine>`** link.
        - When **B** explicitly granted `approve` at pairing and **B** advertises `peer.approve.v1`, **A**'s authenticated human owner (never an agent, tool, guest, viewer, or one-session invitee) sees a plain-text approval card inside the relayed session view **only for current Lancet Guard requests in sessions started by that link (`peerOrigin`) during an active authorized peer turn**.
        - **Distinction from home-machine approvals:** Decisions on **A** are never local approvals on **B**'s owner account. **A** sends a signed `as: "person"` request over the paired link (no browser cookie or remote approval token is forwarded); **B** verifies the canonical challenge, exact payload hash, session, task/call, and live grant/turn, establishes a durable peer-attributed intent before releasing the guard (failing closed on storage or audit faults so **B**-local recovery stays intact; pending intents are never effective grants on restart or replay), re-checks all live invariants synchronously, atomically consumes the pending request once, and lets **B**'s own Lancet Guard hook and normal tool lifecycle act on it. **B** records the decision in `DecisionsDoc`, session activity, and `x.pocket-peers/audit.jsonl` as the **peer principal** (`peer: <name> (<shortId>)`), never as **B**'s local owner, and never writes commands or guard reasons to audit logs or approval replies. **B**-local approval stays usable at the same time — whichever side answers first wins atomically and stale cards clear on the other side.
        - **Exact safe display or local-only fallback:** **A** renders the exact command/target and guard reason strictly as inert plain text with zero truncation. If exact safe display is impossible (the text matches a hidden value, looks like a secret/credential, contains control/invisible/bidi/non-ASCII-space characters, or exceeds exact display bounds), **B** withholds the payload and mints no challenge, and **A** offers no Allow/Deny buttons and directs you to **Open on `<machine>`**.
        - **No auto-accept or auto-retry:** Each **Allow** or **Deny** is a single explicit human action (with CSRF protection on **A**). There is no "always allow", no guard-setting control over the relay, and no automatic retry on timeout, stale challenge, restart, narrowing, or revocation.
    - **Driving:** When granted, you can **Start** a new session (choosing from **B**'s canonical folder labels and allowed models, plus **Start in an isolated git worktree on `<machine>`** when the link grants `allowWorktree` and the chosen folder is a pinned git repository root — or, on a **sandbox-only** link, starting directly in a fresh **B**-managed offline Gondolin sandbox with no host folder picker), send **Follow up** or **Steer** plain-text messages, **Stop** a run (**Stop** works even past spend or rate limits), and **Archive / Unarchive**.
- **Explicit retry reconciliation:** Every start, message/steer, stop, and archive carries a caller-generated `operationKey`. If a call times out or loses transport, **A** never blind-retries. Instead, the UI keeps the exact request and offers **Retry same request** (reusing the same `operationKey` so **B** replays/recovers without duplicating) or **Discard**.

## Agent orchestration across peers (Agent Teams & PiP)

When **B** granted `allowAgents` at pairing **and** **Agents may use `<machine>`** is on for that link on **A**'s **Machines** sheet (defaulting on for newly paired links only when **B** granted both `allowAgents` and `start`, off otherwise and on legacy links), owner-attributed local Team leads and PiP on **A** can inspect and orchestrate sessions on **B** within the link's granted scopes using the same `team` and PiP session tools they use locally.

### Using `on:` in Agent Teams and PiP

- **Agent Teams (`team` tool):**
    - `team` `list` (optionally with `on: "<machine>"`) lists local linked workers and, when `on:` is specified, remote sessions on that paired peer within reach.
    - `team` `start` with `on: "<machine>"`, `folder: "<canonical label>"`, `message` (and optional `title`, `model`, `thinking`, `worktree: true`) starts a remote worker on **B** and returns a source-bound worker handle (`peerw:...`).
    - `team` `send`, `read`, `stop`, and `archive` accept `to: "peerw:..."` for workers this lead started; `team` `read` also accepts `to: "peer:..."` read handles returned by `team list`.
- **PiP (`sessions`, `session_read`, `session_start`, `session_send`, `session_follow`, `session_stop`, `session_archive`):**
    - Pass `on: "<machine>"` to `sessions` to list sessions on **B** (returning `peer:` read handles) or to `session_start` with `folder: "<canonical label>"` (and optional `worktree: true`, `model`, `title`, `report`) to start a remote worker on **B** (returning a `peerw:` handle).
    - Pass the returned `peerw:` handle to `session_send`, `session_read`, `session_follow`, `session_stop`, or `session_archive`, and `peer:` handles to `session_read`.

### Source-bound handles (`peerw:` vs `peer:`) and one-hop visibility

- **Worker handles (`peerw:...`)** are opaque, source-bound handles issued only when a specific **A** source session (a Team lead or PiP) starts a remote worker on **B**. They authorize `send`, `read`, `follow`, `stop`, and `archive` solely for that source session and that owned `peerOrigin` worker. A fork starts with no handles, and no other session on **A** can borrow or guess a `peerw:` handle.
- **Read handles (`peer:...`)** are opaque, source-bound read-only handles issued by remote `list` / `sessions` calls. They allow `read` only and are always rejected by mutating actions (`send`, `stop`, `archive`), even on a **Drive** link with reach `all`.
- **One-hop only:** Only owner-attributed local non-`peerOrigin` sessions on **A** (a Team lead or PiP) can use peer agent tools — never guests, viewers, one-session invitees, subagents, isolated/SSH workspaces, or sessions that were themselves started via a peer link (`peerOrigin`). Remote workers on **B** cannot chain onto a third server.
- **Owner-only read visibility & untrusted data fencing:** Reading unrelated ordinary sessions within reach on **B** requires an eligible owner-only source session on **A** (shared leads cannot read unrelated sessions, though they can still start, message, read, stop, and archive their own `peerw:` workers as scoped). Even under reach `all`, **B** exposes only ordinary sessions (never PiP, workspace sessions, or another link's sessions), and every remote title, transcript excerpt, and run-end report is bounded and fenced as untrusted data before reaching **A**'s model.

### Durable reports, recovery, budgets, and cancellation

- **Durable run-end reports (no polling):** **B** records terminal run outcomes in a durable per-link journal (retained for **7 days** or **500 entries** per link on a monotone clock). On **A**, starting or messaging a remote worker attaches a durable follower task (`PeerWorkerFollowTask`) that delivers a once-only fenced completion, failure, or stop report back to the lead or PiP when the remote run ends — resuming automatically across restarts or temporary peer outages.
- **Idempotency & recovery:** Every remote agent start, send, stop, and archive binds a deterministic caller `operationKey` and intent hash to the tool call. Replayed calls after a restart or ambiguous timeout return the recorded receipt instead of spawning duplicate workers or duplicate messages.
- **Cross-machine budgets:** Remote worker spend observed on **B** counts against both **B**'s per-link spend cap and **A**'s lead/team spend budget (attributed once per turn, never refunded negatively). When a team crosses its budget on **A**, **A** promptly stops the exact controlled remote run on **B**.
- **Exact controlled-run Stop:** Stopping a remote worker (which works even when the lead is in plan mode or past a spend limit) targets only the exact run initiated by that worker proxy on **B**, refusing to stop unrelated or replacement runs started locally on **B**.

## Optional B-local Git worktrees

When **B** explicitly enables **Allow isolated Git worktrees** (`allowWorktree`) at pairing and **B**'s worktree storage passes safety checks, **B** advertises `peer.worktree.v1` and allows both the human **Start session** sheet on **A** and Team/PiP `worktree: true` calls to start isolated workers on fresh branches without touching **B**'s checkout.

- **Explicit opt-in & non-widening:** `allowWorktree` is off in every preset by default (and disallowed on **Watch**). Previously paired links never silently gain worktree capability. Turning it off in **Narrow permissions** on **B** blocks new worktree starts immediately.
- **Pinned Git repository roots only:** When **B** creates or confirms a worktree-enabled link, **B** independently inspects each selected canonical folder using pure filesystem checks (zero git subprocesses) and pins only directories that are actual local Git repository roots (a real `.git` directory directly inside the canonical folder, non-bare, no custom `core.worktree`). Offering a subfolder of a git repo never exposes its parent repo or sibling directories, and running `git init` later in a previously plain folder never widens an existing link.
- **No implicit repository code execution:** Pairing, folder discovery, worktree creation, and worktree cleanup run with repository hooks, fsmonitor, smudge/clean filters, custom diff drivers, recursive submodules, and git protocols disabled (`GIT_*` environment stripped). Before any hardened checkout, **B** inspects effective Git filter and diff driver key names (bounded, NUL-delimited, names only — never reading or logging arbitrary config values) and fails closed if the lookup errors, warns, overflows, or cannot be parsed cleanly. Worktrees are created cleanly from `HEAD` — **B** never copies uncommitted changes, untracked files, `.worktreeinclude` entries, or symlink targets from **B**'s checkout into a peer worktree.
- **Private B-managed destination & fail-closed safety:** Peer worktrees are created on a fresh **B**-controlled `pocket/peer-...` branch inside **B**'s own managed storage (`<dataDir>/worktrees/`, mode `0700` on POSIX). Before advertising `peer.worktree.v1` or creating a worktree, **B** verifies that `<dataDir>/worktrees/` is canonical, non-symlinked, owned by **B**'s POSIX user (`process.getuid()`), and private (`0700` on `<dataDir>/worktrees/`, non-group/world-writable `<dataDir>`). On **Windows** (where Pi Pocket does not verify NTFS owner/ACL privacy for managed worktree storage) or any host where **B** cannot verify directory ownership and privacy, **B** explicitly withholds `peer.worktree.v1`, shows the exact reason in **Machines**, and keeps **ordinary (non-worktree) peer sessions** and all other peer capabilities available. (A Windows **A** client can still start peer worktrees on a POSIX **B** that advertises `peer.worktree.v1`.)
- **No silent fallback, no path leaks, crash-safe cleanup:** Invalid or ineligible worktree requests fail closed without falling back to the source folder or reusing an unrelated worktree. Absolute **B** paths and `.git` paths never cross the wire or appear in tool results (only the safe `pocket/peer-...` branch name is returned). Unattached worktrees left by a crash before session creation are recorded in `stagedWorktrees` and swept cleanly on restart without ever touching live or shared workers' trees.
- **Retention & forks:** Once attached to a session on **B**, a peer worktree follows **B**'s normal session cleanup rules — uncommitted edits are retained (`changes`) rather than silently deleted, committed clean worktrees remove only the directory while keeping the branch in the repo, and live forks on **B** preserve `peerOrigin` while attributing fork ownership and billing to **B**'s owner.

## Sandbox-only peer grants (Gondolin micro-VMs)

When the **Gondolin** extension is enabled and available on **B**, **B** advertises `peer.sandbox.only.v1` and lets **B**'s owner restrict an incoming peer link to **sandbox-only** execution (`sandboxOnly`).

- **B-owner-selected ceiling mode only:** Only **B**'s owner can choose `sandboxOnly` when creating a pairing offer or when narrowing an existing link in **Narrow permissions**. Home server **A** can never choose sandbox mode on a normal link, override a `sandboxOnly` ceiling back to host folders, or supply a sandbox ID.
- **Scope and shape:** Sandbox-only links require Gondolin to be available on **B** (live availability is shown in **Machines** on **B**), use **Orchestrate** (`own` reach), carry an empty host folder list (`folders: []`), and keep `allowWorktree` off.
- **Fresh, empty, offline micro-VMs:** Each session started over a sandbox-only link runs inside its own freshly provisioned, empty, offline (`networkMode: "off"`) **B**-managed Gondolin micro-VM bound exclusively to that link and session. Peer-managed sandboxes are hidden from **B**'s owner sandbox list, cannot reach **B**'s host folders or **B**'s owner sandboxes, and never expose internal sandbox IDs or `gondolin://` URIs to **A** (**A** displays a sandbox badge on the link, start sheet, session list row, and relayed session view).
- **Monotonic narrowing (`normal → sandboxOnly`):** In **Narrow permissions** on **B**, an existing normal link can be narrowed to `sandboxOnly` while Gondolin is available on **B**. Once narrowed, the link is locked to `sandboxOnly` and cannot be widened back to host folders (revoke and pair again to widen). Pre-narrowing non-sandbox host sessions on that link are immediately blocked from peer access and removed from **A**'s relayed session list, while **B**'s local owner retains full local access to them.
- **Fail-closed availability & cleanup:** If Gondolin is unavailable on **B** or a peer does not advertise `peer.sandbox.only.v1`, sandbox-only starts are clearly marked unavailable on **A** and refused — never silently falling back to host folders or worktrees. Revoking or expiring a link cleans up its peer-managed sandboxes while sparing **B**'s own owner sandboxes, and unattached sandboxes left by an interrupted start are swept automatically on restart.
- **Owner-only on A:** Guests, viewers, and one-session invitees on **A** cannot see **Machines**, view relayed sandbox sessions, or start/steer sandbox-only peer runs.

## Moving an idle session to a paired Pocket (`allowTransfer`, `peer.transfer.v1`)

An owner on **A** can move an eligible idle local session (ordinary local sessions only — never busy sessions, `peerOrigin` sessions, subagents, PiP, or remote/sandbox workspaces) to a paired **B** when **B** advertises `peer.transfer.v1` and **B**'s owner explicitly opted into **Allow session move** (`allowTransfer`) on that incoming link.

- **Explicit opt-in and ceiling rules:** `allowTransfer` is off in every preset by default, requires `start` scope plus granted folder labels and models, is refused on `sandboxOnly` links, cannot be used by agents or guests, and narrows monotonically (never widens without a new pairing). Moving tracked Git changes additionally requires **B**'s `allowWorktree` grant and a pinned Git repository root on **B** that already has the expected base commit locally (never fetches over the network).
- **Two-step preview and human confirmation:** **A** scans a bounded recent window of portable user/assistant text (never system prompts, tool calls/results, thinking blocks, attachments, uploads, credentials, or internal docs; `HiddenValues` redaction and secret screening run before export) plus optional safe tracked text Git changes (refusing untracked files, conflicts, symlinks, submodules, binaries, `.git`/`.gitmodules`/`.gitattributes`, and secret/env files). The **Move session** sheet shows the exact destination machine, folder label, model, and included/excluded summary, and binds them with a fresh source anchor hash on confirmation.
- **Independent validation & idle import on B:** **B** enforces a strict 2 MiB signed request body cap before parsing, independently validates all bounds, patch headers/modes/paths, secrets, and applied worktree contents inside a private (`0700`) **B**-managed worktree checked out at the locally present base commit with external Git drivers disabled, then atomically creates an idle `peerOrigin` session importing history strictly as context (no model dispatch, zero spend) with idempotent receipt deduplication so retries never create duplicate sessions or branches.
- **Source preservation & drift-safe archiving:** **A** never auto-deletes the local source session. If arrival is uncertain or the source changed, **A** preserves the source and offers same-operation retry/reconciliation; archiving the source happens only on explicit owner choice after verified signed success on **B** and zero source drift.

## One-way opt-in status reports

When a paired peer **B** sits behind a NAT or firewall that allows outbound connections to **A** while **A** cannot dial **B** directly, both owners can explicitly opt into **one-way status reports** (`POST /peer/v1/reports`) for that link.

- **Dual explicit opt-in (off by default):** Neither side sends or accepts reports until both owners turn it on. On **A**, toggling **Receive status reports** in **Machines** is strictly local and never dials **B**. On **B**, enabling **Send status reports** requires **B**'s owner to enter **A**'s explicit HTTPS address (or loopback `http://` for local testing, with the same TLS-terminating tunnel warning and opt-in as pairing).
- **Pinned identity verification before metadata:** Before sending any run or session metadata, **B** sends a signed zero-metadata `"verify"` handshake to **A** and confirms **A**'s pinned Ed25519 identity key. Unknown fields, mismatched peer IDs or link IDs, and unverified endpoints fail closed.
- **Strictly enum-only, same-link peer-origin runs:** **B** sends only bounded enum status and completion updates (`working`, `waiting`, `done`, `failed`, `aborted`, optional closed `stopBy` enum, session number, timestamps, and active run count) for eligible `peerOrigin` runs started by that exact link. No prompts, transcripts, tool output, file paths, commands, reverse tunnels, callbacks, or agent-injected inputs ever cross the report channel.
- **Distinct from live control:** In **A**'s **Machines** sheet and unreachable peer-list fallback, incoming reports render read-only under **Reported status (not live control)** with no live send, stop, open, or approval controls.
- **Unknown, stale, and bounded retention semantics:** Before the first report arrives, status stays **unknown** ("Waiting for reports"). If **B** stops reporting or goes offline, **A** displays the last received timestamp rather than implying live state. Reports use bounded 7-day retention and capped retries.
- **Immediate disable & fail-closed:** Either owner can disable reporting immediately in **Machines** (hiding reported status on **A** or stopping outbound delivery on **B** at once). Revoking, narrowing away access, link expiry, or turning **Peers off** stops and rejects reports fail-closed.

## Spend, limits, narrowing, revocation, and recovery

- **Observed spend vs spend limit:** **B** enforces its own spend cap, running-session cap, allowed models, canonical folders, and hourly rates regardless of what **A** sends. In **Machines**, **Observed spend** (actual B-observed spend for that link's principal, plus active running count and hourly rate usage) is always shown separately from the **Spend limit** cap. If a peer does not advertise observed spend or has not been verified yet, the UI marks observed spend unavailable rather than displaying the limit as spend.
- **Narrow permissions (on B):** Select **Narrow permissions** on any incoming link to remove scopes (including `approve`), turn off `allowAgents`, `allowWorktree`, or `allowTransfer`, narrow reach from `all` to `own`, narrow a normal link to `sandboxOnly` (when Gondolin is available on **B**), remove folder labels or models, or lower spend/running/rate caps. Narrowing applies immediately and never widens; to widen (including leaving `sandboxOnly`), revoke and pair again.
- **Revoke (on B):** Select **Revoke** on an incoming link. Choose whether to **also stop active runs started by this peer** (checked by default). **B** refuses the key at once, aborts open polls, prunes that link's queued peer inputs, and stops only that link's `peerOrigin` runs when checked (sparing local and other-link sessions and preserving any worktree edits on disk).
- **Unlink (on A):** Select **Unlink** on an outgoing link. **A** deletes its local link and caches first, then sends a signed best-effort unlink to **B** and reports whether **B** confirmed or must be revoked separately.
- **Address changes & restarts (recovery):**
    - After **A** restarts, re-enables Peers, or updates a peer's address (**Update address**), **A** marks the link **Probe required** and refuses to send content until a signed empty **Probe** verifies the pinned peer identity at that address.
    - Links unused for **30 days** expire automatically.
    - Turning **Peers off** immediately rejects all peer keys and stops relays without deleting saved links.
    - If files under `x.pocket-peers/` are damaged or have unsafe permissions, Peers fails closed until repaired.
- **Activity log:** Open **Activity** in **Machines → Peers** to inspect recent redacted events from `x.pocket-peers/audit.jsonl` (mode `0600`, rotates at 5 MiB keeping `audit.jsonl.1`).

## Explicit limits

- **Owner only, own machines only:** Guests, viewers, and one-session invitees never see or use Peers, peer orchestration, or remote approvals.
- **No agent approvals:** Agents and tools on **A** or **B** can never list, inspect, or answer Lancet Guard approvals through a peer link, even when `allowAgents` and `approve` are both enabled.
- **Own peer-started ordinary sessions only for `approve`:** Remote approvals never cover unrelated local sessions on **B** (even under **Drive** with reach `all`), another link's sessions, PiP, workspace sessions (`ssh://`, `gondolin://`, `remote://`), schedules, subagents, interactive `host.ask` forms, `ownerOnly` prompts, guard settings, or always-allow rules.
- **Worktrees require explicit opt-in, pinned repo roots, and verifiable POSIX private storage:** Subfolders of a git repo, bare/empty repos, non-git folders, symlinked `.git` directories, and hosts whose `<dataDir>/worktrees/` directory fails canonical, current-user ownership, or private `0700` checks cannot start peer worktrees. Because Pi Pocket does not verify Windows NTFS owner/ACL privacy for managed worktree storage, Windows **B** servers (and any **B** without verifiable POSIX user ownership) explicitly withhold `peer.worktree.v1` while keeping ordinary non-worktree peer sessions available. **A** cannot supply arbitrary repository URLs, filesystem paths, or branch names.
- **Sandbox-only grants require Gondolin on B and fail closed:** Sandbox-only links never fall back to host folders or worktrees when Gondolin is unavailable or when a peer lacks `peer.sandbox.only.v1`, never accept user-picked sandbox IDs, and never expose **B**'s owner sandboxes to any peer link.
- **One-hop orchestration only:** Remote workers on **B** (`peerOrigin`) cannot chain onto other peers or open additional workspaces.
- **No raw remote workspace or files:** Peers exposes only bounded session JSON — no `peer://` workspace scheme, no raw `exec`, no file browser, no uploads, and no generic HTTP proxy.
- **Each server keeps its own model sign-ins:** No provider credentials, browser cookies, or remote approval tokens ever cross a link.

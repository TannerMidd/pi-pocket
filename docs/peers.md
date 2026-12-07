# Peers (linked Pi Pockets)

Peers lets you link your own Pi Pocket servers on different machines so you can see and drive sessions across them from one single-origin app.

Each link is **one-way**: home server **A** calls peer server **B**; **B** never calls **A** and stores no address or credential for **A**. For two-way access, create one link in each direction. Links never chain.

Peers is **off by default**, **owner only**, and works **independently of the optional Remote machines (SSH) extension**.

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
        - **Drive** (suggested for your own machines): `list`, `read`, `start`, `message`, `stop`, reaching **all ordinary sessions** on **B** (never PiP, workspace sessions, or another link's sessions).
        - **Orchestrate**: `list`, `read`, `start`, `message`, `stop`, fenced to **only sessions this link starts** (`peerOrigin`).
        - **Watch**: `list`, `read` on all ordinary sessions — read-only, changes nothing.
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
    - All peer titles, steps, tool summaries, and transcript text render strictly as **escaped plain text** — no peer HTML, scripts, iframes, artifacts, Files, Changes, uploads, or browser panels.
    - **Open on `<machine>`** is a plain external link (`target="_blank" rel="noopener noreferrer"`) to **B**'s own origin and sign-in, carrying no credentials.
    - Live updates stream via bounded long-polling with explicit **Load more entries** pagination.
    - **Approvals (P1):** Lancet Guard approvals cannot be answered through a P1 peer link. When a session waits on **B**, the row, Peek tile, and read view show **"Waiting for approval on `<machine>`"** with an **Open on `<machine>`** link.
    - **Driving:** When granted, you can **Start** a new session (choosing from **B**'s canonical folder labels and allowed models; no worktree starts in P1), send **Follow up** or **Steer** plain-text messages, **Stop** a run (**Stop** works even past spend or rate limits), and **Archive / Unarchive**.
- **Explicit retry reconciliation:** Every start, message/steer, stop, and archive carries a caller-generated `operationKey`. If a call times out or loses transport, **A** never blind-retries. Instead, the UI keeps the exact request and offers **Retry same request** (reusing the same `operationKey` so **B** replays/recovers without duplicating) or **Discard**.

## Spend, limits, narrowing, revocation, and recovery

- **Observed spend vs spend limit:** **B** enforces its own spend cap, running-session cap, allowed models, canonical folders, and hourly rates regardless of what **A** sends. In **Machines**, **Observed spend** (actual B-observed spend for that link's principal, plus active running count and hourly rate usage) is always shown separately from the **Spend limit** cap. If a peer does not advertise observed spend or has not been verified yet, the UI marks observed spend unavailable rather than displaying the limit as spend.
- **Narrow permissions (on B):** Select **Narrow permissions** on any incoming link to remove scopes, narrow reach from `all` to `own`, remove folder labels or models, or lower spend/running/rate caps. Narrowing applies immediately and never widens; to widen, revoke and pair again.
- **Revoke (on B):** Select **Revoke** on an incoming link. Choose whether to **also stop active runs started by this peer** (checked by default). **B** refuses the key at once, aborts open polls, prunes that link's queued peer inputs, and stops only that link's `peerOrigin` runs when checked (sparing local and other-link sessions).
- **Unlink (on A):** Select **Unlink** on an outgoing link. **A** deletes its local link and caches first, then sends a signed best-effort unlink to **B** and reports whether **B** confirmed or must be revoked separately.
- **Address changes & restarts (recovery):**
    - After **A** restarts, re-enables Peers, or updates a peer's address (**Update address**), **A** marks the link **Probe required** and refuses to send content until a signed empty **Probe** verifies the pinned peer identity at that address.
    - Links unused for **30 days** expire automatically.
    - Turning **Peers off** immediately rejects all peer keys and stops relays without deleting saved links.
    - If files under `x.pocket-peers/` are damaged or have unsafe permissions, Peers fails closed until repaired.
- **Activity log:** Open **Activity** in **Machines → Peers** to inspect recent redacted events from `x.pocket-peers/audit.jsonl` (mode `0600`, rotates at 5 MiB keeping `audit.jsonl.1`).

## Explicit P1 limits

- **Owner only, own machines only:** Guests, viewers, and one-session invitees never see or use Peers.
- **No agent orchestration in P1:** Agent Teams / PiP cross-machine delegation, peer-relay approval answering (`approve`), and sandbox-only peer levels are planned for later phases (P2/P3).
- **No raw remote workspace or files:** Peers exposes only bounded session JSON — no `peer://` workspace scheme, no raw `exec`, no file browser, no uploads, and no generic HTTP proxy.
- **Each server keeps its own model sign-ins:** No provider credentials or cookies ever cross a link.

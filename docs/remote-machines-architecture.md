# Remote machines and paired Pi Pockets architecture

This document maps the boundaries, transports, trust fences, durability receipts, and recovery paths for **Paired Pi Pockets (Peers)** and the optional **Remote machines (SSH)** extension. For user setup and feature limits, see [peers.md](peers.md) and [extensions/remote-machines.md](extensions/remote-machines.md).

> [!NOTE]
> Diagrams use GitHub-native Mermaid syntax (GitHub renders them natively; the Starlight docs site renders `mermaid` fences as highlighted code blocks while validating all links and anchors). Every arrow and store below was traced against the implementing modules linked under each view; fresh physical pairing between two live machines remains tracked separately.

## 1. Local vs peer topology and transport separation

The browser stays strictly single-origin (`connect-src 'self'`). From **Menu → Machines** and session views, Home Server **A** keeps three distinct paths separated: core **Paired Pi Pockets** (where the agent, models, and durable conversation run on Peer Server **B**), optional **SSH machines** (where the agent stays on **A** and only tool execution or owner-only remote utilities cross SSH through `MachineConnections` to `pi-env`), and **Other Pi Pockets** (inert browser bookmarks owned by the optional extension, with zero server-to-server trust). In particular, the **SSH human terminal** is a short-lived owner-only PTY routed through `MachineConnections.openTerminal` with no agent tool and zero persistence, completely separate from **delegated peer worker transport**.

```mermaid
flowchart LR
    subgraph Browser["Browser (single-origin: connect-src 'self')"]
        UI["Machines sheet, Peer session view, TeamBar / PiP"]
        Tab["External browser tab (no shared cookies/trust)"]
    end

    subgraph ServerA["Home Server A (local Pi Pocket)"]
        IngressA["HTTP ingress<br/>raw /peer/v1/* & /api/peers/* guards"]
        PeerCoreA["Core Peers<br/>PeerClient + createNodePeerTransport (PeerTransport)"]
        AgentOrchA["Team / PiP dispatch<br/>PeerAgentSessionsService + PeerAgentReadService"]
        subgraph SshExtGroup["Optional Remote machines extension"]
            SshExtA["MachineConnections (wraps pi-env)<br/>OpenSSH -F ssh_config + known_hosts latch"]
            HumanTermA["Owner-only SSH human terminal<br/>RemoteTerminalManager (no agent tool)"]
            BookmarksA["Other Pi Pockets<br/>x.pocket-remote/pockets.json"]
        end
    end

    subgraph ServerB["Peer Server B (remote Pi Pocket)"]
        PeerIngressB["Peer ingress /peer/v1/*<br/>(HTTPS or peer-only tailnet-pin TLS 1.3)"]
        DurableB["B agent, models & pocket.sqlite<br/>peerOrigin-fenced conversations"]
    end

    subgraph RemoteHost["SSH Host (non-Pocket remote machine)"]
        PiEnv["Remote pi-env daemon<br/>exec/read/write/edit, openProcess, openTerminal"]
    end

    UI -->|"/api/peers/*, /api/peers/outgoing/*, /api/c/* & /api/events"| IngressA
    UI -->|"/api/x/remote-machines/*"| IngressA
    IngressA --> PeerCoreA
    IngressA --> SshExtA
    IngressA --> HumanTermA
    IngressA --> BookmarksA
    AgentOrchA -->|"Delegated worker RPC (role: agent)"| PeerCoreA

    PeerCoreA -->|"Ed25519-signed HTTPS or tailnet-pin TLS 1.3<br/>GET/POST /peer/v1/* (descriptor unauthenticated)"| PeerIngressB
    PeerIngressB --> DurableB

    HumanTermA -->|"openTerminal PTY (inert text, no disk/audit)"| SshExtA
    SshExtA -->|"Pinned OpenSSH"| PiEnv

    BookmarksA -.->|"URL list only"| UI
    UI -.->|"Open in new tab"| Tab
```

_Caption: Home Server **A** terminates all browser traffic. Paired Pi Pockets run agents on **B** over signed `/peer/v1/*` HTTPS or peer-only `tailnet-pin` TLS 1.3; SSH machines (including the owner-only human terminal) keep the agent on **A** and route tool/PTY calls through `MachineConnections` over OpenSSH to `pi-env`; bookmarks carry no server-to-server trust._

Implementing modules:

- Browser single-origin CSP and Machines UI: [`src/server/http/assets.ts`](../src/server/http/assets.ts), [`src/server/http.ts`](../src/server/http.ts), [`web/sheets/machines.js`](../web/sheets/machines.js), [`web/peer-session.js`](../web/peer-session.js)
- Core Peers transport and peer-only direct Tailnet listener: [`src/server/peers/client.ts`](../src/server/peers/client.ts), [`src/server/peers/transport.ts`](../src/server/peers/transport.ts), [`src/server/peers/endpoint.ts`](../src/server/peers/endpoint.ts), [`src/server/peers/direct-listener.ts`](../src/server/peers/direct-listener.ts), [`src/server/peers/peer-tls-cert.ts`](../src/server/peers/peer-tls-cert.ts), [`src/server/http/peer-routes.ts`](../src/server/http/peer-routes.ts)
- Optional SSH extension, human terminal, and bookmarks: [`src/server/extensions/remote-machines.ts`](../src/server/extensions/remote-machines.ts), [`src/server/extensions/remote-machines/connections.ts`](../src/server/extensions/remote-machines/connections.ts), [`src/server/extensions/remote-machines/terminal.ts`](../src/server/extensions/remote-machines/terminal.ts), [`src/server/extensions/remote-machines/terminal-route.ts`](../src/server/extensions/remote-machines/terminal-route.ts), [`src/server/extensions/remote-machines/pockets.ts`](../src/server/extensions/remote-machines/pockets.ts)

## 2. Pairing and owner consent vs runtime authorization

Pairing is a one-time human-owner ceremony on **B** and **A** that binds Ed25519 identities and a non-widening permission ceiling. Runtime authorization is re-checked on every request on both **A** and **B**—never inherited from pairing state alone—and opt-in one-way status reports traverse **A**'s own `/peer/v1/reports` ingress while staying strictly separate from live control.

### 2a. One-time pairing and receiving-owner consent

```mermaid
sequenceDiagram
    actor OwnerB as Owner on Server B
    participant B as Server B (PairingAuthority & PeerService)
    participant A as Server A (PeerClient & PeerService)
    actor OwnerA as Owner on Server A

    OwnerB->>B: POST /api/peers/enable (creates Ed25519 identity.json & replay.sqlite)
    Note over B: Discover endpoint: configured HTTPS,<br/>verified Tailscale Serve, or peer-only tailnet-pin TLS 1.3
    OwnerB->>B: POST /api/peers/offers (ceiling, scopes, flags)
    Note over B: 256-bit one-time secret in memory only<br/>(first use, 5 failed proofs, expiry, disable, or restart zeroes it)
    B-->>OwnerB: One-time pairing code (pocket-pair-v1:...)

    OwnerA->>A: POST /api/peers/outgoing/pair (paste code)
    A->>B: GET /peer/v1/descriptor (unauthenticated)
    B-->>A: Ed25519 pubkey + peerId + capabilities
    Note over A: Pin B pubkey/fingerprint locally before proof
    A->>B: POST /peer/v1/pair (HMAC-SHA256 + Ed25519 signed)
    B-->>A: Reciprocal HMAC + B-signed ceiling (pending confirm)
    Note over A: Link saved as pending confirmation<br/>(cannot send content yet)

    alt Owner B confirms fingerprint
        OwnerB->>B: POST /api/peers/pending/:linkId/confirm
        Note over B: Persist incoming link in links.json (0600)
        OwnerA->>A: Browser auto-probe via POST /api/peers/outgoing/:linkId/probe
        A->>B: POST /peer/v1/probe (signed empty probe)
        B-->>A: 200 OK (verified)
        Note over A: Record volatile #probedEndpoints -> Ready
    else Owner B rejects
        OwnerB->>B: POST /api/peers/pending/:linkId/reject
        Note over B: Bounded volatile rejection (up to 32 / 15m)
        A->>B: POST /peer/v1/probe (signed by exact rejected peer)
        B-->>A: B-signed 403 PAIRING_REJECTED
        Note over A: Stop auto-probe and show explicit decline
    end
```

_Caption: **B**'s owner defines the link ceiling and confirms **A**'s fingerprint before any link is persisted on **B**. **A** pins **B**'s key from `/peer/v1/descriptor` before proving the memory-only pairing secret and requires a verified `POST /peer/v1/probe` before transitioning to **Ready**._

### 2b. Runtime authorization and separate opt-in status reports

```mermaid
flowchart LR
    subgraph LocalA["Server A runtime guards & report receiver"]
        LiveOwnerA["admitLiveOwner + withOwnerRequestScope<br/>(unscoped owner, abort on onOwnerChange)"]
        AgentGateA["agent-authority.ts dual gate<br/>B allowAgents AND A agentsEnabled<br/>local owner non-peerOrigin (one-hop)"]
        ProbedA["Confirmed & probed endpoint gate<br/>(#probedEndpoints matches endpoint & gen)"]
        ReportsIngressA["A /peer/v1/reports ingress (createPeerIngress)<br/>default-off 404, caps, Ed25519 + A replay.sqlite<br/>active outgoing link, role: person only"]
        ReportsInA["PeerReportsInbox<br/>(reports-inbox.json, 256 KiB cap,<br/>read-only reported status)"]
    end

    subgraph ServerB["Server B"]
        subgraph IngressB["B /peer/v1/* inbound fence"]
            OffB["Default-off gate<br/>(404 when Peers disabled)"]
            PreCryptoB["Socket remoteAddress rate/body caps<br/>forbid 8 credential headers (cookie, auth, etc.)<br/>exact raw route & query match"]
            CryptoB["60s window + body SHA-256 + active link (30d idle)<br/>DurableReplayStore (replay.sqlite) + Ed25519 sig<br/>then role allowlist (agent: 6 session routes + events)"]
            FenceB["PeerPrincipal fence<br/>scope, reach (own/all), peerOrigin,<br/>no-chaining, sandboxOnly, allowWorktree,<br/>allowTransfer, human-only approve"]
        end
        ReportsOutB["B outbound PeerReportSender<br/>(dual opt-in, zero-metadata verify first,<br/>closed enum-only payloads)"]
    end

    LiveOwnerA --> ProbedA
    AgentGateA --> ProbedA
    ProbedA -->|"Signed /peer/v1/* (role: person or agent)"| OffB
    OffB --> PreCryptoB --> CryptoB --> FenceB

    ReportsOutB -.->|"Optional B -> A push<br/>signed POST /peer/v1/reports (never live control)"| ReportsIngressA --> ReportsInA
```

_Caption: Every runtime call re-verifies live owner or one-hop agent dual-gate authority on **A**, then passes **B**'s default-off, pre-crypto, Ed25519/replay, post-crypto role allowlist, and `PeerPrincipal` fences. Optional status reports travel outbound from **B** (`PeerReportSender`) into **A**'s full `/peer/v1/reports` ingress verification before reaching `PeerReportsInbox`._

Implementing modules:

- Pairing, identity, and endpoint discovery: [`src/server/peers/pairing.ts`](../src/server/peers/pairing.ts), [`src/server/peers/identity.ts`](../src/server/peers/identity.ts), [`src/server/peers/links.ts`](../src/server/peers/links.ts), [`src/server/peers/external-serve-discovery.ts`](../src/server/peers/external-serve-discovery.ts), [`src/server/peers/direct-listener.ts`](../src/server/peers/direct-listener.ts), [`src/server/peers/service.ts`](../src/server/peers/service.ts)
- Runtime guards, wire crypto, replay, and fence: [`src/server/http/peer-owner-scope.ts`](../src/server/http/peer-owner-scope.ts), [`src/server/http/peer-management-routes.ts`](../src/server/http/peer-management-routes.ts), [`src/server/http/peer-relay-routes.ts`](../src/server/http/peer-relay-routes.ts), [`src/server/http/peer-routes.ts`](../src/server/http/peer-routes.ts), [`src/server/peers/wire.ts`](../src/server/peers/wire.ts), [`src/server/peers/replay-store.ts`](../src/server/peers/replay-store.ts), [`src/server/peers/fence.ts`](../src/server/peers/fence.ts), [`src/server/peers/approvals.ts`](../src/server/peers/approvals.ts), [`src/server/peers/agent-authority.ts`](../src/server/peers/agent-authority.ts)
- One-way opt-in status reports: [`src/server/peers/reports-sender.ts`](../src/server/peers/reports-sender.ts), [`src/server/peers/reports-inbox.ts`](../src/server/peers/reports-inbox.ts), [`src/server/peers/reports-codec.ts`](../src/server/peers/reports-codec.ts)

## 3. Parent Team and PiP dispatch, provenance, and result/control path

Team leads (`team`) and PiP (`sessions`, `session_*`) share one tool surface that forks locally vs remotely on `on:` / `peer:` / `peerw:`. Source-bound handles separate read-only access to ordinary in-reach sessions (`peer:`) from owned worker control (`peerw:`). Structured delegation provenance travels across the wire as bounded data (`peer.agent.delegation.v1`) and is rendered inside **B**'s `peer-agent-message` fence without ever widening **B**'s `PeerPrincipal` authority; `operationKey` crosses the wire while **A** and **B** compute `intentHash` independently.

```mermaid
flowchart TB
    subgraph ParentA["Server A: Parent Lead or PiP"]
        LeadOrPipA["Parent lead or PiP conversation"]
        ToolsA["team tool / PiP session_* tools"]
        ForkA{"Local or remote?<br/>(on: / peer: / peerw:)"}
        LocalPath["Local LinkedSessions & Commands"]
        AuthA["agent-authority.ts<br/>(evaluateAgentPeerSourceAuthority:<br/>dual gate + one-hop ancestry)"]
        ReadSvcA["PeerAgentReadService<br/>issues source-bound peer: handles (read-only)"]
        SessSvcA["PeerAgentSessionsService<br/>issues source-bound peerw: handles<br/>(start/send/read/list/stop/archive + PeerWorkerCallsDoc)"]
        ProvA["RequestRefsDoc & DelegationDoc<br/>-> peer.agent.delegation.v1 (local intentHash)"]
        ProxiesDocA["PeerWorkerProxiesDoc<br/>(pocket.peer-worker-proxies)"]
        FollowA["Durable PeerWorkerFollowTask<br/>(pocket.peer-worker-follow: poll -> deliver)"]
        RoomA["Room zero-I/O projection<br/>view.peerWorkers (live unscoped owner only)"]
        BarUI["web/team-bar.js & web/pip.js<br/>inline local + remote workers"]
    end

    subgraph RemoteB["Server B: Fenced Peer Sessions"]
        ReadB["Ordinary in-reach sessions<br/>(PeerClient -> /peer/v1/sessions* projection)"]
        MutB["PeerMutationDelivery<br/>computes intentHash independently; defangs & wraps<br/>delegation in peer-agent-message fence"]
        WorkerB["Ownerless peerOrigin worker conversation<br/>(host folder, B worktree, or Gondolin sandbox)"]
        OutcomesB["PeerRunOutcomesDoc<br/>(7d / 500 per link + monotonic spend anchors)"]
    end

    LeadOrPipA --> ToolsA --> ForkA
    ForkA -->|"local"| LocalPath
    ForkA -->|"remote"| AuthA
    AuthA -->|"list / read (peer:)"| ReadSvcA
    AuthA -->|"start / send / read / stop / archive (peerw:)"| SessSvcA
    ProvA -->|"public provenance fields only"| SessSvcA

    ReadSvcA -->|"PeerClient: GET /peer/v1/sessions*"| ReadB
    SessSvcA -->|"PeerClient: POST /peer/v1/sessions* (operationKey)"| MutB
    MutB --> WorkerB
    WorkerB -->|"terminal run outcome + spend"| OutcomesB

    FollowA -->|"GET /peer/v1/events long-poll<br/>(fallback: GET /peer/v1/sessions + entries on reset)"| OutcomesB
    OutcomesB -.->|"terminal outcomes & spend deltas"| FollowA
    FollowA -->|"once-only fenced peer-worker-report<br/>+ monotonic USD spend (stop if over budget)"| LeadOrPipA
    SessSvcA --> ProxiesDocA
    FollowA --> ProxiesDocA
    ProxiesDocA -->|"read in Room (zero network I/O)"| RoomA
    RoomA --> BarUI
```

_Caption: Local and remote workers share the same lead/PiP tool surface and inline `TeamBar` view, while keeping source-bound `peer:`/`peerw:` handles, structured delegation fidelity, monotonic spend attribution, and durable outcome following strictly isolated across the **A → B** trust boundary._

Implementing modules:

- Team, PiP, and linked-session dispatch: [`src/server/extensions/agent-teams.ts`](../src/server/extensions/agent-teams.ts), [`src/server/extensions/pip.ts`](../src/server/extensions/pip.ts), [`src/server/linked-sessions.ts`](../src/server/linked-sessions.ts)
- Remote agent services, provenance codec, and durable follower: [`src/server/peers/agent-authority.ts`](../src/server/peers/agent-authority.ts), [`src/server/peers/agent-read.ts`](../src/server/peers/agent-read.ts), [`src/server/peers/agent-sessions.ts`](../src/server/peers/agent-sessions.ts), [`src/server/peers/delegation-codec.ts`](../src/server/peers/delegation-codec.ts), [`src/server/peers/worker-follow.ts`](../src/server/peers/worker-follow.ts), [`src/server/peers/run-outcomes.ts`](../src/server/peers/run-outcomes.ts), [`src/server/peers/mutations.ts`](../src/server/peers/mutations.ts)
- Delegation docs and parent work bar projection: [`src/server/docs.ts`](../src/server/docs.ts), [`src/server/delegation-service.ts`](../src/server/delegation-service.ts), [`src/server/room.ts`](../src/server/room.ts), [`web/team-bar.js`](../web/team-bar.js), [`web/pip.js`](../web/pip.js)

## 4. Durable receipts, idempotent retry, stop, and restart/recovery

Mutations never blind-retry across ambiguous transport failures. Callers persist or retain `{ operationKey, intentHash }` locally before sending so retries reconcile cleanly against **B**'s durable `PeerAdmissionDoc` receipt store. **B** keeps storage strictly bounded with a **512-slot general retention window** per link (shared by `start`/`message`/`archive` and `transfer`) and a dedicated **64-slot stop-receipt bucket**, distinct from owner-selected policy ceilings (`maxSpendUsd`, `maxRunningSessions`, `maxStartsPerHour`, `maxMessagesPerHour`). When either bucket reaches capacity, **B** evicts the oldest settled millisecond group(s) from that bucket and advances the persisted link-wide `minIssuedAtMs` watermark so evicted keys permanently fail closed with `409 OPERATION_KEY_EXPIRED` across all operations (never re-executing), while retained receipts in the other bucket stay replayable within the 24-hour key window. Eviction never touches `pending` receipts or advances `minIssuedAtMs` past any active `pending` receipt in either bucket or the incoming key's millisecond—**B** fails closed with `503 RECEIPT_CAPACITY` only when safe eviction cannot free a slot (all slots pending, same-millisecond saturation, or blocked by an older pending receipt). Dedicated `stopReceipts` keep `stop` available even when general receipts are saturated or spend/rate/running caps are reached. Session transfers (`POST /peer/v1/sessions/transfer`) dispatch through `PeerTransferDestination` directly into the shared general receipt bucket as a single-commit idle import, whereas link revocation (`stopPeerOriginRuns`) aborts `peerOrigin` tasks directly via `harness.abortTask` without going through `stopReceipts`.

```mermaid
flowchart TB
    subgraph CallersA["Server A callers (no blind auto-retry)"]
        AgentCallA["Agent: PeerWorkerCallsDoc<br/>persists operationKey + intentHash before send<br/>(settled pruned 30d / 1,000; no implicit source cap)"]
        HumanCallA["Human UI: peer-session / peer-start /<br/>peer-transfer / team-bar<br/>explicit Retry same request (same key) or Discard"]
    end

    subgraph AdmissionB["Server B durable admission & delivery (PeerAdmissionDoc)"]
        RecGenB["PeerMutationAdmission<br/>24h key window, 60s skew; 512/link bounded retention<br/>evicts oldest settled & advances minIssuedAtMs<br/>(503 RECEIPT_CAPACITY only if pending/same-ms blocks)"]
        TransferB["PeerTransferDestination (human-only)<br/>shares 512/link general retention & eviction planner;<br/>single-commit idle import (no PeerQueueDoc)"]
        RecStopB["Dedicated stop receipts: 64/link bounded retention<br/>evicts oldest settled & advances minIssuedAtMs<br/>bypasses spend/rate/running caps (keeps stop scope)"]
        Commit1B["Start Commit 1: create peerOrigin session<br/>+ save B-fenced prompt in PeerStartInputDoc"]
        Commit2B["Start Commit 2 / Message:<br/>admit directly when idle, else PeerQueueDoc<br/>(pocket.peer-queue / pocket.peer-steer); clear pending"]
        StopExecB["Exact controlled-run Stop<br/>expectedSubmissionIds (max 16) + requireControlledRun"]
    end

    subgraph Recovery["Restart, revocation & recovery invariants"]
        RecovA["A restart / disable / address change:<br/>#probedEndpoints cleared -> requires fresh probe;<br/>PeerWorkerFollowTask resumes via B PeerRunOutcomesDoc"]
        RecovB["B restart recovery:<br/>sweep stagedWorktrees & orphan peer sandboxes;<br/>invalidate in-memory approval challenges;<br/>reload replay.sqlite + direct-listener.json"]
        RevokeB["B revokeIncomingPeerLink:<br/>revoke link durably first, prune PeerQueueDoc,<br/>cleanup peer sandboxes, and if stopPeerOriginRuns<br/>abort peerOrigin tasks via harness.abortTask"]
        RecovSsh["SSH shutdown / restart:<br/>harness.close() BEFORE provider.shutdown() (5s bound)<br/>-> in-flight remote calls resume as interrupted"]
    end

    AgentCallA -->|"start / message / archive"| RecGenB
    HumanCallA -->|"start / message / archive"| RecGenB
    HumanCallA -->|"POST /peer/v1/sessions/transfer"| TransferB
    AgentCallA -->|"controlled-run stop"| RecStopB
    HumanCallA -->|"human stop"| RecStopB

    RecGenB -->|"new start"| Commit1B --> Commit2B
    RecGenB -->|"new message / steer"| Commit2B
    RecGenB -.->|"same key + same intentHash replay"| CallersA
    TransferB -.->|"same key + same intentHash replay"| HumanCallA
    RecStopB --> StopExecB

    Commit1B -.->|"crash before Commit 2"| RecovB
    RevokeB -.->|"bypasses stopReceipts"| Commit2B
```

_Caption: Both agent and human callers reuse the exact `operationKey` on retry. **B** bounds durable receipt storage per link (`512` general mutation/transfer slots and `64` dedicated stop slots) via oldest-settled millisecond eviction plus the persisted link-wide `minIssuedAtMs` watermark (retiring evicted keys with `409 OPERATION_KEY_EXPIRED`, never retiring active `pending` receipts, and failing closed with `503 RECEIPT_CAPACITY` only when safe eviction is blocked), commits starts in two durable steps, imports idle transfers in a single commit via `PeerTransferDestination`, binds worker stops to exact `expectedSubmissionIds`, and recovers cleanly across restarts and revocations._

Implementing modules:

- Caller receipt persistence and explicit UI retry: [`src/server/peers/agent-sessions.ts`](../src/server/peers/agent-sessions.ts), [`web/peer-session.js`](../web/peer-session.js), [`web/sheets/peer-start.js`](../web/sheets/peer-start.js), [`web/sheets/peer-transfer.js`](../web/sheets/peer-transfer.js), [`web/team-bar.js`](../web/team-bar.js)
- Receiver admission, receipts, queue, transfer destination, and controlled stop: [`src/server/peers/limits.ts`](../src/server/peers/limits.ts), [`src/server/peers/admission-codec.ts`](../src/server/peers/admission-codec.ts), [`src/server/peers/admission.ts`](../src/server/peers/admission.ts), [`src/server/peers/mutations.ts`](../src/server/peers/mutations.ts), [`src/server/peers/queue.ts`](../src/server/peers/queue.ts), [`src/server/peers/transfer-dest.ts`](../src/server/peers/transfer-dest.ts)
- Recovery, revocation, worktrees, and peer sandboxes: [`src/server/app.ts`](../src/server/app.ts), [`src/server/peers/service.ts`](../src/server/peers/service.ts), [`src/server/peers/replay-store.ts`](../src/server/peers/replay-store.ts), [`src/server/worktrees.ts`](../src/server/worktrees.ts), [`src/server/extensions/gondolin/peer-sandbox.ts`](../src/server/extensions/gondolin/peer-sandbox.ts), [`src/server/peers/approvals.ts`](../src/server/peers/approvals.ts)

## 5. SSH remote machines execution and workspace/human-tool path

Unlike Paired Pi Pockets, the optional `remote-machines` extension runs the Pi agent on **Server A** inside core's `isolated-workspace` policy (`ssh://`) and forwards only bounded execution, POSIX workspace operations, and explicit owner-only remote utilities over one pinned OpenSSH `pi-env` connection per machine (`MachineConnections`; `detached-jobs.ts` also imports error-classification helpers from `@earendil-works/pi-env`).

```mermaid
flowchart LR
    subgraph CoreA["Server A core policy & hooks"]
        IsoA["isolated-workspace.ts<br/>allows read/write/edit/bash, remote_mcp,<br/>and safe Pocket tools only"]
        SteerA["Owner-only authority<br/>provider.maySteer + resolveSshToolAuthority<br/>Lancet Guard: ownerOnly + ownerOnlyDecision"]
        WsAccessA["EnvWorkspaceAccess<br/>POSIX canonical root, physical dir checks,<br/>remote Files / Changes / Git write / Upload"]
    end

    subgraph ExtA["Optional remote-machines extension"]
        ExecEnvA["ExecutionEnv + wrapAuditEnv +<br/>remote-machines beforeTool/afterTool hooks"]
        AuditA["AuditLog + ToolExecTracker<br/>x.pocket-remote/audit.jsonl (5 MiB rotate)"]
        McpA["RemoteMcpManager (remote_mcp)<br/>pinned mcpGeneration, 32 KiB args / 16 KiB fenced"]
        TermA["RemoteTerminalManager (owner-only)<br/>M5 busy exclusion + terminalGenerations<br/>inert plain text, zero disk/audit"]
        PrevA["LoopbackPreviewManager (owner-only)<br/>fixed GET 127.0.0.1:port/ (no redirects/active MIME)"]
        JobsA["DetachedJobsManager (owner-only)<br/>Linux allowlisted systemd --user units"]
        ConnA["MachineConnections (wraps pi-env)<br/>OpenSSH -F ssh_config + known_hosts latch<br/>1 MiB JSON header / 16 MiB frame guard"]
    end

    subgraph HostR["Remote SSH host"]
        PiEnvR["pi-env daemon<br/>ExecutionEnv | openProcess | openTerminal"]
    end

    IsoA --> SteerA
    SteerA --> ExecEnvA --> ConnA
    SteerA --> McpA
    ExecEnvA --> AuditA
    WsAccessA -->|"onWriteAudit"| AuditA
    McpA -->|"non-secret summary"| AuditA
    WsAccessA -->|"writes blocked while human terminal open<br/>(read-only Files/Changes/Branches stay open)"| ConnA
    McpA -->|"openProcess + PipeTransport"| ConnA
    TermA -->|"openTerminal PTY"| ConnA
    PrevA -->|"openProcess (curl)"| ConnA
    JobsA -->|"openProcess (systemctl --user)"| ConnA
    ConnA -->|"pinned OpenSSH"| PiEnvR
```

_Caption: Core isolation and owner-only steering/guard checks gate `ssh://` tool execution (including `remote_mcp`) before `MachineConnections` reaches `pi-env`. Auditing is driven by `remote-machines` tool hooks, `wrapAuditEnv`, `EnvWorkspaceAccess.onWriteAudit`, `RemoteMcpManager`, and machine routes. Opening a human terminal blocks M5 workspace writes on that machine while keeping read-only inspection open; loopback preview, detached `systemd --user` jobs, and human terminal stay owner-only with no agent tool._

Implementing modules:

- Core isolation, workspace access, and guard: [`src/server/isolated-workspace.ts`](../src/server/isolated-workspace.ts), [`src/server/workspace-access.ts`](../src/server/workspace-access.ts), [`src/server/commands.ts`](../src/server/commands.ts), [`src/server/extensions/guard.ts`](../src/server/extensions/guard.ts)
- Extension entry, runtime, connections, and audit: [`src/server/extensions/remote-machines.ts`](../src/server/extensions/remote-machines.ts), [`src/server/extensions/remote-machines/runtime.ts`](../src/server/extensions/remote-machines/runtime.ts), [`src/server/extensions/remote-machines/connections.ts`](../src/server/extensions/remote-machines/connections.ts), [`src/server/extensions/remote-machines/ssh-config.ts`](../src/server/extensions/remote-machines/ssh-config.ts), [`src/server/extensions/remote-machines/audit.ts`](../src/server/extensions/remote-machines/audit.ts)
- Specialized SSH utilities: [`src/server/extensions/remote-machines/mcp.ts`](../src/server/extensions/remote-machines/mcp.ts), [`src/server/extensions/remote-machines/terminal.ts`](../src/server/extensions/remote-machines/terminal.ts), [`src/server/extensions/remote-machines/loopback-preview.ts`](../src/server/extensions/remote-machines/loopback-preview.ts), [`src/server/extensions/remote-machines/detached-jobs.ts`](../src/server/extensions/remote-machines/detached-jobs.ts)

# Remote machines and paired Pi Pockets architecture

This document maps the boundaries, transports, trust fences, durability receipts, and recovery paths for **Paired Pi Pockets (Peers)** and the optional **Remote machines (SSH)** extension. For user setup and feature limits, see [peers.md](peers.md) and [extensions/remote-machines.md](extensions/remote-machines.md).

> [!NOTE]
> Diagrams use GitHub-native Mermaid syntax. Every arrow and store below corresponds to the implementing modules linked under each view; fresh physical pairing between two live machines and an independent diagram-review pass remain tracked separately.

## 1. Local vs peer topology and transport separation

The browser stays strictly single-origin (`connect-src 'self'`). From **Menu → Machines**, Home Server **A** keeps three distinct paths separated: core **Paired Pi Pockets** (where the agent, models, and durable conversation run on Peer Server **B**), optional **SSH machines** (where the agent stays on **A** and only tool execution or owner-only remote utilities cross SSH to `pi-env`), and **Other Pi Pockets** (inert browser bookmarks with zero server-to-server trust). In particular, the **SSH human terminal** is a short-lived owner-only PTY with no agent tool and zero persistence, completely separate from **delegated peer worker transport**.

```mermaid
flowchart LR
    subgraph Browser["Browser (single-origin: connect-src 'self')"]
        UI["Machines sheet, Peer session view, TeamBar / PiP"]
        Tab["External browser tab (no shared cookies/trust)"]
    end

    subgraph ServerA["Home Server A (local Pi Pocket)"]
        IngressA["HTTP ingress<br/>raw /peer/v1/* & /api/peers/* guards"]
        PeerCoreA["Core Peers<br/>PeerClient + NodePeerTransport"]
        AgentOrchA["Team / PiP dispatch<br/>PeerAgentSessions + PeerAgentRead"]
        SshExtA["Optional Remote machines ext<br/>MachineConnections (sole pi-env importer)"]
        HumanTermA["Owner-only SSH human terminal<br/>RemoteTerminalManager (no agent tool)"]
        BookmarksA["Other Pi Pockets<br/>x.pocket-remote/pockets.json"]
    end

    subgraph ServerB["Peer Server B (remote Pi Pocket)"]
        PeerIngressB["Peer ingress /peer/v1/*<br/>(HTTPS or peer-only tailnet-pin TLS 1.3)"]
        DurableB["B agent, models & pocket.sqlite<br/>peerOrigin-fenced conversations"]
    end

    subgraph RemoteHost["SSH Host (non-Pocket remote machine)"]
        PiEnv["Remote pi-env daemon<br/>exec/read/write/edit, openProcess, openTerminal"]
    end

    UI -->|"/api/peers/* & /api/peers/outgoing/*"| IngressA
    UI -->|"/api/x/remote-machines/*"| IngressA
    IngressA --> PeerCoreA
    IngressA --> SshExtA
    IngressA --> HumanTermA
    IngressA --> BookmarksA
    AgentOrchA -->|"Delegated worker RPC (role: agent)"| PeerCoreA

    PeerCoreA -->|"Ed25519-signed HTTPS or tailnet-pin TLS 1.3<br/>POST /peer/v1/sessions* & GET /peer/v1/events"| PeerIngressB
    PeerIngressB --> DurableB

    SshExtA -->|"OpenSSH (-F ssh_config, known_hosts latch)"| PiEnv
    HumanTermA -->|"OpenSSH openTerminal PTY (inert text, no disk/audit)"| PiEnv

    BookmarksA -.->|"URL list only"| UI
    UI -.->|"Open in new tab"| Tab
```

_Caption: Home Server **A** terminates all browser traffic. Paired Pi Pockets run agents on **B** over signed `/peer/v1/*` HTTPS or peer-only `tailnet-pin` TLS 1.3; SSH machines keep the agent on **A** and send tool/PTY calls over OpenSSH to `pi-env`; bookmarks carry no server-to-server trust._

Implementing modules:

- Browser single-origin CSP and Machines UI: [`src/server/http/assets.ts`](../src/server/http/assets.ts), [`src/server/http.ts`](../src/server/http.ts), [`web/sheets/machines.js`](../web/sheets/machines.js), [`web/peer-session.js`](../web/peer-session.js)
- Core Peers transport and peer-only direct Tailnet listener: [`src/server/peers/client.ts`](../src/server/peers/client.ts), [`src/server/peers/transport.ts`](../src/server/peers/transport.ts), [`src/server/peers/endpoint.ts`](../src/server/peers/endpoint.ts), [`src/server/peers/direct-listener.ts`](../src/server/peers/direct-listener.ts), [`src/server/peers/peer-tls-cert.ts`](../src/server/peers/peer-tls-cert.ts), [`src/server/http/peer-routes.ts`](../src/server/http/peer-routes.ts)
- Optional SSH extension, human terminal, and bookmarks: [`src/server/extensions/remote-machines.ts`](../src/server/extensions/remote-machines.ts), [`src/server/extensions/remote-machines/connections.ts`](../src/server/extensions/remote-machines/connections.ts), [`src/server/extensions/remote-machines/terminal.ts`](../src/server/extensions/remote-machines/terminal.ts), [`src/server/extensions/remote-machines/terminal-route.ts`](../src/server/extensions/remote-machines/terminal-route.ts), [`src/server/extensions/remote-machines/pockets.ts`](../src/server/extensions/remote-machines/pockets.ts)

## 2. Pairing and owner consent vs runtime authorization

Pairing is a one-time human-owner ceremony on **B** and **A** that binds Ed25519 identities and a non-widening permission ceiling. Runtime authorization is re-checked on every request on both **A** and **B**—never inherited from pairing state alone—and opt-in one-way status reports stay strictly separate from live control.

### 2a. One-time pairing and receiving-owner consent

```mermaid
sequenceDiagram
    actor OwnerB as Owner on Server B
    participant B as Server B (PairingAuthority & PeerService)
    participant A as Server A (PeerClient & PeerService)
    actor OwnerA as Owner on Server A

    OwnerB->>B: Enable Peers (creates Ed25519 identity.json)
    Note over B: Discover endpoint: configured HTTPS,<br/>verified Tailscale Serve, or peer-only tailnet-pin TLS 1.3
    OwnerB->>B: POST /api/peers/offers (ceiling, scopes, flags)
    Note over B: 256-bit one-time secret in memory only<br/>(5 failed proofs, expiry, or restart zeroes it)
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
    subgraph LocalA["Server A runtime guards"]
        LiveOwnerA["admitLiveOwner + withOwnerRequestScope<br/>(unscoped owner, abort on onOwnerChange)"]
        AgentGateA["PeerAgentAuthority dual gate<br/>B allowAgents AND A agentsEnabled<br/>local owner non-peerOrigin (one-hop)"]
        ProbedA["Probed endpoint gate<br/>(#probedEndpoints matches endpoint & gen)"]
        ReportsInA["PeerReportsInbox<br/>(reports-inbox.json, 256 KiB cap,<br/>read-only reported status)"]
    end

    subgraph IngressB["Server B /peer/v1/* runtime fence"]
        OffB["Default-off gate<br/>(404 when Peers disabled)"]
        PreCryptoB["Socket remoteAddress rate/body caps<br/>forbid cookie & authorization headers<br/>exact raw route + role allowlist"]
        CryptoB["Ed25519 sig + 60s window<br/>DurableReplayStore (replay.sqlite)<br/>active link & 30d idle expiry"]
        FenceB["PeerPrincipal fence<br/>scope, reach (own/all), peerOrigin,<br/>no-chaining, sandboxOnly, allowWorktree,<br/>allowTransfer, human-only approve"]
        ReportsOutB["PeerReportSender<br/>(dual opt-in, zero-metadata verify first,<br/>closed enum-only payloads)"]
    end

    LiveOwnerA --> ProbedA
    AgentGateA --> ProbedA
    ProbedA -->|"Signed /peer/v1/* (role: person or agent)"| OffB
    OffB --> PreCryptoB --> CryptoB --> FenceB

    ReportsOutB -.->|"Optional B -> A push<br/>signed POST /peer/v1/reports (never live control)"| ReportsInA
```

_Caption: Every runtime call re-verifies live owner or one-hop agent dual-gate authority on **A**, then passes **B**'s default-off, pre-crypto, Ed25519/replay, link-expiry, and `PeerPrincipal` fences. Optional status reports travel in the opposite direction (**B → A**) only after dual opt-in and a zero-metadata `verify` handshake, carrying closed enums only._

Implementing modules:

- Pairing, identity, and endpoint discovery: [`src/server/peers/pairing.ts`](../src/server/peers/pairing.ts), [`src/server/peers/identity.ts`](../src/server/peers/identity.ts), [`src/server/peers/links.ts`](../src/server/peers/links.ts), [`src/server/peers/external-serve-discovery.ts`](../src/server/peers/external-serve-discovery.ts), [`src/server/peers/direct-listener.ts`](../src/server/peers/direct-listener.ts), [`src/server/peers/service.ts`](../src/server/peers/service.ts)
- Runtime guards, wire crypto, replay, and fence: [`src/server/http/peer-owner-scope.ts`](../src/server/http/peer-owner-scope.ts), [`src/server/http/peer-management-routes.ts`](../src/server/http/peer-management-routes.ts), [`src/server/http/peer-relay-routes.ts`](../src/server/http/peer-relay-routes.ts), [`src/server/http/peer-routes.ts`](../src/server/http/peer-routes.ts), [`src/server/peers/wire.ts`](../src/server/peers/wire.ts), [`src/server/peers/replay-store.ts`](../src/server/peers/replay-store.ts), [`src/server/peers/fence.ts`](../src/server/peers/fence.ts), [`src/server/peers/approvals.ts`](../src/server/peers/approvals.ts), [`src/server/peers/agent-authority.ts`](../src/server/peers/agent-authority.ts)
- One-way opt-in status reports: [`src/server/peers/reports-sender.ts`](../src/server/peers/reports-sender.ts), [`src/server/peers/reports-inbox.ts`](../src/server/peers/reports-inbox.ts), [`src/server/peers/reports-codec.ts`](../src/server/peers/reports-codec.ts)

## 3. Parent Team and PiP dispatch, provenance, and result/control path

Team leads (`team`) and PiP (`sessions`, `session_*`) share one tool surface that forks locally vs remotely on `on:` / `peer:` / `peerw:`. Source-bound handles separate read-only access (`peer:`) from owned worker control (`peerw:`). Structured delegation provenance travels across the wire as bounded data (`peer.agent.delegation.v1`) and is rendered inside **B**'s `<peer-agent-message>` fence without ever widening **B**'s `PeerPrincipal` authority.

```mermaid
flowchart TB
    subgraph ParentA["Server A: Parent Lead or PiP"]
        ToolsA["team tool / PiP session_* tools"]
        ForkA{"Local or remote?<br/>(on: / peer: / peerw:)"}
        LocalPath["Local LinkedSessions & Commands"]
        AuthA["PeerAgentAuthority<br/>(dual gate + one-hop ancestry)"]
        ReadSvcA["PeerAgentReadService<br/>issues source-bound peer: handles (read-only)"]
        SessSvcA["PeerAgentSessionsService<br/>issues source-bound peerw: handles<br/>PeerWorkerProxiesDoc + PeerWorkerCallsDoc"]
        ProvA["RequestRefsDoc & DelegationDoc<br/>-> peer.agent.delegation.v1 (intent-hashed)"]
        FollowA["Durable PeerWorkerFollowTask<br/>(pocket.peer-worker-follow: poll -> deliver)"]
        RoomA["Room zero-I/O projection<br/>view.peerWorkers (live unscoped owner only)"]
        BarUI["web/team-bar.js & web/pip.js<br/>inline local + remote workers"]
    end

    subgraph RemoteB["Server B: Fenced Remote Worker"]
        MutB["PeerMutationDelivery<br/>defangs & wraps delegation inside<br/>peer-agent-message fence (zero authority widening)"]
        WorkerB["Ownerless peerOrigin conversation<br/>(host folder, B worktree, or Gondolin sandbox)"]
        OutcomesB["PeerRunOutcomesDoc<br/>(7d / 500 per link + monotonic spend anchors)"]
    end

    ToolsA --> ForkA
    ForkA -->|"local"| LocalPath
    ForkA -->|"remote"| AuthA
    AuthA -->|"list / read"| ReadSvcA
    AuthA -->|"start / send / stop / archive"| SessSvcA
    ProvA -->|"public provenance fields only"| SessSvcA

    ReadSvcA -->|"GET /peer/v1/sessions*"| WorkerB
    SessSvcA -->|"POST /peer/v1/sessions* (operationKey + intentHash)"| MutB
    MutB --> WorkerB
    WorkerB -->|"terminal run outcome + spend"| OutcomesB

    OutcomesB -->|"GET /peer/v1/events long-poll"| FollowA
    FollowA -->|"once-only fenced peer-worker-report<br/>+ monotonic USD spend (stop if over budget)"| ParentA
    SessSvcA -->|"updates PeerWorkerProxiesDoc"| RoomA
    FollowA -->|"updates proxy run state"| RoomA
    RoomA --> BarUI
```

_Caption: Local and remote workers share the same lead/PiP tool surface and inline `TeamBar` view, while keeping source-bound `peer:`/`peerw:` handles, structured delegation fidelity, monotonic spend attribution, and durable outcome following strictly isolated across the **A → B** trust boundary._

Implementing modules:

- Team, PiP, and linked-session dispatch: [`src/server/extensions/agent-teams.ts`](../src/server/extensions/agent-teams.ts), [`src/server/extensions/pip.ts`](../src/server/extensions/pip.ts), [`src/server/linked-sessions.ts`](../src/server/linked-sessions.ts)
- Remote agent services, provenance codec, and durable follower: [`src/server/peers/agent-authority.ts`](../src/server/peers/agent-authority.ts), [`src/server/peers/agent-read.ts`](../src/server/peers/agent-read.ts), [`src/server/peers/agent-sessions.ts`](../src/server/peers/agent-sessions.ts), [`src/server/peers/delegation-codec.ts`](../src/server/peers/delegation-codec.ts), [`src/server/peers/worker-follow.ts`](../src/server/peers/worker-follow.ts), [`src/server/peers/run-outcomes.ts`](../src/server/peers/run-outcomes.ts), [`src/server/peers/mutations.ts`](../src/server/peers/mutations.ts)
- Delegation docs and parent work bar projection: [`src/server/docs.ts`](../src/server/docs.ts), [`src/server/delegation-service.ts`](../src/server/delegation-service.ts), [`src/server/room.ts`](../src/server/room.ts), [`web/team-bar.js`](../web/team-bar.js), [`web/pip.js`](../web/pip.js)

## 4. Durable receipts, idempotent retry, stop, and restart/recovery

Mutations never blind-retry across ambiguous transport failures. Callers persist or retain `{ operationKey, intentHash }` before sending so retries reconcile cleanly against **B**'s durable receipt store. **B** enforces a **512-receipt receiver cap** per link for general mutations (failing closed with `503 RECEIPT_CAPACITY`) while reserving a dedicated **64-slot stop-receipt bucket** so `stop` stays available even under saturation or spend/rate limits.

```mermaid
flowchart TB
    subgraph CallersA["Server A callers (no blind auto-retry)"]
        AgentCallA["Agent: PeerWorkerCallsDoc<br/>persists operationKey + intentHash before send<br/>(settled pruned 30d / 1,000; no implicit source cap)"]
        HumanCallA["Human UI: peer-session / peer-start /<br/>peer-transfer / team-bar<br/>explicit Retry same request (same key) or Discard"]
    end

    subgraph AdmissionB["Server B durable admission & delivery"]
        RecGenB["PeerMutationAdmission (PeerAdmissionDoc)<br/>24h key window, 60s skew<br/>general receipts cap: 512/link -> 503 RECEIPT_CAPACITY"]
        RecStopB["Dedicated stop receipts: 64/link<br/>evicts oldest settled & advances minIssuedAtMs<br/>bypasses spend/rate/running caps (keeps stop scope)"]
        Commit1B["Start Commit 1: create peerOrigin session<br/>+ save B-fenced prompt in PeerStartInputDoc"]
        Commit2B["Start Commit 2 / Message:<br/>PeerQueueDoc (pocket.peer-queue / pocket.peer-steer)<br/>clear PeerStartInputDoc.pending"]
        StopExecB["Exact controlled-run Stop<br/>expectedSubmissionIds (max 16) + requireControlledRun"]
    end

    subgraph Recovery["Restart, revocation & recovery invariants"]
        RecovA["A restart / disable / address change:<br/>#probedEndpoints cleared -> requires fresh probe;<br/>PeerWorkerFollowTask resumes via B PeerRunOutcomesDoc"]
        RecovB["B restart / revokeIncomingPeerLink:<br/>sweep stagedWorktrees & orphan peer sandboxes;<br/>invalidate in-memory approval challenges;<br/>reload replay.sqlite + direct-listener.json"]
        RecovSsh["SSH shutdown / restart:<br/>harness.close() BEFORE provider.shutdown() (5s bound)<br/>-> in-flight remote calls resume as interrupted"]
    end

    AgentCallA -->|"start / message / archive"| RecGenB
    HumanCallA -->|"start / message / archive / transfer"| RecGenB
    AgentCallA -->|"controlled-run stop"| RecStopB
    HumanCallA -->|"human stop"| RecStopB

    RecGenB -->|"new start"| Commit1B --> Commit2B
    RecGenB -->|"new message / steer"| Commit2B
    RecGenB -.->|"same key + same intentHash"| CallersA
    RecStopB --> StopExecB

    Commit1B -.->|"crash before Commit 2"| RecovB
    RecStopB -.->|"revoke with stop_runs"| RecovB
```

_Caption: Both agent and human callers reuse the exact `operationKey` on retry. **B** splits general mutation receipts (`512`/link fail-closed) from stop receipts (`64`/link evicting oldest settled), commits starts in two durable steps, binds worker stops to exact `expectedSubmissionIds`, and recovers cleanly after restarts on **A**, **B**, and SSH._

Implementing modules:

- Caller receipt persistence and explicit UI retry: [`src/server/peers/agent-sessions.ts`](../src/server/peers/agent-sessions.ts), [`web/peer-session.js`](../web/peer-session.js), [`web/sheets/peer-start.js`](../web/sheets/peer-start.js), [`web/sheets/peer-transfer.js`](../web/sheets/peer-transfer.js), [`web/team-bar.js`](../web/team-bar.js)
- Receiver admission, receipts, queue, and controlled stop: [`src/server/peers/limits.ts`](../src/server/peers/limits.ts), [`src/server/peers/admission-codec.ts`](../src/server/peers/admission-codec.ts), [`src/server/peers/admission.ts`](../src/server/peers/admission.ts), [`src/server/peers/mutations.ts`](../src/server/peers/mutations.ts), [`src/server/peers/queue.ts`](../src/server/peers/queue.ts)
- Recovery, revocation, worktrees, and peer sandboxes: [`src/server/app.ts`](../src/server/app.ts), [`src/server/peers/service.ts`](../src/server/peers/service.ts), [`src/server/peers/replay-store.ts`](../src/server/peers/replay-store.ts), [`src/server/worktrees.ts`](../src/server/worktrees.ts), [`src/server/extensions/gondolin/peer-sandbox.ts`](../src/server/extensions/gondolin/peer-sandbox.ts), [`src/server/peers/approvals.ts`](../src/server/peers/approvals.ts)

## 5. SSH remote machines execution and workspace/human-tool path

Unlike Paired Pi Pockets, the optional `remote-machines` extension runs the Pi agent on **Server A** inside core's `isolated-workspace` policy (`ssh://`) and forwards only bounded execution, POSIX workspace operations, and explicit owner-only remote utilities over one pinned OpenSSH `pi-env` connection per machine.

```mermaid
flowchart LR
    subgraph CoreA["Server A core policy & hooks"]
        IsoA["isolated-workspace.ts<br/>allows read/write/edit/bash, remote_mcp,<br/>and safe Pocket tools only"]
        SteerA["Owner-only authority<br/>provider.maySteer + resolveSshToolAuthority<br/>Lancet Guard: ownerOnly + ownerOnlyDecision"]
        WsAccessA["EnvWorkspaceAccess<br/>POSIX canonical root, physical dir checks,<br/>remote Files / Changes / Git write / Upload"]
    end

    subgraph ExtA["Optional remote-machines extension"]
        AuditA["AuditLog + ToolExecTracker<br/>x.pocket-remote/audit.jsonl (5 MiB rotate)"]
        McpA["RemoteMcpManager (remote_mcp)<br/>pinned mcpGeneration, 32 KiB args / 16 KiB fenced"]
        TermA["RemoteTerminalManager (owner-only)<br/>M5 busy exclusion + terminalGenerations<br/>inert plain text, zero disk/audit"]
        PrevA["LoopbackPreviewManager (owner-only)<br/>fixed GET 127.0.0.1:port/ (no redirects/active MIME)"]
        JobsA["DetachedJobsManager (owner-only)<br/>Linux allowlisted systemd --user units"]
        ConnA["MachineConnections (sole pi-env importer)<br/>OpenSSH -F ssh_config + known_hosts latch<br/>1 MiB JSON header / 16 MiB frame guard"]
    end

    subgraph HostR["Remote SSH host"]
        PiEnvR["pi-env daemon<br/>ExecutionEnv | openProcess | openTerminal"]
    end

    IsoA --> SteerA --> ConnA
    SteerA --> AuditA
    WsAccessA -->|"blocked while human terminal open"| ConnA
    McpA -->|"openProcess + PipeTransport"| ConnA
    TermA -->|"openTerminal PTY"| ConnA
    PrevA -->|"openProcess (curl)"| ConnA
    JobsA -->|"openProcess (systemctl --user)"| ConnA
    ConnA -->|"pinned OpenSSH"| PiEnvR
```

_Caption: Core isolation and owner-only steering/guard checks gate every `ssh://` session before `MachineConnections` reaches `pi-env`. Workspace mutations coordinate conservatively with the human-only PTY terminal, while loopback preview, detached `systemd --user` jobs, and human terminal stay owner-only with no agent tool._

Implementing modules:

- Core isolation, workspace access, and guard: [`src/server/isolated-workspace.ts`](../src/server/isolated-workspace.ts), [`src/server/workspace-access.ts`](../src/server/workspace-access.ts), [`src/server/commands.ts`](../src/server/commands.ts), [`src/server/extensions/guard.ts`](../src/server/extensions/guard.ts)
- Extension entry, runtime, connections, and audit: [`src/server/extensions/remote-machines.ts`](../src/server/extensions/remote-machines.ts), [`src/server/extensions/remote-machines/runtime.ts`](../src/server/extensions/remote-machines/runtime.ts), [`src/server/extensions/remote-machines/connections.ts`](../src/server/extensions/remote-machines/connections.ts), [`src/server/extensions/remote-machines/ssh-config.ts`](../src/server/extensions/remote-machines/ssh-config.ts), [`src/server/extensions/remote-machines/audit.ts`](../src/server/extensions/remote-machines/audit.ts)
- Specialized SSH utilities: [`src/server/extensions/remote-machines/mcp.ts`](../src/server/extensions/remote-machines/mcp.ts), [`src/server/extensions/remote-machines/terminal.ts`](../src/server/extensions/remote-machines/terminal.ts), [`src/server/extensions/remote-machines/loopback-preview.ts`](../src/server/extensions/remote-machines/loopback-preview.ts), [`src/server/extensions/remote-machines/detached-jobs.ts`](../src/server/extensions/remote-machines/detached-jobs.ts)

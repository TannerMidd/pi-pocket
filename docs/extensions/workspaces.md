# Execution environments for workspaces

A workspace provider lets a module run a session in an address such as `ssh://host/path`. A workspace address has a scheme of 2 characters or more, then `://`: `C:\work` and `D:` stay local paths. Pi Pocket stores the provider's canonical address in the session. It passes that address to the provider's `env` method for execution. It does not use the local machine when a provider is missing.

The interface is experimental since 0.28.0. It can change in a minor release. A module must check that `host.registerWorkspaceProvider` exists when it supports older servers.

```ts
const remove = host.registerWorkspaceProvider("ssh", {
    env(cwd) {
        return makeExecutionEnv(cwd);
    },
    async resolveCwd(cwd, signal) {
        signal?.throwIfAborted();
        return canonicalRemoteAddress(cwd, signal);
    },
});

web.onDispose(remove);
```

The provider must keep the `ssh` scheme in the canonical address. The authority of a provider's canonical address must identify the machine or sandbox. The resolver can receive an abort signal. It should stop work when that signal aborts. Since 0.34.0, session creation, session settings, extension routes' `request.createSession`, and linked-session starts pass an abort signal when one is available. The `env` method must return promptly. It can defer network work until execution.

Use `request.createSession({ cwd })` from an owner-only route to start a session. Only the owner can start a session on a workspace address, or move one there: Pi Pocket refuses a guest in session creation, in a session's settings, in a linked session's folder (given or taken from its source), and in a fork or a message sent again from a remote session. A guest can still steer a remote session that the owner shares unless the provider restricts steering with `maySteer`. The provider remains responsible for validating the remote host and path. Pi Pocket blocks its local file and Git actions for non-local workspace addresses: Files, Changes, branches, uploads, background tasks, artifact files, the design system and design exports, file paths in the browser, and pull request watches. Worktrees are not supported for remote workspaces. The system prompt leaves out this machine's AGENTS.md files and skills: the provider's module adds the remote project's context.

When a provider is missing or unloaded, Pi Pocket refuses execution, opens existing sessions on that scheme read-only with a message naming the scheme, and refuses new messages until the provider returns. A module that registers the same scheme replaces the active provider. Its disposer removes only that registration, so an earlier provider can resume.

## Isolated sandbox workspaces

Since 0.34.0 (breaking change of this experimental interface), every workspace provider is **isolated by default** (since 0.31.0, `isolated: true` opted in). Core enforces isolation regardless of which extensions are enabled:

- Only `ExecutionEnv` tools (`read`, `write`, `edit`, `bash`) and pure Pocket tools (`ask`, `ui`, `tool_search`, `subagent`, `codemode`, `schedule`, `goal`, `plan`, inline `artifact`, and session-scoped `memory`) may run. The host browser, host MCP tools, project/global memory writes, and arbitrary host tools are blocked.
- Host `commandEnv` variables are never injected into the workspace's `ExecutionEnv` (output secret redaction still runs).
- Sessions cannot be moved into or out of an isolated workspace, and isolated sessions cannot start linked sessions in another folder or message non-isolated linked sessions or isolated sessions on another machine or sandbox (core derives the boundary from `<scheme>://<authority>`).
- A provider that intentionally needs host tools, the host browser, host `commandEnv`, or moving sessions across the isolation boundary must explicitly set `isolated: false`.
- If a workspace URI's provider is disabled or unloaded, core treats it as isolated and fails closed until the provider returns.
- Implement `disposeWorkspace?(cwd)` to stop or clean up workspace resources when no active session remains on `cwd`.

## Optional hooks (since 0.34.0, experimental)

- `describe?(cwd)` returns `{ platform?: string; displayPath: string } | undefined` synchronously from what the provider already knows (never awaited). Core validates that returned values are single-line strings within length caps and uses them in the system prompt's `environment` section (omitting `Platform:` when no platform is given) and to pick POSIX or Windows path rules for core's secret guard and Lancet Guard in the remote namespace (falling back to the URI's path part with POSIX rules when `describe` is absent).
- `maySteer?(cwd, user)` returns whether `user` (`{ id, role }`) may steer a session working in `cwd`. Missing means yes. When it throws, or while no provider is registered, only the owner may.
- `workspaceAccess?(cwd)` optionally returns a bounded `WorkspaceAccess` adapter on demand (never performing network I/O during construction or session listing) for Files, Changes, current branch, `@` suggestions, and explicitly opted-in owner-only Git writes, or `undefined` when unavailable. Because pathname-based checks and final-component `O_NOFOLLOW` do not pin mutable ancestor directories into a descriptor-anchored security sandbox, core restricts remote `WorkspaceAccess` fail-closed to the live account owner before invoking `workspaceAccess(cwd)` or performing network I/O, and revalidates live owner authority, session location, active provider registration, machine generation, and availability after async awaits before delivering read results, updating caches/views, expanding `@` mentions, or dispatching confirmed mutations (returning static redacted errors when unavailable). Viewers, guests (even if steering is enabled), isolated non-owner agents, and stale grants remain denied until a provider supplies descriptor-anchored confinement throughout every operation. Windows remotes are explicitly withheld (`unsupported_platform`) without network I/O.
- `workspaceWriteCapabilities?(cwd)` optionally declares synchronously (zero network I/O) which bounded remote write operations (`revertChange`, `switchLocalBranch`, `uploadFile`) the provider opts into for `cwd`. Missing or falsy capabilities keep writes disabled. Core never enables remote worktrees, new-branch creation via `inRepository`, or remote deletion of untracked/newly-added files. Git write confirmations pin physical repository identity (`st_dev`/`st_ino` of canonical root and `.git`) plus commit/file/branch state as pre-dispatch checks, and `uploadFile` writes only server-generated private (`0600`) filenames inside `<cwd>/.pi-pocket-uploads/session-<id>/` (`0700`) via atomic no-clobber POSIX hard-linking without touching `IssuedUploadsDoc` or model inputs (neither is an atomic lock against unrelated OS processes running under the same remote account).
- `workspaceGeneration?(cwd)` optionally returns a synchronous opaque machine/trust generation string for `cwd` (zero network I/O) that changes whenever machine target configuration, enabled state, or host key trust changes so core can invalidate cached previews and refuse stale write confirmations behind the same `cwd`.
- `shutdown?()` runs once during server shutdown, **after** the harness closes, for each provider registered when `app.close()` began (even if the module's `web.onDispose` unregistered it meanwhile). Bounded to 5 s; a throw is logged and shutdown continues. Use `host.closing()` inside `web.onDispose` to tell a live module reload (close connections now) from server shutdown (leave connections for `shutdown()` so running remote tool calls resume as interrupted after restart).

# API versions

This page tells how Pi Pocket marks the age and the stability of each part of the extension API. It also tells how a module works with an older or a newer Pi Pocket. [API stability](../policies/api-stability.md) gives the rules for changes and for removals.

## The API version

`web.api` on the server and `pocket.version` in the browser give the version of the extension API. It is 2 since 0.19.0. It was 1 from 0.14.0.

The version goes up only when a change breaks something that modules use. Additions do not change it.

- **Why 2:** Pi Durable 1.2 renamed the result field of a tool from `content` to `output`. Pi Pocket still reads `content` from the `execute` of a drop-in's tool. But a hook (`afterTool`) or a wrap (`wrapTool`) that returns `content` gives the model an empty result, with no error.
- **The oldest supported version is 1.** A module that exports `pocketApi = 1`, or no `pocketApi`, still loads. A module for an older version than 1 does not load.
- **A module that returns `output` exports `pocketApi = 2`.** Pi Pocket 0.18 then refuses it with a clear message, and does not give the model an empty result.
- **The manifest has its own version.** The manifest's `api` (3 for the beta 5 model) is the version of the manifest, not of the extension API. The extension API stays 2: `pocketApi` goes up only when a change breaks modules, and beta 5 only adds. A module with a manifest of `api: 3` exports `pocketApi = 2`, or none.

Since 0.21.0, document definitions should name `checkpointWhen` in every `defineDoc` or `defineDocFamily` call. When it is missing, Pi Pocket supplies `checkpointWhen: () => false` for older drop-ins, and logs the module and the document kind. Explicit policies stay as they are. Since 0.21.0 (Pi Durable 1.4), a task must not use `TaskRuntime.sleep()`: it must wait with durable `sleepUntil()` checkpoints.

Since 0.28.0 (Pi 1.5), the main entry of `@earendil-works/pi-ai` does not export TypeBox's `Type`. A drop-in that imports `Type` from it still gets it: Pi Pocket gives drop-ins pi-ai with TypeBox's `Type` added, so their tool schemas stay as they were. New code builds its schemas with `@earendil-works/pi-schema` ([Tools](../tools.md#define-a-tool)). Since then, a watch listener (`api.watchDoc`) gets one call: `watch.start(async (call, context) => …)`, with `call.value`, `call.ops`, and `call.retired` when `call.kind` is `"value"`. A document that is retired does not end its watch with a `null` value any more: the next call has `retired: true`.

Since 0.30.0 (Pi 1.6), Pi Durable names `runEndTask` and `RunEndTask` `hookTask` and `HookTask`. A drop-in that imports the old names still gets them. A tool's `execute` can return a park in place of a result ([Tools](../tools.md#return-a-result)), and a sleeping task's `until` can be missing. The `durationMs` of a tool result is the time from the call's first run to its result, not the time of its last run.

Since 0.31.0 (Pi 1.7), Pi Durable tags tool parks (`{ kind: "sleep" | "wait", … }`), wraps (`{ kind: "tool" | "section", … }`), `onYield` results (`{ kind: "continue" | "tasks", … }`), `beforeCompact` results (`{ kind: "decline" }` / `{ kind: "summary", summary }`), and `SignalState` (`{ kind: "value", value }` / `{ kind: "expired" }`), and names the transactional submission method `Conversation.admit(tx, draft)`.

Since 0.33.0 (Pi 1.8), an `ExecutionEnv` must have `flushDir(path, context)`: it puts the names in a folder on disk, and fails with `not_directory` when the path is not a folder. A workspace provider with an environment of its own must add it, or TypeScript refuses the environment. Pi Pocket does not call it. Pi Durable refuses a document kind or a task kind with a lone surrogate or NUL, a document key that is empty or has NUL, and a request ID that is empty or has a lone surrogate or NUL. It changes a lone surrogate in a document key to U+FFFD.

Since 0.34.0 (Pi 1.10; Pi Pocket skips Pi 1.9), Pi Durable sends only the prompt sections and tool declarations that changed mid-conversation. A changed section keeps its place; a new section, or one back after a removal, comes after the others until the next compaction's baseline, which lists them in the extensions' order again. A hook is refused only on the built-in tasks (`pi.generation`, `pi.tool`, `pi.compaction`), not on every `pi.` task. An input entry's kind may start with `pi.`, but `pi.` kinds stay reserved for Pi by convention. `pi.live` is version 4: a retry and a compaction's retry carry `from`, when the backoff was scheduled, beside `at`. `pi.tool` is version 5. A tool can name its own code-mode `namespace`, an extension can declare `namespaces` with `pending: true` (an MCP server that connects), and `executeTool()` takes a `namespace` option (`NestedCallOptions`). `NestedToolExecutionResult.structured` says whether `structuredOutput` is the tool's value. A `FileSystem` can have `openFileSearch`, and an untagged prompt section's key may be any non-empty text. In `@earendil-works/pi-codemode`, a script's `tools.Bash` calls the one tool that differs only in case and punctuation (`bash`), and a namespace can be written as a member (`tools.mcp.github.get_me`). `@earendil-works/pi-codemode/discovery` and `/names` are new. `ProviderModelConfig` adds optional `rank`, `label`, `samplingParamsByThinkingLevel`, and `compat`, and `isMcpInputSchemaDeclarable` (`@earendil-works/pi-mcp`) is new. Pi adds the `google-ai-ultra` provider with Pi's own Google client, which Google approved for Pi only, so Pi Pocket takes it out of its model runtime, and refuses an OAuth sign-in under that id.

## `pocketApi`

A module can export `pocketApi`: the server module, the browser module, or both.

```typescript
export const pocketApi = 2;
```

A Pi Pocket with an older API version does not set up such a module. It says why in the Extensions sheet.

The browser reads `pocketApi` after it imports the browser module. Thus keep the browser module's top level to declarations, and do its work in the default export.

## Since, Stable, Experimental, and Internal

Each member in the reference and in [types/pocket.d.ts](../../../types/pocket.d.ts) has two marks:

- **Since 0.14.0**: the first release of Pi Pocket that has the member. A pre-release counts as its release. In the types file, this is `@since`.
- **Unreleased**: the member is in development builds only (`@since unreleased`). No published version is implied.
- **Stable**: the member changes only as the stability policy says.
- **Experimental**: the member can change, or go, in any minor release (`0.15.0`), but never in a patch release (`0.14.1`). See A4 and A14 in [API stability](../policies/api-stability.md#experimental). In the types file, this is `@experimental`. In 0.14.0, `host.linkedSessions` is the only experimental member.

**Internal** code, such as the app's private service implementations, is not a module API. Both bundled modules and drop-ins use the [same host](host.md#host-boundary).

## Older and newer Pi Pocket

### Customization since 1.0.0

The features in this list first appear in 1.0.0-beta.1. They are experimental. The extension API version stays at 2.

- [Points and services](../points.md): `definePoint`, `contribute`, `usePoint`, `provide`, `use`, and `onService`.
- On the server: [`host.canSteer`](host.md#cansteer), [`host.ownerOnlySession`](host.md#owneronlysession), `access` in [`web.settings`](web.md#settings), [tool reviews](host.md#approvals), [shared utilities](types.md#server-imports), [provider lookup](web.md#provide) and [cleanup reasons](web.md#ondispose).
- For models: [`host.registerNativeProvider`](host.md#registernativeprovider), [`reportUsage`](host.md#reportusage), [`requestPlace`](host.md#requestplace), [`agentEnv`](host.md#agentenv), [`installOnnxRuntime`](host.md#installonnxruntime), and the event `session.accepted`.
- For conversations and work: [cards](host.md#cards), [Relay](host.md#relay), [PiP](host.md#pip), [schedules](host.md#schedules), [watches](host.md#watches), [agent runs](host.md#agentruns) and [persisted script calls](../tools.md#persisted-script-calls).
- For creation: [artifacts](host.md#artifacts), [design](host.md#design) and [widgets](host.md#widgets).
- For the session list: the service [`core:session-list`](pocket.md#sessionlistservice), [its points](../points.md#the-session-lists-points), and `tab`, `kept`, `show`, `keep`, and `find` in the view `sessions`.
- For home: the part `List`, and the service [`core:home`](pocket.md#homeservice).
- [`pocket.style`](pocket.md#style) gives a promise of whether the stylesheet applies.
- [Navigation](../views.md#navigation-the-rail-and-a-phones-bottom-bar) has ordered entries and session shortcuts. [`useScrollMore`](pocket.md#usescrollmore) tracks vertical scrolling.
- [Workspace](../views.md#workspace-the-whole-window) can show several live sessions side by side. [Workbench](../../examples/workbench.ts) and [Next up](../../examples/workbench-next.ts) show how two modules can share a workspace.
- For the conversation: [individual steps](../views.md#individual-steps), [tool cards](../points.md#tool-cards), [PiP](../points.md#pip) and [Assistant](../views.md#assistant-the-voice-screen).
- For other screens and their controls: [navigation menus](../points.md#navigation-menus), [boards and peek tiles](../views.md#running-the-running-now-board), [artifacts and widgets](../points.md#artifacts-and-widgets), [automations](../points.md#background-commands-schedules-and-watches) and [Browser](../points.md#the-browser-screen).
- Pieces for panels: [`HtmlPreview`](pocket.md#htmlpreview) and the ones after it.
- In the web app: [views](../views.md), the navigation rail slot, [`openHome`](pocket.md#openhome), [file viewers](../file-viewers.md), and [mention sources](../mentions.md).
- In the server and browser modules: [personal preferences](../services-settings.md#personal-preferences).
- On existing registrations: [action keys](../action-keys.md) and [tool results](../tool-calls.md#draw-the-result). Older apps ignore those optional fields.

1.0.0-beta.2 adds experimental support for versioned records, versioned browser services, screen contracts, layers and drafts in step extras, views and layers. 1.0.0-beta.3 adds replaceable editors and transcripts, independent interactive panes, screen controllers and protected control layouts, portable layouts, workspace and group sharing, typed record queries and indexes, and npm application bundles. 1.0.0-beta.4 adds the [depth features](web.md#depth-features), each there only while it is on: owned stores (`web.store`), agent facets (`web.agentFacet`, `web.agentRpc`), machine builds (`host.buildExtension`, `host.loadNativeAddon`), [Knots](../knots.md) (`web.defineKnotType`, `web.defineKnotInterface`, `web.knots`, `host.knots`), and wider records with named joins and live queries (`pocket.watchQuery`). 1.0.0-beta.5 adds the [manifest](../model.md) (`api: 3`), [`web.data`](web.md#data), `web.native`, `ctx.data` and `ctx.use` in the agent entry, and `pi-pocket/testing`. It marks `web.records`, `web.store`, `withDurable`, `web.agentFacet`, `ctx.serviceCall` and `host.loadNativeAddon` deprecated: they work in beta 5, and beta 6 removes them. The reference marks features from all five betas **Since 1.0.0**.

Check each function where you use it, such as `pocket.contribute?.(…)`. For example, `pocket.view?.(spec)` leaves the built-in view in place if the browser has no `view`. Test `web.preferences` separately on the server. If a feature is essential, tell the owner when it is missing. If a gallery entry needs one of these features, set `minPocket` to `1.0.0`.

### Members that are new

Pi Pocket reloads a module when you edit it, but the host changes only when the server restarts. A module that uses a member that is new to the host must work without it until then. Check that the member is there, and do as before when it is not:

```typescript
if (typeof host.heldBack === "function") {
    // Use host.heldBack.
}
```

A module that calls a member that is not there fails at its first use, in all sessions.

### Pi Pocket before 0.14.0

A Pi Pocket before 0.14.0 knows neither `pocketApi` nor `web`. There, a module that adds to the app fails at its first `web.route` or `web.client`. The Extensions sheet shows the error.

### Gallery entries

A gallery entry gives `pocketApi` and `minPocket`: the API version and the oldest Pi Pocket that the extension needs. The gallery hides an entry that needs a newer API or a newer Pi Pocket. See [Gallery entry](gallery-entry.md#pocketapi).

## When each part came

Each member in the reference has its own Since line. These parts came together:

| Part                                                                                                                                                                                                                          | Since  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Built-in modules, the host, tools, sections, hooks                                                                                                                                                                            | 0.1.0  |
| Drop-ins in the drop-in folder                                                                                                                                                                                                | 0.3.0  |
| `web`: routes, browser modules, events, cleanups                                                                                                                                                                              | 0.14.0 |
| `pocketApi`, `web.api`, and `pocket.version`                                                                                                                                                                                  | 0.14.0 |
| `pocketApi` 2                                                                                                                                                                                                                 | 0.19.0 |
| Slash commands (`web.command`)                                                                                                                                                                                                | 0.14.0 |
| `pocket.toolCall`                                                                                                                                                                                                             | 0.14.0 |
| `host.linkedSessions`                                                                                                                                                                                                         | 0.14.0 |
| `pocket.panel` and `pocket.status` (experimental)                                                                                                                                                                             | 0.19.0 |
| Slots: `pocket.topbar`, `composerButton`, `replyAction`, `insertText`, `arrange` (experimental)                                                                                                                               | 0.19.0 |
| `cwd` in `host.linkedSessions.start` and the human-bound `linkedSessions.start`                                                                                                                                               | 0.19.0 |
| `stop` and `archive` on `host.linkedSessions` (experimental)                                                                                                                                                                  | 0.28.0 |
| The session list: `pocket.sessionChips`, `sessionAction`, `sessionFilter`, `sessionSearch`, and `WebRequest.sessions` (experimental)                                                                                          | 0.20.0 |
| `host.registerModelProvider` (experimental)                                                                                                                                                                                   | 0.20.0 |
| `host.fetchPublic` (experimental)                                                                                                                                                                                             | 0.20.0 |
| Keys in the message boxes: `pocket.composerKey` (experimental)                                                                                                                                                                | 0.20.0 |
| The session's messages: `pocket.onConversation`, `messages`, `reveal` (experimental)                                                                                                                                          | 0.20.0 |
| `group` in `pocket.menu` (experimental)                                                                                                                                                                                       | 0.21.0 |
| Public pages: `web.publicPage` and `web.links` (experimental)                                                                                                                                                                 | 0.22.0 |
| People's values and the browser: `host.ask`, `hide`, `commandEnv`, `browser` (experimental)                                                                                                                                   | 0.22.0 |
| Events, services, and settings: `host.on`, `web.provide`, `use`, `onService`, `settings`, `setting`, `onSettings`, `pocket.settings`, `onSettings` (experimental)                                                             | 0.22.0 |
| Give PiP a message: `pocket.pip.ask` (experimental)                                                                                                                                                                           | 0.26.0 |
| A person's role: `host.roleOf` (experimental)                                                                                                                                                                                 | 0.27.0 |
| The page's scroll position: `scroll` in the `host.browser` snapshot (experimental)                                                                                                                                            | 0.27.0 |
| Answers to pick on an ask's card: `header`, `choices`, `multiple`, and `other` in `AskField` (experimental)                                                                                                                   | 0.27.0 |
| Read-only conversation and descendant usage: `ConversationWebRequest.conversationUsage` (experimental)                                                                                                                        | 0.28.0 |
| How a run stopped: `outcome` and `failure` on `run.ended`, and `failed` on a linked session (experimental)                                                                                                                    | 0.28.0 |
| `host.sessions.start` (experimental)                                                                                                                                                                                          | 0.28.0 |
| Workspace providers: `host.registerWorkspaceProvider`, `host.cwdOf`, and `WebRequest.createSession` (experimental)                                                                                                            | 0.28.0 |
| Presented inputs: `web.presentEntry` and `pocket.entryPresentation` (experimental)                                                                                                                                            | 0.28.0 |
| Fenced blocks and inline math: `pocket.fence` and `pocket.mathInline` (experimental)                                                                                                                                          | 0.28.0 |
| `answers` from `linkedSessions.send` (experimental)                                                                                                                                                                           | 0.28.0 |
| `linkedSessions.reports`: a lead turns off run-end answers (experimental)                                                                                                                                                     | 0.29.0 |
| `options.artifact` and `options.version` in `pocket.openConversation`: open an artifact of that session (experimental)                                                                                                        | 0.29.0 |
| `subagents: "always"` on a tool: the tool comes with every subagent that has a tool list (experimental)                                                                                                                       | 0.29.0 |
| `host.pendingApprovals`: read-only approval snapshots and events (experimental)                                                                                                                                               | 0.30.0 |
| `host.annotateTurns`: notes for the model after a person's message (experimental)                                                                                                                                             | 0.30.0 |
| Classifier: `host.classifierModel`, `host.classify`, and `ClassifyRequest` (experimental)                                                                                                                                     | 0.31.0 |
| Surface components: `web.surfaceComponent` and `pocket.surfaceComponent` (experimental)                                                                                                                                       | 0.31.0 |
| Isolated workspace providers and workspace helpers: `WorkspaceProvider.isolated`, `WorkspaceProvider.disposeWorkspace`, `WorkspaceProvider.unavailable`, `WebRequest.archiveSession`, and `WebRequest.folders` (experimental) | 0.31.0 |
| `linkedSessions.role`: a session's part in its team, for its prompt (experimental)                                                                                                                                            | 0.33.0 |
| Stops by the lead only, with `reason`, `keepJobs`, `withdrawn`, `jobs`; `busy` and `queued` from `send`; `stop` on `run.ended`; more state on a linked session (experimental)                                                 | 0.33.0 |
| `worktree` on `linkedSessions.start`, and `linkedSessions.changed` for the same-file note (experimental)                                                                                                                      | 0.33.0 |
| `linkedSessions.step`, and `step` on a session entry (experimental)                                                                                                                                                           | 0.33.0 |
| `host.compaction.start`: compact a session's context (experimental)                                                                                                                                                           | 0.33.0 |
| `export const pip = true`: a module's extensions go to PiP too (experimental)                                                                                                                                                 | 0.33.0 |
| `reason` on `host.compaction.start`: `"manual"` or `"threshold"` (experimental)                                                                                                                                               | 0.34.0 |

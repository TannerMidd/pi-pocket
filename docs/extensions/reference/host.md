# host

The host is the first argument of a module's default export. A module uses it to read from Pi Pocket and to report to it. To add to the app, a module uses [`web`](web.md), the second argument.

The host does not change when a module reloads. It changes only when the server restarts. Thus a module that uses a member newer than the running server must check that the member is there. [Using the host](../host.md) tells you how.

The types are `Host` and the types that it uses, in [types/pocket.d.ts](../../../types/pocket.d.ts). [Types for your editor](types.md) tells you how to import them.

## Running version

### `pocketVersion`

```ts
readonly pocketVersion: string;
```

Since 0.16.0 · Stable

The running server's package version, including a pre-release suffix when present. It is read at server startup, not from files that an update replaced later. It is not the extension API level (`web.api`). Check that this member exists on older servers. A version-monitor extension can compare this value with a release obtained by its own server code, then show a notice; this member does not fetch updates or restart the server.

## Folders

### `dataDir`

```ts
readonly dataDir: string;
```

Since 0.1.0 · Stable

Pi Pocket's data folder. It is `~/.pi-pocket`, unless `PI_POCKET_DIR` or the `--data` option gives another folder. The drop-in folder is `extensions/` in it.

### `agentDir`

```ts
readonly agentDir: string;
```

Since 0.1.0 · Stable

Pi's own folder, usually `~/.pi/agent`. Pi keeps its sign-ins, models, settings, skills, and prompt templates there.

### `cwdOf`

```ts
cwdOf(conversationId: ConversationId): string;
```

Since 0.28.0 · Experimental

The conversation's current working folder, or its canonical workspace URI for a remote session. It reads the current agent state, so a module must not cache it across folder changes.

## Message providers

### `schedules`

```ts
readonly schedules: import("pi-pocket/api/messages").ScheduleActions;
```

Since 1.0.0 · Experimental

Register `tasks: host.schedules.recovery` in the extension that supplies your tool. In its `execute` pass the **actual** `api` and `context` from that invocation. `list(api, context)`, `add(api, { when, text, compactBefore? }, context)` and `cancel(api, id, context)` work in its conversation only. `relevant(input, context)` is for that extension's prompt sections. The host assigns the requester and replay key, checks the owner's limits and counts PiP's actions. A retry finds the original addition. Use one addition per call. A list contains display fields, not task IDs, credentials or private request keys.

```ts
import type { Host } from "pi-pocket";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { describeMoment } from "pi-pocket/api/when";

export const POCKET_API = 2;
export default (host: Host) =>
    defineExtension({
        name: "my-reminders",
        tasks: host.schedules.recovery,
        tools: [
            defineTool({
                name: "my_reminder",
                description: "Check again in an hour.",
                replay: "safe",
                parameters: obj({ text: str() }),
                async execute({ text }, api, context) {
                    const item = await host.schedules.add(api, { when: "in 1h", text }, context);
                    return {
                        output: [{ type: "text", text: describeMoment(item.next, item.zone) }],
                    };
                },
            }),
        ],
    });
```

`recovery` contains opaque declarations, not task implementations. Return them unchanged. You can combine declarations from different actions in one `tasks` array. The server binds each to its module source, file and extension name when it installs that version. Keep all three stable across updates. An independent provider gets its own task kinds. Turning a provider off suspends its work; installing a different provider does not take over those tasks. Re-enable the original to resume them. An edit or pause cannot transfer an old schedule to a different provider. People keep their existing cancel controls.

### `watches`

```ts
readonly watches: import("pi-pocket/api/messages").WatchActions;
```

Since 1.0.0 · Experimental

`tasks: host.watches.recovery` registers PR and repository watch recovery. In a tool use `get(api, context)`, `start(api, { pr?, once? }, context)` or `stop(api, context)`. A subagent acts in its parent session. The host enforces GitHub access and session rights. Starting a watch from Pi cannot authorize an untrusted repository or turn on public webhooks. `pi-pocket/api/messages` supplies `endedText`, `WATCH_VIA`, `MAX_SENT` and the public view types. Treat PR titles, notes and other external words as data: use `quoted` from `pi-pocket/api/fence`.

### `pip`

```ts
readonly pip: import("pi-pocket/api/messages").PipActions;
```

Since 1.0.0 · Experimental

Use `export const pip = true` to make a module available to the private assistant, and `tasks: host.pip.recovery` on its extension for the call-scoped actions. This is not an access grant. Only a live call in the owner's active PiP can act for the owner. Other sessions cannot use these actions. The host checks visibility, recent reads, model choices, action budgets and requester access. Tools can inspect and deny waiting approvals, never grant them.

Use `sessions`, `read` and `status` to build your own views; `start`, `send`, `follow`, `stop` and `archive` act on the selected session. A delivery's `follow()` follows that message only, during the same call. `schedules`, `schedule`, `cancelSchedule`, `watchPr`, `prWatch`, `addRepoWatch`, `repoWatches` and `removeRepoWatch` keep the same human-only permissions and restrictions on external sources. `ownerName(input)` is for prompt sections. `summarize` is the fenced `beforeCompact` hook for PiP. The exact parameters and results are in `pi-pocket/api/messages`.

## Skills

### `skillPaths`

```ts
skillPaths(): string[];
```

Since 0.1.0 · Stable

The extra skill folders that Pi's settings give.

### `skills`

```ts
skills(cwd: string): Skill[];
```

Since 0.12.0 · Stable

Pi's skills for a session that works in the folder `cwd`. The list has the skills from all the places where Pi looks.

### `projectPrompt`

```ts
projectPrompt(
    conversationId: ConversationId,
    cwd: string,
    signal: AbortSignal | undefined,
): Promise<{
    files: { path: string; content: string }[] | { error: string };
    skills: Skill[] | { error: string };
}>;
```

Since 1.0.0 · Experimental

The project's `AGENTS.md` files and Pi's skills for a session that works in `cwd`, as Pi's own prompt has them. A project that the owner does not trust gives none of its own. A folder that does not answer holds this call, not the server, and the session says so. A part that fails is its error.

### `trustRevision`

```ts
trustRevision(): Promise<number>;
```

Since 1.0.0 · Experimental

A number that changes when someone answers "trust this project?", also in Pi's own CLI: what `projectPrompt` gave before is then out of date. Rejects while Pi's folder does not answer.

## Models

### `resolveModel`

```ts
resolveModel(spec: string): ModelRef;
```

Since 0.1.0 · Stable

Finds a model from `provider/modelId`, or from a model id alone. The model must be signed in, and its sign-in must work. When there is no such model, it throws an error. The error names no other models: the choice of model is the person's.

### `modelInfo`

```ts
modelInfo(spec: string): {
    model: ModelRef;
    name: string;
    thinkingLevels: ModelThinkingLevel[];
    contextWindow?: number;
    cost?: { input: number; output: number };
} | undefined;
```

Since 0.16.0 · Stable

Local metadata for one exact `provider/modelId`, including a known model without configured auth. Since 0.20.0 it can also give `contextWindow` (tokens) and `cost` (dollars per million input and output tokens); `cost` is left out when the catalog has no price (an unknown or free model), and `contextWindow` can be 0 when unknown, so check for both. A bare id or unknown pair returns `undefined`. It does not contact a provider, report sign-in details, or list models. Use it to describe the source model or a model already chosen by the owner. It does not authorize its use; starts still check the current model policy and availability.

### `subagentModels`

```ts
subagentModels(): readonly string[];
```

Since 0.13.1 · Stable

The models that the owner lets subagents use, as `provider/modelId`. While the list is empty (the default), a subagent runs on the model of its own session. Once it has models, subagents and linked sessions run only on those: the model of the session when it is listed and none is named; when it is not listed, the caller must name a listed model. The owner sets it in Menu → Providers → Subagent models.

### `modelProblem`

```ts
modelProblem(ref: ModelRef, fresh?: boolean): Promise<string | undefined>;
```

Since 0.13.1 · Stable

Why Pi cannot use a model now, in words that Pi can tell a person. For example, Pi Pocket does not know the model, its provider is not signed in, or its sign-in expired. It is `undefined` when Pi can use the model. With `fresh: true`, it asks the provider about the sign-in again first.

### `classifierModel`

```ts
classifierModel(): string | undefined;
```

Since 0.31.0 · Experimental

The classifier model the owner chose in Menu → Providers, as `provider/modelId`, or `undefined` when none is chosen. Pi Pocket names no classifier model on its own: a module that has no model of its own, and finds none here, does nothing.

### `classify`

```ts
classify(request: ClassifyRequest): Promise<Record<string, ClassifierAnswer>>;
```

Since 0.31.0 · Experimental

One classifier-model call: typed questions about JSON state, answered by the model that `request.model` names, or by the owner's chosen classifier (`classifierModel`) when it names none. Classifier models are a class of their own (TypeSafe's Jev, Cloudflare's Clef, OpenAI's GPT-6 Luna): they do not chat, and they answer a choice, a score, or yes/no. The call runs through Pi's model runtime and uses the owner's stored provider sign-ins and keys, exactly as a session's own model calls do. It never wakes a session. What you put in `state` and `images` goes to that provider: say so in your module's settings, so the owner knows what leaves the machine.

- `model` is `provider/modelId` of a classifier model; the id may hold more slashes. A bare id works when it names one classifier only. A chat model is refused with an error. Leave it out to use the owner's choice. Find the ids with Pi's model listing, such as `models.getAvailableOfType("classifier")` in a codemode script.
- `state` is what the model judges. `questions` maps ids to questions, in pi-ai's `ClassifierQuestion` shapes: `{ type: "choice", instructions, criteria: { label: meaning } }`, `{ type: "score", instructions, criteria: [lowest, …, highest] }`, or `{ type: "bool", instructions, criteria: { true: meaning, false: meaning } }`. At least one question.
- It resolves to the answers by question id, in pi-ai's `ClassifierAnswer` shapes: `{ type: "choice", choice, probabilities, confidence }`, `{ type: "score", score, confidence }`, or `{ type: "bool", probability }`.
- It throws when no classifier model is named and the owner chose none ("No classifier model is chosen: pick one in Providers"), when no such classifier exists, when the spec names a chat model, when its provider has no stored sign-in or key, or when the call fails. Nothing is sent without the owner's stored key, and the owner can see the cost with the provider as any other model call.

A module that runs on a server older than 0.31.0 checks `typeof host.classify === "function"` first and works without it.

### `ClassifyRequest`

Since 0.31.0 · Experimental

- `model`: the classifier model, `provider/modelId`, as `classify` above takes it. Optional: left out, the owner's choice is used.
- `state`: what the model judges, one JSON object.
- `images`: images judged together with `state`. Only classifier models whose input accepts images answer them.
- `questions`: what it answers, by question id, with the shapes of pi-ai's `ClassifierQuestion`.

### `registerModelProvider`

```ts
registerModelProvider(provider: string, config: ProviderConfig): () => void;
```

Since 0.20.0 · Experimental

Registers a model provider with Pi's model runtime, as a Pi extension does. `config` is Pi's own `ProviderConfig`: the provider's name, base URL, API key, API, headers, and models or `refreshModels` function. When Pi refuses the config, the call throws and changes nothing. Open tabs get the provider's models once Pi refreshed it locally.

The return value removes the provider again. Give it to `web.onDispose`, or the provider stays after the module is edited or turned off:

```ts
web.onDispose(host.registerModelProvider("example", config));
```

The last registration of a name wins: Pi uses its config alone, not merged with the one before. Its removal puts back the registration before it, from another module or from an older version that is still in force. A removal of a registration that is not the last one changes nothing in Pi. So a version that a reload replaces can call its removal safely, and a new version that fails to load leaves the old version's provider in place.

A name can be a built-in provider's, or one in Pi's `models.json`. The registration then changes that provider until its removal, and the API key the owner stored for it still applies. With another `baseUrl`, the owner's stored key goes to that address. Say so when you ask the owner to turn the module on.

Two things to know about how Pi refreshes models.

First, registration refreshes models locally only. A provider whose catalog comes from `refreshModels` alone shows no models until a network refresh, as with the app's **Refresh models** action. To look right away, ship a fallback list: a small static `models` with the provider's most common models. The network pass replaces it.

Second, every refresh, even a local one, calls `refreshModels`. When `allowNetwork` is false, return the models you have: `stored?.models ?? []`, or another fallback list. Returning `[]` empties the provider in Pi until the next network pass, because an empty list still counts as the provider's answer.

### `registerNativeProvider`

```ts
registerNativeProvider(provider: Provider, options?: NativeProviderOptions): () => void;
```

Since 1.0.0 · Experimental

Registers a provider that answers model requests itself: pi-ai's `Provider`, as its `createProvider` makes one. Use it for models that another program on this computer runs. For an address with an API that Pi knows, use `registerModelProvider`.

Registrations of a name replace each other as those of `registerModelProvider` do. The return value removes this one, so give it to `web.onDispose`:

```ts
web.onDispose(host.registerNativeProvider(provider, { close: () => program.end() }));
```

- An answer on its way when the module is edited or turned off goes on to its end. `close("removed")` tells the provider that no more requests come.
- When the server stops, `close("stop")` comes after the work that goes on is stored.
- Core still decides which models people and Pi may use, their limits, and what they spent.

### `reportUsage`

```ts
reportUsage(provider: string, limits: readonly UsageLimit[]): void;
```

Since 1.0.0 · Experimental

Says what came with an answer about the limits of the account, for the owner's **Usage** panel. `provider` is the id of a provider that `registerNativeProvider` got with `usage`. For any other provider, or while `available()` gives `false`, nothing happens.

`limits` need not name each limit. One with a `model` that it leaves out stays until its `resetAt`. A server that did not restart since an update does not have this member, so call it as `host.reportUsage?.(…)`.

### `requestPlace`

```ts
requestPlace(sessionId: string): Promise<RequestPlace | undefined>;
```

Since 1.0.0 · Experimental

Where a request to a provider comes from. `sessionId` is the one in the options that the provider's stream gets. It is `undefined` for a request that is not from a run or a compaction, such as one for a title.

### `agentEnv`

```ts
agentEnv(env: Record<string, string | undefined>): Record<string, string | undefined>;
```

Since 1.0.0 · Experimental

An environment for a program that a module starts, made from `env`, most often `process.env`. It leaves out the variables that are there for Pi Pocket's own server alone, as the commands of agents have it. It is not a filter for secrets: a key that the owner set for the server stays in it.

### `installOnnxRuntime`

```ts
installOnnxRuntime(request: WebRequest, install: OnnxRuntimeInstall): Promise<string>;
```

Since 1.0.0 · Experimental

Installs the version of `onnxruntime-node` that Pi Pocket pins, for a module's local model, and resolves to its folder: `models/<name>/runtime` in the data folder. No install script runs, and a failed install leaves the runtime from before in place.

`request` is the request that the module's own route got, not a copy. The route must have `access: "owner"`, which is the default, and core checks the person again. Any other request is refused with a 403.

### `NativeProviderOptions`

```ts
interface NativeProviderOptions {
    readonly signIn?: OutsideSignIn;
    readonly usage?: ProviderUsage;
    close?(reason: "removed" | "stop"): void | Promise<void>;
}
```

Since 1.0.0 · Experimental

- `signIn`: for a provider whose sign-in is in another program on this computer. Pi Pocket then offers no sign-in of its own for it.
- `usage`: for a provider whose account has limits, such as a plan. The owner's **Usage** panel and the status line then show what is left.
- `close`: ends what the provider holds, such as its processes. After `stop`, it has 5 seconds.

### `ProviderUsage`

```ts
interface ProviderUsage {
    available(): boolean | undefined;
    ask(signal: AbortSignal): Promise<readonly UsageLimit[]>;
}
```

Since 1.0.0 · Experimental

What is left of the limits of a provider's account.

- `available`: whether the account has limits, as the provider last knew. Pi Pocket calls it often, so do not ask anything here. With `true`, the owner can refresh the numbers. With `false`, such as after a sign-out or for a key that is billed by use, Pi Pocket also drops the numbers it had. `undefined` means not known, and changes nothing.
- `ask`: gives all limits now, without a request to a model. Pi Pocket calls it when the owner opens **Usage** or refreshes it, at most once a minute, and stops after 10 seconds. An empty list means that the provider cannot say: the numbers from before stay.

For numbers that come with an answer, use [`reportUsage`](#reportusage).

### `UsageLimit`

```ts
interface UsageLimit {
    readonly minutes: number;
    readonly used: number;
    readonly resetAt?: number;
    readonly model?: string;
    readonly reached?: boolean;
}
```

Since 1.0.0 · Experimental

One limit of a provider's account. Pi Pocket reads the first 12, and leaves out one with a value that makes no sense.

- `minutes`: the window's length, a whole number. It also names the limit: 300 shows as "5-hour window".
- `used`: percent used, from 0 to 100.
- `resetAt`: when the window resets, in epoch milliseconds.
- `model`: for a limit of some models only, a word in the ids of those models, such as `opus`.
- `reached`: true when the provider refuses requests for this limit now, whatever `used` says.

### `OutsideSignIn`

```ts
interface OutsideSignIn {
    check(): Promise<boolean>;
    about?(): string | undefined;
    readonly help: string;
}
```

Since 1.0.0 · Experimental

- `check`: asks the other program again, as the Providers sheet opens. `true` when the sign-in changed: Pi Pocket then loads the provider's models again.
- `about`: the line of the provider's row in Providers, when the usual one would leave something out. Pi Pocket shows its first 300 characters.
- `help`: what to do instead, for a person who signs in here.

### `RequestPlace`

```ts
interface RequestPlace {
    readonly conversationId: ConversationId;
    readonly session: ConversationId;
    readonly folder?: string;
    running(): boolean;
}
```

Since 1.0.0 · Experimental

- `conversationId`: the conversation that sends the request, a session's or a subagent's.
- `session`: its session. For a subagent, the one that it works for.
- `folder`: the folder it works in, only when that is on this computer.
- `running`: whether a run of the conversation goes on now.

### `OnnxRuntimeInstall`

```ts
interface OnnxRuntimeInstall {
    readonly name: string;
    readonly feature: string;
    readonly signal: AbortSignal;
}
```

Since 1.0.0 · Experimental

- `name`: the model's folder in `models/`: 1 to 40 lowercase letters, digits, and `-`. Pi Pocket's own models (`pulse-nano`, `pulse-nano-runtime`, `lancet-guard`) are refused.
- `feature`: what people call the model, for the words of an error.
- `signal`: stops the install.

### `shapeModelRequests`

```ts
shapeModelRequests(
    shape: (payload: unknown, model: Model<Api>) => unknown | undefined,
): () => void;
```

Since 0.18.0 · Experimental

Shapes the request that every model call sends. `shape` gets the payload Pi built and the model, and returns a replacement payload (or a promise of one), or `undefined` to keep it. A shaper that throws is logged and skipped. It runs after Pi and the caller shaped the request, closest to the wire. The return value stops the shaping. Only the modules that the owner turned on shape requests.

A shaper can change what a provider bills or how it answers, and its effect lasts until it is removed. Say so when you ask the owner to turn the module on.

### `thinkingLevels`

```ts
readonly thinkingLevels: readonly ModelThinkingLevel[];
```

Since 0.14.0 · Stable

The thinking levels, lowest first. They have the names that models and sessions use.

## People and limits

### `registerWorkspaceProvider`

```ts
registerWorkspaceProvider(scheme: string, provider: WorkspaceProvider): () => void;
```

Since 0.28.0 · Experimental

Registers the execution environment for a URI scheme such as `ssh`. `resolveCwd` returns the canonical address. It must keep the same scheme. Pi Pocket stores that address and refuses to use the local machine when no provider is active. The returned disposer removes only its own registration. See [Execution environments for workspaces](../workspaces.md).

`WorkspaceProvider` has `env(cwd: string): ExecutionEnv` and `resolveCwd(cwd: string, signal?: AbortSignal): Promise<string>`. `env` returns promptly. It receives the canonical workspace address. `resolveCwd` can check and canonicalize the address. `signal` is optional: in 0.28, session creation and settings do not pass one yet.

Since 0.31.0 · Experimental: `WorkspaceProvider` also accepts `isolated?: boolean`, `disposeWorkspace?(cwd: string): Promise<void> | void`, and `unavailable?(cwd: string): string | undefined`. Setting `isolated: true` tells core to enforce sandbox boundaries on sessions using that scheme: host-reaching tools (host browser, MCP, host-only extension tools, project/global memory writes, and cross-boundary linked sessions) are blocked, host `commandEnv` variables are not injected, and sessions cannot be moved across the isolation boundary. An unregistered URI scheme fails closed as isolated. `disposeWorkspace` is called when no active session remains on `cwd` (after archive or removal). `unavailable` returns a human-readable reason when a workspace is gone (for example, a deleted sandbox) so Pi Pocket locks the session read-only and refuses new messages.

### `requesterOf`

```ts
requesterOf(conversationId: ConversationId): string | undefined;
```

Since 0.3.0 · Stable

The id of the person that Pi works for in a session now. This is the person whose message started Pi's current work.

### `roleOf`

```ts
roleOf(personId: string): Role | undefined;
```

Since 0.27.0 · Experimental

The role of a person by id: `"owner"`, `"guest"`, or `"viewer"`. It is `undefined` for an id that is not a person here. It reads the role that core uses, so a module does not keep its own copy. Use it with `requesterOf` to know if Pi works for the owner. It can change in a minor release. Check that it is there first: `host.roleOf?.(id)`.

### `ownerOnlySession`

```ts
ownerOnlySession(conversationId: ConversationId): boolean;
```

Since 1.0.0 · Experimental

True only when the owner can see this conversation and no guest or viewer can. A subagent has its parent session's audience. Unknown and removed sessions return false. This grants no access: check the requester separately and check again after a wait. Use `host.ownerOnlySession?.(id) === true` to refuse on older hosts. If someone shares the session later, earlier tool results stay in its history.

### `canSteer`

```ts
canSteer(conversationId: ConversationId, personId: string | undefined): boolean;
```

Since 1.0.0 · Experimental

Whether a person may steer Pi in a session now: the owner or a guest, in a session that the person can see. It is `false` for a viewer, and for an id that is not a person here. It only reads, and gives no access. Check it again before work that waited, because access can end. Check that it is there first: `host.canSteer?.(id, personId)`.

### `canDrive`

```ts
canDrive(
    tx: Tx,
    conversationId: ConversationId,
    personId: string | undefined,
): Promise<boolean>;
```

Since 1.0.0 · Experimental

In a commit: whether a person may drive a session now. They may steer it, and while Take turns is on they have the wheel. Read only: it gives no access. A commit that waits for others gets the answer of its own time.

### `canDraftPlan`

```ts
canDraftPlan(conversationId: ConversationId): boolean;
```

Since 1.0.0 · Experimental

Whether a session can keep a draft of a plan: a main session, never a worker, a subagent, PiP, or a session in Freehand.

### `isBuiltInTool`

```ts
isBuiltInTool(name: string): boolean;
```

Since 1.0.0 · Experimental

Whether a tool's name is one that Pi Pocket keeps for itself, with its module on or off. Another module can wrap such a tool, so do not trust what its annotations say.

### `heldBack`

```ts
heldBack(conversationId: ConversationId): string | undefined;
```

Since 0.12.0 · Stable

Why Pi cannot start work in a session now when nobody asked for it, for example to read a subagent's report. The reason is a spend limit: the session's limit, or the limit of the person who pays there. It is `undefined` when Pi can start.

### `onLimitsChanged`

```ts
onLimitsChanged(listener: () => void): () => void;
```

Since 0.12.0 · Stable

Calls `listener` each time the owner changes a spend limit. It returns a function: call it to stop.

## Events

### `on`

```ts
on<E extends AppEventName>(event: E, listener: (data: AppEvents[E]) => unknown): () => void;
```

Since 0.22.0 · Experimental

Calls `listener` each time something happens in the app: a session is made, renamed, or archived, a person sends Pi a message, or Pi starts or stops working. Each event comes after the change is stored. A listener runs after the work that caused it, never in its way: one that throws or rejects is logged, and the other listeners still run. Each one gets its own frozen copy of the data. It returns how to stop: pass that to `web.onDispose`. PiP's conversation is its person's alone, and sends no events. An unknown event name throws. See [`AppEvents`](#appevents).

```typescript
web.onDispose(
    host.on("run.ended", ({ conversationId, session, outcome, failure }) => {
        if (conversationId === session && outcome === "failed") {
            log.push({ session, failure });
        }
    }),
);
```

## Tool reviews

### `approvals`

```ts
readonly approvals: import("pi-pocket/api/approvals").ToolApprovals;
```

Since 1.0.0 · Experimental

For a running tool, not for observing or answering someone else's card. The types are in `pi-pocket/api/approvals`.

- `request(request, context)` asks the person for a decision. Supply the current tool's `conversationId`, `taskId`, `callId`, `id` (the task id, a colon and the call id), `tool`, `subject`, `reason`, and `createdAt` in milliseconds. Optional: `score`, `ownerOnly`. It returns `{ allow, by }`. Core checks the running task and the current requester. There are no form fields, activation requests, or decisions here. Use `host.ask` for a question.
- `limit(api, max, reason)` caps the requests of nested calls in one tool task. Call the returned function in a `finally` block to end that limit.
- `waits(parent, child)` gives a direct subagent's waits only: task and call ids, tool and owner-only flag. An owner-only wait hides the tool name. No subject, answers, form fields or reasons.

### `redactHidden`

```ts
redactHidden(text: string, conversationId: ConversationId): string;
```

Since 1.0.0 · Experimental

Replaces the values hidden in this conversation with their placeholders before text leaves the session. It does not detect other secrets or authorize sharing.

## Commands, the guard, and the tools

A module that does something for a tool call passes the call: the `api` that the tool's `execute` got (`ToolCallRef`: `conversationId`, `taskId`, and `callId`). Core checks that this call runs now in that session, and refuses all others with a 403. A durable task of a module passes its own `conversationId` and `taskId`, and a name for its step as `callId`.

### `guard`

```ts
readonly guard: Guard;
```

Since 1.0.0 · Experimental

`guard.judge({ name, arguments }, { conversationId })` gives Lancet Guard's verdict on a call before it runs: `{ action, subject, reason, score? }`, with `action` `"allow"`, `"block"`, or `"ask"`. It is `undefined` when the guard does not apply. Core finds the session's folder. The verdict does nothing by itself: a module that gets `"block"` must not make the call, and one that gets `"ask"` asks with [`approvals`](#approvals). A module cannot change the guard, or answer for a person.

A module that takes the place of the built-in guard module calls `web.provide(service, { capability: "guard" })`. Then core also judges the commands that people and goals run. That can only add checks.

In PiP and Freehand, core keeps the Lancet check when a replacement is on and the shipped hook is absent. The capability does not select the replacement's tools or hooks in those sessions. If the shipped hook is already selected, it alone makes this check. A guard module can use `guardTool(host)` from `pi-pocket/api/approvals` as its `beforeTool` handler.

### `background`

```ts
readonly background: Background;
```

Since 1.0.0 · Experimental

Commands that run in the background of a session, also while the server restarts. What it returns is a frozen copy (`BackgroundJob`), with the owner's hidden values hidden in `command`.

- `start(call, request, context)` starts a bash command in the session's folder, for the person Pi works for. That person must be able to steer there. While the guard is on, core judges the command, whatever the name of the tool: a block throws. When the guard asks, a card asks a person. It does not ask again when a person allowed this same call on a card that showed the command or the guard's reason. One call starts one command for each `source`: the same call again returns the same job. `request.requester` refuses the start when the command is not for that person. `request.resume` continues a job that ended.
- `stop(call, id, context)` stops a command as Pi. With `{ jobId, expectedAttempt }` in place of `id`, it stops only the newest attempt of a job. `stopFor(request, conversationId, id)` stops one as the person of a route's request, who must see the session and be able to steer. Pi gets a message then.
- `list`, `head`, `lines`, and `output` read. They move nothing, and they do not check who asks: a route checks `sessions()` before it reads. `read(call, id, pin)` gives what is new since Pi last read, and moves that place.
- `jobs(conversationId, after)` gives the state of the jobs here and in the workers that the session leads, without commands or output.
- `summarizeEnd(source, summarize)` writes the message to Pi about how the module's own commands ended. Pass the returned function to `web.onDispose`.
- `limits`, `setLimits`, `takesTurns()`, and `heavyTurns(conversationId)` are about the owner's limits and the turns of heavy commands.
- `task` is the durable task that watches the commands. The module that gives Pi background commands puts it in the `tasks` of its extension, and calls `web.provide(service, { capability: "background" })`, which shows Background in the app. Only one module can install it. While none does, `running` is `false` and no command starts.

`pi-pocket/api/background` has the words for a job: `outcome(job)`, `duration(ms)`, `BACKGROUND_PREFIX`, and the default limits.

### `runtimeFacts`

```ts
runtimeFacts(): string;
```

Since 1.0.0 · Experimental

One line about the running server for Pi: when it started, whether it needs a restart, and how loaded the machine is.

### `toolNames`

```ts
toolNames(): string[];
```

Since 1.0.0 · Experimental

The names of the tools that the modules that are on install now, built-in and drop-in.

### `folderPlaces`

```ts
readonly folderPlaces: FolderPlaces;
```

Since 1.0.0 · Experimental

Places inside a session's folder, for a module that works there. Core looks in another process, so a folder that does not answer (a network disk) fails in time and never holds the server. `folder(root, folder)` gives a real folder, and throws when it is outside `root`, also through a link. `file(root, path)` gives `{ shown, file, parent?, exists }` for a file that can be missing. Its error has a `status` for a route: 400, 403, or 404. It checks a place, not a person: a route checks `sessions()` before it reads.

## Approval observations

### `pendingApprovals`

```ts
readonly pendingApprovals: PendingApprovals;
```

Since 0.30.0 · Experimental

Read-only snapshots and events for tool approvals and questions that wait for a person. This is the public observation API; the mutable approval service remains internal. It never approves, denies, or answers a question. Check that this member exists on older servers.

Each call names a top-level `source` session. It acts for the person Pi works for there, as `linkedSessions` does. An unknown session, a PiP, a source with no known requester, or a requester who no longer sees the source is refused. The snapshot includes only waits that the requester **and everyone who can see the source** can see. This prevents a tool from copying a private session's status into a shared transcript. Subagents use their parent session's audience. PiP waits are never exposed.

Snapshots and events are frozen copies. Arguments, commands, paths, free-text reasons, question titles and fields, answer values, and the answering person's name are withheld. `tool` and `summary` describe only the kind of action; an unknown tool name becomes `tool`. This deliberately withholds all argument text, not just text that looks like a secret.

#### `pendingApprovals.list`

```ts
list(source: ConversationId): readonly PendingApproval[];
```

Since 0.30.0 · Experimental

The currently pending, visible waits, including waits in other visible sessions. Resolved waits are not kept as history. Subscribe first, then list, and reconcile by `id`. Re-list after a reload, reconnect, audience change, or restart. On a restart the durable guard hook reconstructs pending waits as runs resume; the snapshot can be empty until that happens. The same guard wait keeps its `id` and original `createdAt`. An old wait made before this API gets a time on its first replay with this version. Questions from `host.ask` keep their existing interrupted-call behavior: a retried question can have a new id.

#### `pendingApprovals.on`

```ts
on<E extends keyof ApprovalEvents>(
    source: ConversationId,
    event: E,
    listener: (approval: ApprovalEvents[E]) => unknown,
): () => void;
```

Since 0.30.0 · Experimental

Listen to `created` or `resolved`, and pass the returned disposer to `web.onDispose`. The subscription binds to the source's current requester. Core checks that person's current access and the source's whole current audience again before each delivery. Removing access stops delivery; it does not synthesize a resolved event. Reconcile a snapshot when access changes.

Listeners run after the change and do not block an approval. A throwing or rejecting listener is logged without its error text; other listeners still run. Events are live notifications, not a durable queue. A restarted server can emit `created` again for the same pending id; subscribers must handle duplicates. A stop or server shutdown cancels an in-memory wait, but a restart can reconstruct that same guard wait. Use `resolved` with `cancelled` as the end of this wait, not as a denial.

### `PendingApproval`

```ts
interface PendingApproval {
    readonly id: string;
    readonly conversationId: ConversationId;
    readonly session: ConversationId;
    readonly createdAt: number;
    readonly tool: "bash" | "write" | "edit" | "ask" | "tool";
    readonly summary: string;
    readonly state: "pending";
}
```

Since 0.30.0 · Experimental

- `id`: the approval's stable id, also used by its card in the app. It grants no permission to answer it.
- `conversationId`: the conversation that waits, which can belong to a subagent.
- `session`: the top-level session that contains it. A browser module can use `pocket.openConversation(Number(approval.session))` to open the session for a person.
- `createdAt`: Unix time in milliseconds.
- `tool`, `summary`: the kind of action, with all arguments redacted.
- `state`: always `pending` in a snapshot or `created` event.

### `ResolvedApproval`

```ts
interface ResolvedApproval extends Omit<PendingApproval, "state"> {
    readonly state: "resolved";
    readonly outcome: "allowed" | "denied" | "cancelled" | "superseded";
}
```

Since 0.30.0 · Experimental

The same metadata, with `state: "resolved"` and an `outcome`. `allowed` and `denied` record the person's decision (submitted and declined for a question). `cancelled` means the waiting context ended without a decision; `superseded` means another request replaced this id. No answer values or person's name are included.

### `ApprovalEvents`

```ts
interface ApprovalEvents {
    readonly created: PendingApproval;
    readonly resolved: ResolvedApproval;
}
```

Since 0.30.0 · Experimental

What each `pendingApprovals.on` listener receives. These events are source-scoped, not global `host.on` events.

## Asking people, hiding values, and the browser

These came in 0.22.0, and are experimental. [People's values and the browser](../people-values.md) tells how to use them together.

### `ask`

```ts
ask(request: AskRequest, context: Context): Promise<AskAnswer>;
```

Since 0.22.0 · Experimental

Asks the person Pi works for, on a card in the session, as an approval asks. The card shows the request's `title`, its `text`, a field for each of its `fields` (a hidden one for a `secret`), and a button. Only the original requester can send it, while they can still steer. Anyone who can steer can decline it. A replay without its original requester is declined instead of asking someone else. It notifies that person, as an approval does.

What they type comes back in the answer's `values`, and nowhere else: not to Pi, into the transcript, or to the other people in the session. A plain Allow, such as from a notification, is refused: each field must be filled in. Do not keep the values in a memo or a document, where a restart would find them. Without a memo, a call that a restart cut off comes back as interrupted, and asks again when Pi tries again. See [`AskRequest`](#askrequest) and [`AskAnswer`](#askanswer).

### `cards`

```ts
readonly cards: CardsApi;
```

Since 1.0.0 · Experimental

Import `CardsApi` and `CardInput` from `pi-pocket/api/cards`. In a tool, pass the current invocation's `api` and `context` to `host.cards.forTool(api, context)`. The result can `show`, `patch`, `wait` for or `close` a card. `source(name)` returns a copy for an A2UI update. Core checks the session, the requester, who may act, and the complete card on each write. An update does not transfer ownership.

If `show`, `wait` or `resume` returns a sleep, return it unchanged to Durable. On wake, use `resume()` for this call's wait. In the tool's cancellation handler, use `cancel()` to release it. `host.cards.types` and `host.cards.functions` list supported names, not additional permissions.

### `hide`

```ts
hide(value: HiddenValue): () => void;
```

Since 0.22.0 · Experimental

Hides a value from what Pi and people read, until the returned function is called. Each one becomes `[label]`:

- in the output of commands as it streams: bash's live output and its result, a `!` command's card, and a check's output. A value split across two chunks is held back until it can be told apart, so up to its length less one character comes later than the rest;
- in every tool's result (what the model reads, what programs read, and its details, keys too), before it is stored;
- in people's messages to Pi, the files a message brings along, and an edit sent again: a value pasted there is replaced before the message is stored, sent to the model, or made the session's title. A `!` command that holds one is refused, since it runs as stored.

With `conversationId`, it is hidden in that session and its subagents. A guess that matches shows as `[label]`, so hide only a value that cannot be guessed, never a short code.

It does not reach a file that a command writes (such as bash's spill file for long output), entries from before the value was hidden, or a value that a command changed (encoded, reversed). Hide each form that you expect, such as its base64, as a value of its own. It keeps values out of transcripts by accident: it is not a boundary against a command that leaks a value on purpose. Pass the returned function to `web.onDispose`. See [`HiddenValue`](#hiddenvalue).

### `commandEnv`

```ts
commandEnv(provider: CommandEnvProvider): () => void;
```

Since 0.22.0 · Experimental

Adds environment variables to the commands that run in sessions: Pi's bash, people's `!` commands, and Done when's checks. Before each command, each provider gets the command, its folder, and its session, and gives variables to add, or nothing. A later provider's variable wins over an earlier one's. A provider that throws, or takes more than 5 seconds, adds nothing, and the server's log says why; the command still runs. Use it to put a value into `$NAME` for the commands that name it, so the value does not go through Pi. Hide the value with `hide` too. Pass the returned function to `web.onDispose`. See [`CommandEnvProvider`](#commandenvprovider).

### `browser`

```ts
browser(
    conversationId: ConversationId,
    options?: { open?: boolean },
): Promise<BrowserPageHandle | undefined>;
```

Since 0.22.0 · Experimental

A session's browser page: the one that Pi's `browser` tool and the people in the session use. With `open: true`, it opens the page when it is not open. It is `undefined` while no module offers the Browser, and without `open`, when no page is open. See [`BrowserPageHandle`](#browserpagehandle).

### `browserForCall`

```ts
browserForCall(
    call: ToolCallRef,
    options: { restore?: boolean },
    context: Context,
): Promise<BrowserCallPage>;
```

Since 1.0.0 · Experimental

The same page for a tool call that runs now, with all that Pi's own `browser` tool does: also screenshots, the page's size, its console, and `evaluate`, which runs a script in the page. It opens the page, at its last address unless `restore` is `false`. Each action checks that the call still runs. It throws while no module offers the Browser, and in an isolated workspace. The browser's own connection is not in reach.

A module that takes the place of the built-in Browser calls `web.provide(service, { capability: "browser" })`: the panel and `host.browser` work while a module offers it. `pi-pocket/api/browser` has the sizes (`VIEWPORTS`, `viewportFrom`, `presetOf`) and `displayUrl`.

## Saved creations

### `artifacts`

```ts
readonly artifacts: import("pi-pocket/api/artifacts").Artifacts;
```

Since 1.0.0 · Experimental

Use `host.artifacts.tool(api, context)` inside a tool, or `host.artifacts.route(request)` inside a conversation route. Neither accepts a person, a document name or a session ID. Keep the object only for that call or request. Read the types in `pi-pocket/api/artifacts`.

```ts
const store = host.artifacts.tool(api, context);
const version = await store.publish({
    id: "forecast",
    title: "Forecast",
    type: "html",
    content: page,
    assets: [{ name: "chart.js", content: script }],
});
```

`publish` adds one version per artifact and tool call. Supply `content` or a local agent `path` (not for an inline card). A path cannot change a type. An inline version keeps the artifact HTML. Other assets stay until removed by `removeAssets`. Use `status` and `body` for edits and pass the edited version as `base`. `bundle(id, version?)` returns an HTML version, its summary and its asset bytes. No content hashes, receipts or task IDs leave storage.

Routes can `list` versions, read a `bundle`, read shared `notes` with only the caller's tweaks, or read the caller's `state`. A steering write route can `add`, `edit`, `remove` and `resolve` comments, `accept` findings, `tweak` its own settings and `save` personal state. Core checks authorship, the driver and the state limits. `restore`, `revise` and `page` add versions; pass the same 8–64 letter, digit, `_` or `-` key when retrying one operation. Do not retain the request in a renderer.

The Artifacts plugin provides `ArtifactsService` from `pi-pocket/api/artifacts` under `cap:artifacts`. Resolve it with `web.use("cap:artifacts")` when adapting a tool. `withoutInline(tool)` removes `inline` from the schema and from execution. Check for an absent provider after the owner turns it off. No module filename is required.

### `design`

```ts
readonly design: import("pi-pocket/api/design").Design;
```

Since 1.0.0 · Experimental

`host.design.tool(api, context)` reads, scans and changes the current local project's design system. `host.design.route(request)` reads the current project's system and lets a steering write route edit tokens, modes and guidelines, or save a file in `exports/`. Call `read()` for the system or `undefined`. `export(path, bytes)` checks the path and writes inside that project. Remote workspaces do not name local folders. `host.design.guide(conversationId, signal?)` reads the bounded summary or legacy text for a prompt. Treat all project text as untrusted. The Design plugin provides `guide(model, cwd?, conversationId?)` under `cap:design`.

Both objects have `render(bundle, signal, async page => …)`. The callback gets an isolated page, never the shared browser or an unrestricted transport. For example, call `await page.load(viewport)` then `await page.screenshot(viewport)`. A steering route can `open(bundle, signal, { onClose })` for interactive use. Check `canDrive()` before delivering a frame or event. Call the handle's `close()` on stop and from `web.onDispose`; a live page can outlast its opening request. See `pi-pocket/api/design-render` for viewports, input, isolated evaluation and the page interface. `pi-pocket/api/design` defines the project and token types. The pure helpers in `pi-pocket/api/design-notes`, `design-tokens`, `design-summary`, `design-tailwind` and `zip` share the same package prefix.

### `widgets`

```ts
readonly widgets: import("pi-pocket/api/widgets").Widgets;
```

Since 1.0.0 · Experimental

Inside a tool, `const store = await host.widgets(api, context)` acts as the person who asked. Keep it only for that call. `store.list(query?)` returns up to 100 accessible summaries. `describe(id)` gives the name, latest version and current error reports; `read(id, version?)` gives that version's HTML. `state(id)` gives shared JSON and revision. All of these are untrusted data, not instructions.

Use **one mutation per call**. `create({ name, html, description?, scope?, conversationId? })` makes a widget (private unless `shared` or `session`; a session defaults to the current one). `publish(id, { html })` or `publish(id, { edits })` adds a version. `changeState(id, ops, expectedRevision?)` applies Chord Delta operations. A replay returns the first result. Core rechecks steering and each widget's access. No method changes grants or makes a public link. The full types are in `pi-pocket/api/widgets`; `pi-pocket/api/creation-guides` gives the paths `WIDGET_GUIDE`, `BRIDGE_GUIDE` and `DESIGN_GUIDE` for prompt sections.

## Turn notes

### `annotateTurns`

```ts
annotateTurns(name: string, annotate: TurnAnnotator): () => void;
```

Since 0.30.0 · Experimental

Adds a note for the model right after a person's message, as a separate entry of the transcript. `annotate` gets the [`Turn`](#turn) and returns the note's text, or `undefined` for none. Pi Pocket stores the note in the same commit as the message, and never computes it again. The model reads `Note from extension <name>:` and a line break before the text. Only a message placed at once gets notes: Pi does not work in the session, and nothing is queued. A queued message, an Interrupt, a scheduled message, and PiP's own conversation get none. The annotators of all modules have 2 seconds together; one that is late, throws, or returns more than 4,000 characters adds nothing, and the session shows a warning. `name` is 1 to 60 letters, digits, `.`, `_`, `:`, or `-`, and the transcript shows it with each note. Pass the returned function to `web.onDispose`. See [Turn notes](../turn-notes.md).

## Notices and text

### `notice`

```ts
notice(level: NoticeLevel, message: string, conversationId?: ConversationId): void;
```

Since 0.1.0 · Stable

Reports something to the server's log and to the app. `level` is `"info"`, `"warning"`, or `"error"`. With `conversationId`, only the tabs of that session show the notice. Pi Pocket 0.13.1 added `conversationId`.

### `text`

```ts
readonly text: SafeText;
```

Since 0.14.0 · Stable

Makes text from other places safe for Pi to read: from a web page, an issue, or a file that a person did not write. In the same place, tell Pi that the text is data.

#### `text.quoted`

```ts
quoted(text: string, max?: number): string;
```

Since 0.14.0 · Stable

Gives the text as one line in quotes that the text cannot close. It removes invisible characters and tags, and it cuts the line to `max` characters. [Limits](limits.md#host) gives the default `max`.

#### `text.defang`

```ts
defang(text: string): string;
```

Since 0.14.0 · Stable

Keeps the lines of the text, but leaves no closing tag in it. Use it for text that you put between tags of your own.

## Public web pages

### `fetchPublic`

```ts
fetchPublic(url: string | URL, init?: PublicFetchInit): Promise<Response>;
```

Since 0.20.0 · Experimental

Fetches an address that came from outside (from Pi, a page, or a person) as `fetch` does, but filters non-public ranges and this machine's interface addresses. Use it for each address that the module did not write itself: a tool that reads a page that Pi names, a crawl, or a link from a search result.

- It takes only `http` and `https` addresses, with no user or password in them.
- It refuses an IP address that is not public: loopback, private, link-local, shared (`100.64.0.0/10`), multicast, and the ranges set apart for documentation and later use. In IPv6, only global unicast addresses (`2000::/3`) are public, less the ranges set apart in it. An IPv4-mapped IPv6 address is checked as its IPv4 address.
- It also refuses every IPv4 and IPv6 address on this machine's network interfaces, including public ones. It reads the interface list fresh for each address check. Equivalent IPv6 spellings and IPv4-mapped addresses receive the same check.
- It resolves a name when it connects, and refuses the name when any of its addresses is in a non-public range or on a local interface. The connection goes only to an address that it checked. So a name that resolves to a public address first and to a private one later (DNS rebinding) cannot reach the private one.
- It checks each redirect the same way. A 303, and a `POST` that a 301 or 302 sends on, become a `GET`. A redirect to another origin drops the `Authorization`, `Cookie`, and `Proxy-Authorization` headers.
- It stops at a size, a time, and a number of redirects ([limits](limits.md#host)). Give `init` other values.
- It uses its own connections, not the HTTP proxy in Pi's settings: a proxy resolves names itself, out of the check's reach. Behind a proxy that is the only way out, it cannot connect.

The filter does not inspect routes. It cannot detect a public address that routes back into the network through NAT reflection or internally routed public ranges. Network controls must restrict those paths when needed.

A refusal throws an `Error` with a `code`:

- `"POCKET_NOT_PUBLIC"`: the URL is not allowed, or a literal, DNS answer, or redirect address is in a non-public range or on a local interface.
- `"POCKET_TOO_LARGE"`: the body is larger than `maxBytes`. An uncompressed response whose `Content-Length` is larger is refused at once. Otherwise the error comes when you read the body, as it is decoded.
- `"POCKET_REDIRECTS"`: more redirects than `maxRedirects`, or a redirect with `redirect: "error"`.

Other failures, such as a name that does not resolve, reject as `fetch` does. The response's `url` is the address of the last redirect, and `redirected` says whether it followed one.

The text of a page is text from outside: give it to Pi through [`text`](#text) ([Text from other places](../host.md#text-from-other-places)). [examples/read-page.ts](../../examples/read-page.ts) is a tool that uses both.

#### `PublicFetchInit`

```ts
interface PublicFetchInit {
    method?: string;
    headers?: Record<string, string> | [string, string][] | Headers;
    body?: string | Uint8Array;
    signal?: AbortSignal;
    redirect?: "follow" | "manual" | "error";
    maxRedirects?: number;
    maxBytes?: number;
    timeoutMs?: number;
}
```

Since 0.20.0 · Experimental

What `fetchPublic` takes besides the address.

- `method`, `headers`, and `signal`: as for `fetch`. `method` is `GET` by default.
- `body`: a string or bytes, which a 307 or 308 redirect sends again.
- `redirect`: `"follow"` (the default) follows redirects and checks each address. `"manual"` gives the redirect response. `"error"` throws on a redirect.
- `maxRedirects`: the redirects to follow at most.
- `maxBytes`: the size of the body at most, after it is decoded.
- `timeoutMs`: the time for the whole request at most, the body included.

## Ordinary sessions

### `sessions`

```ts
readonly sessions: Sessions;
```

Since 0.28.0 · Experimental

Lets an extension start an ordinary session, the same kind a person gets from New session. [Starting an ordinary session](../sessions.md) tells you who it acts for, what it checks, and what the new session is.

The call acts as the person that Pi works for in `source`, and that person's checks apply. Give it a `key` that stays the same when the call runs again. A second call with the same `key` returns the session the first call made, and sends its message once. It acts for the person of the first call, and it does not check the model, the folder, or the spend limit again. A `key` of `linkedSessions.start` never finds a session of this API.

#### `sessions.start`

```ts
start(
    source: ConversationId,
    request: { title?: string; cwd?: string; model?: string; thinking?: string; message?: string },
    key: string,
): Promise<{ session: ConversationId }>;
```

Since 0.28.0 · Experimental

Makes a top-level session and, when `message` is given, sends that text as its first message. It returns the new session's id.

- The new session works in `cwd` when supplied, otherwise the server's default folder. `cwd` must name an existing folder and uses the normal folder-picker path rules. A missing folder is refused before a session is made.
- `model` is `provider/modelId`. It must be a model known here whose provider can be used now. Without it, the session starts on the model a new session would get. The owner's list of models for subagents does not apply.
- `thinking` is any level. Pi Pocket lowers it to the highest level the model has, or uses the model's lowest when it has none that low. Without it, the session keeps the thinking level it started with.
- The new session has no `linkedFrom`. It is its own row in the session list, and it can start linked sessions of its own.
- A source past its spend limit, a person invited to one session, and a PiP source are refused, and nothing is made.
- A blank `message` is refused, and nothing is made. A `message` is also refused when the session gets no model: no `model` and no default model.

## Compaction

### `compaction`

```ts
readonly compaction: Compaction;
```

Since 0.33.0 · Experimental

Lets an extension compact a session's context, as a person does with Compact. [Compacting a session's context](../compaction.md) tells you who it acts for, what it checks, and how to know the result.

The call acts as the person that Pi works for in `source`, and the checks of that person's own compaction apply. Give it a `key` that stays the same when the call runs again. A second call with the same `key` returns what the first call returned, and starts nothing. Check that `host.compaction` is there on an older server.

#### `compaction.start`

```ts
start(
    source: ConversationId,
    request: { instructions?: string; reason?: "manual" | "threshold" },
    key: string,
): Promise<{ status: "started" | "running"; taskId: TaskId<CompactionResult> }>;
```

Since 0.33.0 · Experimental

Starts a compaction of the context of `source`, and returns its task. `instructions` tell the summary what to keep. `reason` is what the compaction's entry and status record: `"manual"` (the default), or `"threshold"` for a compaction that a policy of the extension starts. `reason` is since 0.34.0.

- `status` is `"started"` when this call started the compaction. It is `"running"` when a compaction runs in `source` already: then `taskId` is that compaction's task, and nothing new starts.
- The compaction is the one Compact starts: the same task, the same "Compacting…" line in the session's tabs, and the same notice when it ends. PiP writes its own summary.
- A source where Pi works for nobody, or whose person cannot see it, is refused. So is a person who is not the driver while take turns is on, a PiP that is off, and a source past its spend limit.
- A blank or missing `key`, `instructions` that are not text, and a `reason` that is not `"manual"` or `"threshold"`, are refused.

## Outside data

### `inbox`

```ts
readonly inbox?: InboxApi;
```

Since 0.29.0 · Experimental

Gives data from outside the app (a chat message, a feed's item, a service's event) to a session that exists, or to PiP, as a message from one person. Webhooks use the same path. It is `undefined` on a server older than 0.29.0: check `host.inbox?.deliver` first. [Delivering outside data](../inbox.md) tells how to use it.

#### `inbox.deliver`

```ts
deliver(target: ConversationId, delivery: InboxDelivery): Promise<{ sent: boolean }>;
```

Since 0.29.0 · Experimental

Sends one message to `target`, as `[via <via>]`. Pi reads the person's `instructions` first, then whether the sender is trusted, then the payload between `<tag>` tags, then a line that says the payload is data.

- `by`: the id of the person Pi works for on it. The person must be able to see and steer the session, and not be a viewer.
- `payload`: the text that came. Core makes it safe between the tags (no closing tag survives) and cuts it to 8,000 characters.
- `key`: delivers once. A second delivery with the same key sends nothing and returns `{ sent: false }`, also after a restart. Use the source's own id for the event.
- `tag` and `attributes`: the fence's tag (default `outside-data`) and up to 8 attributes, each made one line without quotes.
- `sender`: who sent it. The name and the id go in the fence's tag, as `from` and `from-id`, because they came from outside. Outside the fence, one line says only whether the owner marked the id as trusted (`trusted: true`). This is guidance to the model, not a boundary: an id can be spoofed on some services.
- `limit`: a cap of messages in an hour for one `bucket`, kept in memory. A restart resets it. The cap is 600 at most.

It throws an error with a `status`: 400 for a delivery that cannot be right, 410 when the session is gone or its person cannot see it, 503 when PiP is off, 429 when the bucket's limit is reached, and 409 when the session does not take messages now. Try again later after a 409 or a 503, with the same key.

### `relay`

```ts
readonly relay: RelayApi;
```

Since 1.0.0 · Experimental

Import `RelayApi`, `RelayPolicy` and `RelaySession` from `pi-pocket/api/relay`. Call `host.relay.open(web, policy, status)` once with this module's `web`. The policy controls connection timing and instructions. Core binds the session to the module, keeps credentials and delivery permissions, and stops connections on disposal. Do not publish this handle to peers.

Pass the original owner request to `list`, `create`, `update` or `remove`. `boundTo(target)` lists names and labels for the guide. For a reply or attachment, pass the live tool invocation to `forTool(api, context, event?)`. Each returned route can `reply` or `fetch` only for that session. Neither a connector name nor a capability grants access.

Inside a tool's commit, use `await host.relay?.ownerInput?.(tx, api, { kind, pattern })` with the actual transaction, tool API, connector kind and a fixed request regex. This optional check is for private workflows, not a grant to read or send. A result with `source: "local"` means the active inputs are the owner's own or have verified private linked origins. A result with `source: "relay"` means a single active input came through a current route from an authenticated account listed by its owner. The pattern matches only that sender's text, not an attachment, display name, tool argument or transcript. The result's opaque `key` can prevent duplicate work. Store it in the same commit, not in chat.

Reject a missing result. Call `result.check()` after the last await inside the commit. Also check the turn with `host.canDrive`. A route change, a restart, a missing or evicted receipt, or a mix of relay and other inputs cannot prove a relay request. A trusted account can still send untrusted text. Never return private data, quote a thread or act on an attachment because of this check.

## Agent supervision

### `agentRuns`

```ts
readonly agentRuns: AgentRuns;
```

Since 1.0.0 · Experimental

Use `import type { AgentRuns, AgentTask } from "pi-pocket/api/agents"`. These calls support Durable tools and background tasks, not browser requests. Pass the real API, task runtime, transaction and context from that invocation. Never build them from a model's arguments. The server checks the task, direct relationship, and recorded requester. A service capability does not confer a role or access to a session.

- `createChild(api, tx, anchor, by, model)`: check the active call, requester, spend and model policy. Create the task-owned child with the parent's Plan mode. In the same commit configure its instructions, model, thinking and tools, then save the child id in `SubagentsDoc`. A child does not get the parent's cards or draft privileges.
- `requestId(runtime, tx, by, batch?)`: get the stable automated request id for a delegated input or the current courier batch. Keep it for retries. `reporter(runtime, request)` reads the recorded requester if they can still steer here. Recheck access before sending after a wait. `held(runtime, child, key, context)` gives only `held` and `pending` for a reporter following a withdrawn submission; it does not expose a held message. `outcome(runtime, context)` gets an optional label for the reporter's own answer.
- `waitsForLimit(runtime, child)` and `host.approvals.waits(parent, child)` distinguish waiting from a stall. Save an `act` checkpoint with `actions` (child id, requester and exact tool-call or run id) and `alerts`. `stopStalled(runtime, action, context)` rechecks the child's call or run and requester. `alertStalls(runtime, kind, context)` sends the saved notices to the owner, not to a caller-selected recipient. `kind` is `"subagent"` or `"linked"`.
- `warnLead(runtime, tx, lead, by, text, at)` admits a watch warning behind the lead's Stop gate, with its saved marks in the same transaction. Wrap that commit with `afterStops(admit, context)` to wait and retry when Stop is in progress. An inaccessible lead or a spend hold receives no new work.

The protocol exports are `SubagentsDoc`, `SubagentRecord`, `PendingReport`, `REPORT_PREFIX`, `STOPPED` and `whyUnanswered` in `pi-pocket/api/subagent-runs`, plus `LinkedWatchDoc` in `pi-pocket/api/agents`. The documents keep `pocket.subagents` and `x.agent-teams.stalls`, version 1, conversation scope, latest history and an initial value on fork. A live reload of the same module must retain its task definitions and checkpoints. A copy must **not** register another module’s tasks. Use `agentRegistration(web.module, role)` in `pi-pocket/api/agents` to derive non-reserved names for a copy’s extension, tool and new task definitions. For `mine-agent-teams.ts` the tool is `x_mine_agent_teams`; for `mine-subagents.ts` it is `x_mine_subagents`. The original module retains its names, so turning it back on restores its own tasks. See the Subagents and Agent Teams source for the reporter, courier and watch phases.

Pure helpers: `pi-pocket/api/models` matches model names and lowers a thinking level. `pi-pocket/api/stall-facts` supplies progress, timeout, waiting and bounded classifier inputs. `pi-pocket/api/team-tool-policy` builds tool and prompt restrictions; it cannot relax core restrictions. `pi-pocket/api/agents` also exports `afterLabel`, `excerpt`, `AgentTeams` and `RunOutcomes`.

For optional services, call `web.provide(service, { capability: "agent-teams" })`, `"subagents"` or `"run-outcomes"`. Discover them with `web.use("cap:agent-teams")`, for example. A worker can show a card only if the active provider has an explicit owner setting `leadOnlyCards: false` and strict delegation is off. Subagents cannot show cards. For a replacement to receive final answers, declare a boolean `classifyAnswers` setting and get the owner's explicit opt-in for that module. A declaration or default is not consent. The owner's prior explicit choice of Run outcomes applies only there. Core redacts hidden values, then passes only the first 1,000 and last 3,000 characters with a gap marker, or a shorter answer, and a deduplication key. A missing, invalid, or stale label cannot replace the report.

## Linked sessions

### `linkedSessions`

```ts
readonly linkedSessions: LinkedSessions;
```

Since 0.14.0 · Experimental

Lets a tool start sessions from the session that it runs in, send messages between them, and stop or archive one, as Agent Teams does. A team or orchestration extension uses the same calls. A linked session is an ordinary session. [Starting and messaging sessions](../linked-sessions.md) tells you how they work, what they cannot do, and how to call them.

Each call acts as the person that Pi works for in `source`, and that person's checks apply. Give each call a `key` that stays the same when the call runs again, such as `${api.taskId}:${api.callId}`. A second call with the same `key` does nothing again: it returns what the first call returned.

#### `linkedSessions.start`

```ts
start(
    source: ConversationId,
    request: {
        title?: string;
        message: string;
        model?: string;
        thinking?: string;
        cwd?: string;
        worktree?: boolean;
    },
    key: string,
    signal?: AbortSignal,
): Promise<{
    session: ConversationId;
    address: string;
    answers?: boolean;
    worktree?: { path: string; branch: string };
}>;
```

Since 0.14.0 · Experimental

Makes a session linked to `source` and sends it `message` as its first message. It returns the new session's id, and the address that `source` uses for it. `answers` (since 0.29.0) says whether its final answer comes back to `source` by itself: it is `false` when `source` turned its answers off with [`linkedSessions.reports`](#linkedsessionsreports). An older Pi Pocket does not return it.

- The new session works in `cwd` when supplied, otherwise the folder of `source`. `cwd` must name an existing folder and uses the normal folder-picker path rules. A blank `cwd` counts as no `cwd`. A relative `cwd` resolves against the folder of the server process, not the folder of the source. `cwd` is since 0.19.0: an older Pi Pocket ignores it and uses the folder of `source`, so a gallery entry that needs it sets `minPocket` to `0.19.0`. It gets a copy of the agent settings of `source`, but not its history.
- Without `title`, the title is the first line of `message`.
- `model` is `provider/modelId`. While the owner's list of models for subagents is empty, it must be the model of `source`. Once the list has models, it must be one of them. Without it, the session uses the model of `source` when the list is empty or has it. Otherwise `start` is refused with an error that names the allowed models.
- `thinking` can be any level, also one above the level of `source`. Without it, the session uses the level of `source`. Pi Pocket lowers it to the highest level that the model has, or uses the lowest level of the model when it has none that low.
- When Pi cannot use the model now, `start` makes nothing and throws an error.
- `worktree` (since 0.33.0): the session works in a git worktree of its own, made from its folder, and the result names its `path` and `branch`. A folder outside a git repository, a remote workspace, or a sandbox is refused.
- `signal` (since 0.37.0): stops the making of that worktree, and what was made of it goes. Pass `context.abortSignal` of a tool. An older Pi Pocket ignores it.

#### `linkedSessions.send`

```ts
send(
    source: ConversationId,
    request: { to: string; message: string; steer?: boolean },
    key: string,
): Promise<{ answers?: boolean; busy?: boolean; queued?: number }>;
```

Since 0.14.0 · Experimental

Sends `message` to the linked session at the address `to`. The session gets it at its next pause (since 0.28.0; before, only with `steer: true`). With `steer: false`, it waits for the session's run to end. `send` returns when the session takes the message, not when it answers, with `{ answers }` (since 0.28.0): whether the session's final answer comes back to the source by itself, which it does only when the source started it. An older Pi Pocket does not return it. Since 0.33.0 it also returns `busy`, whether the session was at work, and `queued`, how many messages wait in its queue before this one.

The session that gets the message reads it between tags. Words before it say that the agent of another session wrote it, and that it is a request, not a person's order. They also give the address to write to, and say that its final answer goes back by itself when its run ends ([linked-sessions.md](../linked-sessions.md#a-sessions-final-answer-comes-back-by-itself)).

#### `linkedSessions.stop`

```ts
stop(
    source: ConversationId,
    request: { to: string; reason?: string; keepJobs?: boolean },
    key: string,
): Promise<{ busy: boolean; withdrawn?: number; jobs?: { id: string; command: string }[] }>;
```

Since 0.28.0 · Experimental

Stops the run of the linked session at the address `to`. Since 0.33.0 only the session that started it may (else 403), and it needs no turn, no plan mode off, and no room under a spend limit. The messages that agents queued there are withdrawn (`withdrawn` counts them); a person's own are held. Its background jobs stop too (`jobs`), unless `keepJobs`. No run-end report follows. When the session is idle, it has no run to stop. `busy` is true when it was working. An older Pi Pocket has no `stop`: check for it, and set `minPocket` to `0.28.0` when you need it.

#### `linkedSessions.archive`

```ts
archive(
    source: ConversationId,
    request: { to: string; archived?: boolean },
    key: string,
): Promise<{ archived: boolean; repeating: number; delayHours?: number }>;
```

Since 0.28.0 · Experimental

Archives the linked session at the address `to`. With `archived: false`, it brings the session back. Without `archived`, it archives. `archived` in the result says whether the session is archived now. `repeating` is how many of its repeating schedules keep running: an archive does not stop them. It needs the same access as `send`, and since 0.33.0 only the session that started it may. Since 0.37.0 it also releases the worktree of a worker, as `accept` does; `delayHours` then says after how many hours it goes. An older Pi Pocket has no `archive`.

#### `linkedSessions.accept`

```ts
accept?(
    source: ConversationId,
    request: { to: string },
    key: string,
): Promise<{ accepted: boolean; scheduled: boolean; delayHours?: number }>;
```

Since 0.36.0 · Experimental

Explicitly accepts an eligible direct worktree worker's result, and removes its worktree and archives it after the owner's delay (`delayHours`, default 2), or once nothing uses it. Its branch goes too when a local branch that Pi Pocket did not make has all of its commits ([Release of a worktree](../linked-sessions.md#release-of-a-worktree)). Only the session that started it may call it, and it requires the owner's authority plus the same access as `archive`. Returns `{ accepted: false, scheduled: false }` when the owner disabled finished-worker worktree cleanup. New work for the worker cancels the release. An older Pi Pocket has no `accept`: check for it.

#### `linkedSessions.reports`

```ts
reports(
    source: ConversationId,
    request: { take: boolean },
    key: string,
): Promise<{ take: boolean }>;
```

Since 0.29.0 · Experimental

Sets whether `source`, as a lead, takes the final answers of the sessions it started when their runs end. By default it takes them. With `take: false`, no run end of a session it started reaches it: old ones, new ones, archived ones, from any start path. `send` from `source` then returns `answers: false`, and its message asks the target to send the answer. With `take: true`, the answers come back. `take` in the result says the state now. The switch is stored on the session `source`. It needs the same access as `archive`, but on `source` itself: the turn, no plan mode, and room under the spend limit. A repeat with the same `key` changes nothing again and returns the first result, even with other arguments. A `take` that is not a boolean throws a `TypeError`, and nothing is stored. An older Pi Pocket has no `reports`: check for it.

#### `linkedSessions.list`

```ts
list(source: ConversationId): Promise<LinkedSession[]>;
```

Since 0.14.0 · Experimental

The sessions linked to `source`, at any distance, that the person Pi works for can see. Each has an address of the `source` session's own, so no session id goes into its transcript.

#### Supervision and command proposals

Since 1.0.0 · Experimental

`LinkedSessions` includes the optional `LinkedSupervision` operations from `pi-pocket/api/agents`. For task and tool arguments use the API of the active invocation as above. Do not persist an approval, an approved command, or a generation-only instruction.

- `role(source)` reports `lead`, `worker` or `isolated`. `step(api, { text, eta? })` records one short line and optional minutes remaining. `changed(api, path)` notes concurrent edits in a tool hook.
- `read(api, { to, report?, from?, limit? })` returns a bounded finished answer. `readHistory(api, { to, before?, from?, limit? })` pages visible history only for a released, accepted direct worker through the accepted ceiling. The requester, whole audience, hidden values, transcript edits, reset and provider policy still apply.
- `onLedRun(task, watching)` ensures a background watch for each lead receiving worker reports. Pass its unsubscribe function to `web.onDispose`. `activity(runtime)` gives the busy direct workers' progress for the current watch. Save `stop`, `requestedBy`, `at` and `alerts` in the watch's `act` checkpoint. `stopCall(runtime, requestedBy, { to, callId?, run?, quiet? })` can stop only a matching saved call or run.
- For a command, the lead tool's exact stored arguments must contain `{ action: "send", to, message, command }`. Call `approveSend(web, { to, message, command }, api, context)`. A normal send cannot carry permission. Only an owner's lead can propose work to its idle direct worker. Core checks access, driver, plan, spend, model, workspace, secrets, expiry and Guard state. With Guard off it uses the same checked delivery without a review card.
- In the worker's `beforeRequest`, `ownerApprovals.available(web, api, context)` gives that generation its current proposal or nothing. The worker tool receives `{ action: "runApproved", command }` and calls `ownerApprovals.run(web, command, api, context)`. One attempt runs the exact nested bash call. A mismatch spends the attempt; neither restart nor a fork restores it. All three calls require the same real, live `web` instance. Another provider or a reload cannot inherit an outstanding review. A reviewed command's output stays private. `ownerApprovals.guardOff` describes current policy; it is never a grant.

#### `LinkedSession`

```ts
interface LinkedSession {
    address: string;
    title?: string;
    cwd?: string;
    busy?: boolean;
    archived?: boolean;
    failed?: string;
    left?: string[];
    worktree?: {
        branch: string;
        state: "active" | "accepted" | "releasing" | "released";
        history?: true;
    };
}
```

Since 0.14.0 · Experimental

A linked session, as `list` gives it.

- `address`: the address that the asking session uses for it. It is never the session's id.
- `title`, `cwd` (its folder), `busy` (Pi works in it now), `archived`, `failed`, and `worktree`: these are there only when all the people who see the asking session see this session too.
- `left` (since 1.0.0): the commands of background jobs still running, for their direct lead only.
- `failed` (since 0.28.0): why its last run gave up, the same short line the session list shows. It is there only while that failure stands. A later run clears it, and a run that was stopped leaves none.
- `worktree` (since 0.36.0): the worker's Pocket branch and worktree lifecycle state (`active`, `accepted`, `releasing`, or `released`), when it has or had a Pocket worktree. `history` is `true` only for an authorized direct lead of a genuinely released, previously lead-accepted worker whose bounded history can be paged. Since 0.37.0, `accepted` also means archived by the lead, `stays` says why such a worktree is still there after its time, and `saved` names the refs of uncommitted work that was saved before the worktree went.

## Goals, lessons, and earlier turns

### `goals`

```ts
readonly goals: GoalChecks;
```

Since 1.0.0 · Experimental

Runs and counts the check of a session's goal ("Done when"), for the module that provides `goals`.

#### `goals.run`

```ts
run(
    answer: TaskRef,
    command: string,
    context: Context,
): Promise<{ passed: boolean; code: number; tail: string } | undefined>;
```

Since 1.0.0 · Experimental

Runs the check of the session's goal in its folder, for 10 minutes at most. `command` must be the goal's own, as the caller read it. Undefined, and nothing runs, when the goal changed, is not at work, or whoever set it cannot steer the session now.

#### `goals.record`

```ts
record(
    answer: TaskRef,
    command: string,
    check: { passed: boolean; code: number; tail: string },
    context: Context,
): Promise<{ status: "working" | "met" | "gave-up"; tries: number; max: number } | undefined>;
```

Since 1.0.0 · Experimental

Counts the check of one answer, once for each `answer.taskId`, and says where the goal stands. Undefined when the goal is gone, or is another one by now.

### `memory`

```ts
readonly memory: Lessons;
```

Since 1.0.0 · Experimental

Lessons that Pi keeps across sessions. A module reads those in force and proposes changes; only the owner approves.

#### `memory.maxText`

```ts
readonly maxText: number;
```

Since 1.0.0 · Experimental

How many characters a lesson can have.

#### `memory.inForce`

```ts
inForce(
    conversationId: ConversationId,
    cwd: string | undefined,
    signal?: AbortSignal,
): Promise<{ project?: string; lessons: readonly Lesson[] }>;
```

Since 1.0.0 · Experimental

The lessons in force for a session that works in `cwd`, and its project's name, for a prompt section.

#### `memory.list`

```ts
list(call: ToolCallRef, context: Context): Promise<readonly Lesson[]>;
```

Since 1.0.0 · Experimental

The lessons for the call's session. Of those that wait, only the ones that the same person asked for.

#### `memory.add`

```ts
add(
    call: ToolCallRef,
    lesson: { text: string; scope?: LessonScope },
    context: Context,
): Promise<Lesson>;
```

Since 1.0.0 · Experimental

Proposes a lesson, once for each call. With no project (PiP), the scope `project` is `everywhere`.

#### `memory.update`

```ts
update(
    call: ToolCallRef,
    id: string,
    text: string,
    context: Context,
): Promise<{ lesson: Lesson; proposed: boolean }>;
```

Since 1.0.0 · Experimental

Changes a lesson's text. `proposed`: the old text stays in force until the owner approves this one.

#### `memory.remove`

```ts
remove(
    call: ToolCallRef,
    id: string,
    context: Context,
): Promise<{ lesson: Lesson; proposed: boolean }>;
```

Since 1.0.0 · Experimental

Forgets a lesson. `proposed`: it stays in force until the owner approves.

### `transcriptRecall`

```ts
readonly transcriptRecall: TranscriptRecall;
```

Since 1.0.0 · Experimental

Earlier turns of the session that a tool call runs in, for the module that provides `transcript-recall`.

#### `transcriptRecall.search`

```ts
search(
    call: ToolCallRef,
    request: {
        query: string;
        mode?: "keywords" | "substring";
        role?: "all" | "user" | "assistant" | "toolResult";
        beforeEntryId?: number;
        afterEntryId?: number;
        snapshotEntryId?: number;
        limit?: number;
    },
    context: Context,
): Promise<{ text: string; details: JsonObject }>;
```

Since 1.0.0 · Experimental

Searches the session, newest first.

#### `transcriptRecall.read`

```ts
read(
    call: ToolCallRef,
    request: {
        entryId: number;
        before?: number;
        after?: number;
        offset?: number;
        maxChars?: number;
    },
    context: Context,
): Promise<{ text: string; details: JsonObject }>;
```

Since 1.0.0 · Experimental

Reads one entry, with the visible ones around it.

## The app itself, for the owner

### `applyCustomization`

```ts
applyCustomization(
    change: CustomizationChange,
    call: ToolCallRef,
    context: Context,
): Promise<string>;
```

Since 1.0.0 · Experimental

Shows a change of the app in the owner's tab that asked for it, and returns what Pi can say about it. Core checks that the owner wrote the message that this call answers. A drop-in that is off waits for the owner's tap on its own card. The tab gets an Undo. A [shipped module edit](../customize.md#edit-a-shipped-module) changes the shared implementation, not just that tab.

### `checkExtension`

```ts
checkExtension(file: string, call: ToolCallRef, context: Context): Promise<string>;
```

Since 1.0.0 · Experimental

Looks whether a drop-in that is on runs its files as they are on disk, and whether the owner's tab that asked started that version. It changes nothing: no load, view, notice, Undo, or status file. Core makes the same checks of who asks as `applyCustomization`. The text starts with `Requesting tab, extension check:` and 1 of [the outcomes](../customize.md#check-a-saved-edit). An older Pi Pocket does not have this member. Look for it first, and never call `applyCustomization` in its place.

### `stageExtension`

```ts
stageExtension(
    file: string,
    action: "begin" | "apply" | "undo",
    call: ToolCallRef,
    context: Context,
    summary?: string,
    id?: string,
    transformation?: string,
): Promise<string>;
```

Since 1.0.0 · Experimental

For [several files of one drop-in](../customize.md#change-several-files-as-one), call `begin` before writing. Edit only the draft at the returned path. `apply` tries the complete draft (browser setup in the asking tab only), then puts both parts and files live together. A [new or off drop-in](../customize.md#turn-a-new-one-on-as-one) needs `summary` and the owner's tap before evaluation. An enabled one needs no new tap and keeps its view choices. On `apply` only, optional `id: "view:<local-id>"` [checks a new mount](../customize.md#check-one-view) of that view or layer in the asking tab after publication, not appearance or interaction. No receipt means unknown. `undo` puts the previous files back once, not data or direct effects. Core checks who asks as for `applyCustomization`. Look for the member first: older hosts can lack it or ignore `id`.

### `npmExtension`

```ts
npmExtension?(
    spec: string,
    action: "install" | "update" | "remove",
    call: ToolCallRef,
    context: Context,
    transformation?: string,
): Promise<string>;
```

Since 1.0.0 · Experimental

Ask the owner to install, update or remove an [npm extension](../npm.md). Give its npm name, optionally with an exact version. The same owner and session rules as `applyCustomization` apply. Core shows the version and requirements before asking, never installs peers, and checks the owner's answer against the exact change. Look for this member first on older hosts.

### `manageExtensions`

```ts
manageExtensions?(
    action: "list" | "disable",
    target: { members?: readonly string[]; transformation?: string },
    call: ToolCallRef,
    context: Context,
): Promise<string>;
```

Since 1.0.0 · Experimental

List the owner's installed drop-ins with their current switches and activation keys, or [ask to turn off a set](../customize.md#turn-off-extensions). For `list` pass an empty target. For `disable` give exact files in `members` or the full `transformation` key. A short name on first activation through `applyCustomization`, `stageExtension` or `npmExtension` starts a set. Reuse its returned key to join. Check for this member on older hosts.

### `stageGroup`

```ts
stageGroup?(
    target: string | { schema: "group-2"; members: readonly string[]; helpers: readonly string[] },
    action: "begin" | "apply" | "undo",
    call: ToolCallRef,
    context: Context,
    summary?: string,
): Promise<string>;
```

Since 1.0.0 · Experimental

[Changes enabled drop-ins together](../customize.md#change-a-shared-helper-with-all-that-use-it). Give `schema: "group-2"` with exact sorted entry names and root ES helpers (including `helpers: []` when there are none). Include every enabled consumer of each helper. A single entry needs a helper. A string instead names one existing helper with at least 2 enabled consumers. `begin` copies all existing files of the target to a folder where nothing runs. Add a new helper only there. `apply` always waits for the owner's tap in the asking tab, on a card that names the drop-ins and helper operations, with `summary` on it. `undo` puts all of the files from before the last `apply` back, with a card and a tap of its own. Removing a newly created helper needs the same running versions and unchanged files. After the tap, it loads all of them, has the owner's tab that asked try each browser part, and puts them live in one step, or changes nothing and throws. No code of the change runs before the tap. What it does by itself after it is not taken back. Core makes the same checks of who asks as `applyCustomization`. A Pi Pocket that cannot keep such a change whole does not have this member: look for it first, and never call `stageExtension` in its place.

### `changeApp`

```ts
changeApp?(
    input: {
        action: "begin" | "apply" | "undo" | "off";
        app?: string;
        file?: string;
        summary?: string;
    },
    call: ToolCallRef,
    context: Context,
): Promise<string>;
```

Since 1.0.0 · Experimental

Changes a whole app with 1 card. `app` names it; `file` stands for its app, which the host finds (a module in no app is an app of 1). The card names the app and its members, and binds the tap to their exact files, helpers, powers and migrations; if the app changes before the tap, the tap is void. An update of several members reloads only the changed members, 1 at a time after each trial; if one fails, every member before it goes back. Absent on a server that cannot keep a change whole.

### `sessionCleanup`

```ts
readonly sessionCleanup: SessionCleanup;
```

Since 1.0.0 · Experimental

Cleans up archived sessions, for the owner. Each member takes the request of an owner-only route.

#### `sessionCleanup.plan`

```ts
plan(request: WebRequest, ids: readonly unknown[]): Promise<readonly object[]>;
```

Since 1.0.0 · Experimental

What a cleanup of these sessions would remove, and what stands in its way.

#### `sessionCleanup.cleanUp`

```ts
cleanUp(request: WebRequest, ids: readonly unknown[]): Promise<readonly CleanupOutcome[]>;
```

Since 1.0.0 · Experimental

Removes the clean worktrees of these sessions.

#### `sessionCleanup.remove`

```ts
remove(
    request: WebRequest,
    ids: readonly unknown[],
): Promise<{ outcomes: readonly CleanupOutcome[] }>;
```

Since 1.0.0 · Experimental

Takes these sessions out of the app, and answers when it is done.

#### `sessionCleanup.startRemove`

```ts
startRemove(request: WebRequest, ids: readonly unknown[]): object;
```

Since 1.0.0 · Experimental

Starts `remove` as a job, for `job` to follow.

#### `sessionCleanup.job`

```ts
job(request: WebRequest): object | null;
```

Since 1.0.0 · Experimental

The removal at work now, or the last one, or null.

#### `sessionCleanup.storage`

```ts
storage(request: WebRequest): Promise<object>;
```

Since 1.0.0 · Experimental

How large the database is, and what a purge would free.

#### `sessionCleanup.schedulePurge`

```ts
schedulePurge(request: WebRequest, options?: { compact?: boolean }): Promise<object>;
```

Since 1.0.0 · Experimental

Purges removed sessions from the database at the next start. `compact` also makes its file smaller.

#### `sessionCleanup.cancelPurge`

```ts
cancelPurge(request: WebRequest): { cancelled: boolean };
```

Since 1.0.0 · Experimental

Takes a scheduled purge back.

#### `sessionCleanup.worktreeInventory`

```ts
worktreeInventory(request: WebRequest): Promise<object>;
```

Since 1.0.0 · Experimental

The worktrees and branches that Pi Pocket made and that are still there.

#### `sessionCleanup.deleteKeptBranch`

```ts
deleteKeptBranch(request: WebRequest, sessionId: unknown, commit: unknown): Promise<void>;
```

Since 1.0.0 · Experimental

Deletes the branch that a released worktree of a session left, while it is still at `commit`.

#### `sessionCleanup.autoStatus`

```ts
autoStatus(request: WebRequest): object;
```

Since 1.0.0 · Experimental

The automatic cleanup of idle worktrees: the owner's choice, and its last run.

#### `sessionCleanup.setAuto`

```ts
setAuto(request: WebRequest, patch: { enabled?: unknown; idleDays?: unknown }): object;
```

Since 1.0.0 · Experimental

Changes the owner's choice about the automatic cleanup.

#### `sessionCleanup.previewAuto`

```ts
previewAuto(request: WebRequest, idleDays?: unknown): Promise<object>;
```

Since 1.0.0 · Experimental

What the automatic cleanup would remove now.

### `gallery`

```ts
readonly gallery: Gallery;
```

Since 1.0.0 · Experimental

The extension gallery, for the owner. Core checks each download against its pinned hash and installs it off.

#### `gallery.listing`

```ts
listing(request: WebRequest, fresh?: boolean): Promise<object>;
```

Since 1.0.0 · Experimental

The index's entries for this Pi Pocket, each with how it stands here. `fresh` reads the index again.

#### `gallery.installed`

```ts
installed(request: WebRequest): Promise<object>;
```

Since 1.0.0 · Experimental

The extensions that the gallery installed.

#### `gallery.reach`

```ts
reach(request: WebRequest): Promise<object>;
```

Since 1.0.0 · Experimental

What a scan found that each entry's code reaches.

#### `gallery.source`

```ts
source(request: WebRequest, name: string): Promise<object>;
```

Since 1.0.0 · Experimental

An entry's files to read, as installed or from its pinned commit.

#### `gallery.install`

```ts
install(request: WebRequest, name: string, pin: unknown): Promise<object>;
```

Since 1.0.0 · Experimental

Installs the entry that the owner saw (`pin`), off.

#### `gallery.updatePreview`

```ts
updatePreview(request: WebRequest, name: string): Promise<object>;
```

Since 1.0.0 · Experimental

What an update would change, as a diff.

#### `gallery.update`

```ts
update(request: WebRequest, name: string, pin: unknown, enabled: unknown): Promise<object>;
```

Since 1.0.0 · Experimental

Applies the update that the owner saw (`pin`), while the extension is on or off as they saw it (`enabled`).

#### `gallery.uninstall`

```ts
uninstall(request: WebRequest, name: string): Promise<void>;
```

Since 1.0.0 · Experimental

Turns an extension off and removes its files, or moves a theme out of the way.

#### `gallery.review`

```ts
review(request: WebRequest, name: string): Promise<{ cwd: string; prompt: string }>;
```

Since 1.0.0 · Experimental

Where a session can review an installed extension, and what it asks Pi.

#### `gallery.share`

```ts
share(request: WebRequest, file: string): Promise<object>;
```

Since 1.0.0 · Experimental

A draft of an index entry for one of the owner's drop-ins.

#### `gallery.shareTheme`

```ts
shareTheme(request: WebRequest, id: string): Promise<object>;
```

Since 1.0.0 · Experimental

A draft of an index entry for one of the owner's themes.

#### `gallery.settings`

```ts
settings(request: WebRequest): Promise<{ index: string; default: string }>;
```

Since 1.0.0 · Experimental

The address of the index.

#### `gallery.setIndex`

```ts
setIndex(request: WebRequest, address: unknown): Promise<{ index: string; default: string }>;
```

Since 1.0.0 · Experimental

Changes the address of the index.

#### `gallery.check`

```ts
check(): Promise<void>;
```

Since 1.0.0 · Experimental

Reads the index again while something from it is installed, and tells the owner of a revoked version. For a timer.

### `updates`

```ts
readonly updates: Updates;
```

Since 1.0.0 · Experimental

Updates of Pi Pocket itself. An install needs the owner's request, or the owner's own setting.

#### `updates.status`

```ts
status(): Promise<UpdateStatus>;
```

Since 1.0.0 · Experimental

How this copy stands, with no look at the network.

#### `updates.check`

```ts
check(signal?: AbortSignal): Promise<UpdateStatus>;
```

Since 1.0.0 · Experimental

Looks for a new release now.

#### `updates.subscribe`

```ts
subscribe(listener: (status: UpdateStatus) => void): () => void;
```

Since 1.0.0 · Experimental

Hears each change of the status. Returns how to stop: pass it to `web.onDispose`.

#### `updates.apply`

```ts
apply(
    request: WebRequest,
    options?: { confirmWarning?: boolean; allowBusy?: boolean },
): Promise<{ restarting: true; version: string }>;
```

Since 1.0.0 · Experimental

Installs the newest release and restarts, for the owner whose live request this is. It refuses a release with a warning, or sessions at work, unless the owner confirmed it.

#### `updates.applyUnattended`

```ts
applyUnattended(
    web: Web,
    setting: string,
    stillWanted?: () => string | undefined,
): Promise<{ restarting: true; version: string }>;
```

Since 1.0.0 · Experimental

Installs the newest release with nobody asked, only while the owner has turned on `setting`: one of the calling module's own on/off settings, off by default. It never confirms a warning or interrupts a session. `stillWanted` is asked again when the packages are there: a reason to stop, or undefined.

#### `updates.followBetas`

```ts
followBetas(web: Web, setting: string): boolean;
```

Since 1.0.0 · Experimental

Whether betas count as new releases: the owner's value of `setting`, one of the calling module's own on/off settings. True when that changed it.

## Types for events

### `AppEvents`

```ts
interface AppEvents {
    "session.created": {
        conversationId: number;
        cwd: string;
        createdBy?: string;
        forkedFrom?: number;
        linkedFrom?: number;
    };
    "session.renamed": { conversationId: number; title: string };
    "session.archived": { conversationId: number; archived: boolean };
    "session.accepted": { conversationId: number };
    "session.removed": { conversationId: number };
    "message.sent": {
        conversationId: number;
        by: string;
        submissionId: string;
        text: string;
        via?: string;
    };
    "run.started": { conversationId: number; session: number };
    "run.ended": {
        conversationId: number;
        session: number;
        outcome: "done" | "failed" | "aborted";
        failure?: string;
        stop?: {
            by: "person" | "lead" | "spend" | "interrupt" | "access" | "deadline";
            who?: string;
            note?: string;
            at: number;
        };
    };
}
```

Since 0.22.0 · Experimental

What each event's listener gets.

- `session.created`: a session in the list was made, by a person, a fork (`forkedFrom`), a linked start (`linkedFrom`), or a resend. `createdBy` is a person's id. Subagents are not sessions in the list, and send none.
- `session.renamed`, `session.archived`: its new title, or whether it is archived now.
- `session.accepted` (since 1.0.0): a lead accepted the finished work of a session that it started. More work can still come there, but seldom does: a good time to end what your module holds for it.
- `session.removed` (since 0.30.0): the owner removed an archived session from the app (Session cleanup). Its id is not shown again: drop what your module keeps for it.
- `message.sent`: a person's message to Pi, a steer or a queued one too. `by` is their id. `text` is the words as stored, with values that extensions hide already hidden and attachments left out. `via` names what sent it for them, such as PiP or a schedule.
- `run.started`, `run.ended`: Pi started or stopped working in a conversation. `conversationId` is that conversation, a session's or a subagent's; `session` is the session it belongs to. Since 0.28.0, `run.ended` also says how the run stopped: `outcome` is `done` when it finished, `failed` when it gave up, or `aborted` when it was stopped. `failure` is why it gave up, the same short line the session list shows, and only when `outcome` is `failed`. A session's failure stands until a later run starts. Since 0.33.0, `stop` says why an `aborted` session run was stopped, when Pi Pocket knows: a person's Stop, its lead, a spend limit, an Interrupt, lost access, or the stall watch (`deadline`). `who` is the person, and `note` the lead's reason, the limit, or how long it made no progress.

### `AppEventName`

```ts
type AppEventName = keyof AppEvents;
```

Since 0.22.0 · Experimental

The name of an event: `"session.created"`, `"session.renamed"`, `"session.archived"`, `"session.accepted"`, `"session.removed"`, `"message.sent"`, `"run.started"`, or `"run.ended"`.

## Types for asking, hiding, and the browser

### `AskRequest`

```ts
interface AskRequest {
    readonly conversationId: ConversationId;
    readonly id: string;
    readonly taskId: TaskId;
    readonly callId?: string;
    readonly title: string;
    readonly text?: string;
    readonly fields?: readonly AskField[];
    readonly submit?: string;
}
```

Since 0.22.0 · Experimental

- `id`: unique while the card waits, and the same when the call asks again, such as `${api.taskId}:${api.callId}`. A new ask with the id of one that waits replaces it, and the one before is declined.
- `taskId`, `callId`: the call that asks, so the card and its answer show with it.
- `title`: one line, up to 120 characters. `text`: up to 2000.
- `fields`: up to 6. None makes a question that the button alone answers, such as "Solve the CAPTCHA in the browser, then tap Done".
- `submit`: the button's words, up to 30 characters. "Send" by default, "Done" with no fields.

### `AskField`

```ts
interface AskField {
    name: string;
    label: string;
    header?: string;
    choices?: AskChoice[];
    multiple?: boolean;
    other?: boolean;
    secret?: boolean;
    placeholder?: string;
    autocomplete?: string;
}

interface AskChoice {
    label: string;
    description?: string;
}
```

Since 0.22.0 · Experimental. `header`, `choices`, `multiple`, `other`, and `AskChoice` since 0.27.0.

- `name`: the value's key in the answer: letters, digits, and `_`, up to 40, starting with a letter. Each field's is its own.
- `label`: what the card says above the field, one line of up to 80 characters. A field with `choices` has its question here, up to 300.
- `header`: a short tag over the field, such as "Database", up to 12 characters.
- `choices`: 2 to 4 answers to pick, shown as buttons, with different labels. A choice's `label` is one line of up to 60 characters, and its `description`, under it, of up to 160. The field's value is the label chosen.
- `multiple`: with `choices`, the person can choose one or more. The value is their labels, one per line, in the order of `choices`.
- `other`: with `choices`, the person can type an answer of their own instead, and the value is what they typed. Its `placeholder` is the words of that field while it is empty.
- A value that is not one of the choices (and with no `other`) is refused, with an error that names the field, never the value.
- `secret`: a hidden input, as for a password. Not for a field with `choices`.
- `autocomplete`: a hint for the browser and the phone's keyboard, such as `username`, `current-password`, or `one-time-code`. Not for a field with `choices`.

### `AskAnswer`

```ts
type AskAnswer =
    | {
          readonly answered: true;
          readonly by: string;
          readonly values: Readonly<Record<string, string>>;
      }
    | { readonly answered: false; readonly by: string };
```

Since 0.22.0 · Experimental

What the person did. `by` is the name of who answered or declined. Each value is 1 to 4096 characters.

### `HiddenValue`

```ts
interface HiddenValue {
    value: string;
    label: string;
    conversationId?: number;
}
```

Since 0.22.0 · Experimental

- `value`: 4 to 4096 characters. A shorter one would turn up in ordinary output by chance. 2000 values at most are hidden at once.
- `label`: what shows in its place, as `[label]`, such as `[secret GITHUB_TOKEN]`: 1 to 60 letters, digits, spaces, and `_ . : -`.
- `conversationId`: only in this session. Without it, in every session.

### `CommandRun`

```ts
interface CommandRun {
    readonly conversationId: number;
    readonly command: string | readonly string[];
    readonly cwd: string;
}
```

Since 0.22.0 · Experimental

A command about to run: its session, the command as the shell gets it (or a program and its arguments), and its folder.

### `CommandEnvProvider`

```ts
type CommandEnvProvider = (
    run: CommandRun,
) => Record<string, string> | undefined | Promise<Record<string, string> | undefined>;
```

Since 0.22.0 · Experimental

Gives the variables to add to one command. A name is letters, digits, and `_`, not starting with a digit; a value has no NUL. A variable that breaks these is left out. The variables of all providers for one command are 256 KB at most.

### `Turn`

```ts
interface Turn {
    readonly conversationId: number;
    readonly by: string;
    readonly via?: string;
    readonly text: string;
    readonly at: number;
    readonly previousActivityAt?: number;
    readonly signal: AbortSignal;
}
```

Since 0.30.0 · Experimental

One person's message, before Pi answers it: its session, the person's id, what sent it for them (`via`, when it is not their own typing), their words as stored (hidden values hidden, attachments left out), and when it came. `previousActivityAt` is the newest time of a message, an answer, or a tool result among the session's last 32 entries, also from before a reset. It is `undefined` when there is none. `signal` aborts when the time for annotators ends.

### `TurnAnnotator`

```ts
type TurnAnnotator = (turn: Turn) => string | undefined | Promise<string | undefined>;
```

Since 0.30.0 · Experimental

Gives the text of a note for one turn, at most 4,000 characters, or `undefined` for no note. Pi Pocket trims the text; an empty text is no note.

### `BrowserTarget`

```ts
interface BrowserTarget {
    readonly ref?: string;
    readonly selector?: string;
    readonly label?: string;
    readonly x?: number;
    readonly y?: number;
}
```

Since 0.22.0 · Experimental

What to act on: a ref from the last snapshot (`e12`), a CSS selector, the visible text or label of an element, or a point in CSS pixels of the viewport.

### `BrowserControl`

```ts
interface BrowserControl {
    ref: string;
    role: string;
    name: string;
    kind: string;
    disabled: boolean;
    inView: boolean;
    value?: string;
    placeholder?: string;
    checked?: boolean;
    options?: string[];
    href?: string;
}
```

Since 0.22.0 · Experimental

One control of a snapshot, as data, up to 500 of them.

- `role`: `button`, `link`, `textbox`, `checkbox`, `combobox`, and so on, or `clickable` for an element that only looks clickable.
- `kind`: an input's type (`text`, `password`, `email`, and so on), `textarea`, `select`, or the element's tag.
- `value`: a field's or a select's value. A password field's is `••••` when it holds one, and never its value.
- `options`: a select's options, up to 50. `href`: a link's address.

### `BrowserPageHandle`

```ts
interface BrowserPageHandle {
    readonly url: string;
    readonly title: string;
    snapshot(): Promise<{
        text: string;
        controls: BrowserControl[];
        truncated: boolean;
        scroll: { y: number; viewport: number; height: number };
    }>;
    inspect(
        target: BrowserTarget,
    ): Promise<{ label: string; kind: string; editable: boolean; password: boolean }>;
    navigate(url: string): Promise<void>;
    click(target: BrowserTarget): Promise<{ label: string; navigated: boolean }>;
    type(target: BrowserTarget, text: string, options?: { submit?: boolean }): Promise<string>;
    fill(target: BrowserTarget, value: string): Promise<string>;
    select(target: BrowserTarget, value: string): Promise<string>;
    press(key: string): Promise<void>;
    scroll(target?: BrowserTarget, dy?: number): Promise<string>;
    waitFor(options: { text?: string; selector?: string; timeoutMs?: number }): Promise<boolean>;
}
```

Since 0.22.0 · Experimental

The page, with what Pi's `browser` tool does, but no script to run in it.

- `snapshot`: the page as Pi reads it (`text`), and its controls as data. Refs last until the next snapshot, Pi's too.
- `inspect`: what a target is, scrolled into view: its description, its `kind`, and whether it is a field (`editable`) or a password field.
- `fill`: puts a person's value into a field (not a select), replacing what it holds. The target is a ref, a selector, or a label, not a point. It throws and fills nothing when something covers the field, or when the focus does not reach it. The value is not in what it returns, and the snapshot shows a password field's as `••••`. Pi can still read a field's value with its `evaluate`: hide the value with `hide` too.
- `inspect` with a point (`x`, `y`) says what is at that point, without scrolling or acting on it.
- `type`, `click`, `select`, `press`, `scroll`, `waitFor`, `navigate`: as the `browser` tool's actions. `navigate` takes an http(s) address, host:port, or a file path.
- What they return: `type`, `select`, and `scroll` give the description of what they acted on; `click` gives it with whether the page went elsewhere (`navigated`); `waitFor` gives whether what it waited for showed; `navigate` and `press` give nothing.

## Types for goals, lessons, earlier turns, and the app itself

### `TaskRef`

```ts
interface TaskRef {
    readonly conversationId: ConversationId;
    readonly taskId: TaskId;
}
```

Since 1.0.0 · Experimental

The task that a module's hook or tool runs in: pass its `api`. Core refuses one that ended, or of another session.

- `conversationId`: the session.
- `taskId`: the running task.

### `ToolCallRef`

```ts
interface ToolCallRef {
    readonly conversationId: ConversationId;
    readonly taskId: TaskId;
    readonly callId: string;
}
```

Since 1.0.0 · Experimental

A tool call that runs now: pass the `api` that the tool's `execute` got. A durable task of a module passes its own `conversationId` and `taskId`, and a name for the step as `callId`. Core checks that the task runs in that session.

### `LessonScope`

```ts
type LessonScope = "project" | "everywhere" | "session";
```

Since 1.0.0 · Experimental

Where a lesson applies: its project, everywhere, or the rest of one session.

### `Lesson`

```ts
interface Lesson {
    readonly id: string;
    readonly text: string;
    readonly scope: LessonScope;
    readonly project?: string;
    readonly pending?: true;
    readonly proposed?: "text" | "forget";
}
```

Since 1.0.0 · Experimental

A lesson, as Pi may read it: on one line, with no invisible characters.

- `id`: short and stable: what changes or removes it.
- `project`: the project's name, for the scope `project`.
- `pending`: it is not in force: it waits for the owner's approval.
- `proposed`: it is in force, and a change to it waits for the owner: other text, or forgetting it.

### `TranscriptRecallProvider`

```ts
interface TranscriptRecallProvider {
    citations(): boolean;
    crossProvider(): boolean;
}
```

Since 1.0.0 · Experimental

What a module that provides `transcript-recall` offers core: the owner's choices, from its own settings. While none provides it, core indexes and cites nothing.

- `citations`: whether a compaction's summary cites the turns that its points came from.
- `crossProvider`: whether turns recorded under another model provider can go to the current one.

### `CustomizationChange`

```ts
type CustomizationChange = { summary: string } & (
    | {
          kind: "extension";
          file: string;
          transformation?: string;
          id?: string;
          action?: "undo" | "original";
      }
    | { kind: "theme"; id: string }
    | {
          kind: "layout";
          slot: SlotName;
          id: string;
          action: "show" | "hide" | "earlier" | "later";
      }
);
```

Since 1.0.0 · Experimental

A change of the app for `host.applyCustomization`. `summary` says what changes, in a few words. An extension `file` names a drop-in or a shipped module with a [draft](../customize.md#edit-a-shipped-module). For an extension apply, `id: "view:<local-id>"` requests a [one-time view check](../customize.md#check-one-view). Only for an edit of a shipped module, `action` can go back one revision (`undo`) or to the installed version (`original`).

### `CleanupOutcome`

```ts
interface CleanupOutcome {
    readonly id: number;
    readonly done: boolean;
    readonly why?: string;
    readonly bytes?: number;
}
```

Since 1.0.0 · Experimental

What became of one session in a cleanup. `why`: the reason when it was not done.

### `Release`

```ts
interface Release {
    readonly tag: string;
    readonly version: string;
    readonly name: string;
    readonly notes?: string;
    readonly url?: string;
    readonly publishedAt?: string;
    readonly beta?: boolean;
    readonly warning: boolean;
    readonly unread?: boolean;
}
```

Since 1.0.0 · Experimental

A release of Pi Pocket.

- `notes`: markdown. Undefined when only the tag was found.
- `warning`: the notes have a warning.
- `unread`: the notes could not be read: there can be a warning in them.

### `UpdateStatus`

```ts
interface UpdateStatus {
    readonly version: string;
    readonly installKind: "git" | "npm-global" | "npm-local" | "npx" | "unknown";
    readonly latest?: Release;
    readonly checkedAt?: number;
    readonly error?: string;
    readonly available: boolean;
    readonly blockers: readonly string[];
    readonly cautions: readonly string[];
    readonly busy: number;
    readonly step?: string;
    readonly last?: { readonly ok: boolean; readonly toVersion: string; readonly message: string };
    readonly rollback: boolean;
}
```

Since 1.0.0 · Experimental

How this copy stands against the newest release.

- `error`: why the last look failed.
- `available`: there is a newer release than this one.
- `blockers`: what stops an update now, in words for the owner.
- `cautions`: what to know before an update.
- `busy`: sessions that Pi works in now.
- `step`: the step of an update at work.
- `last`: the last update, and whether it worked.
- `rollback`: the launcher can go back when the new version does not start.

## Depth features

These members are there only while their depth feature is on. The features `recordsV2`, `agentFacets` and `universalKnots` are on by default. `ownedStores` and `depBuilder` are on by default on macOS and Linux, and off on Windows. The owner can turn each one off or on (`experimental.depth` in `config.json`, or a `PI_POCKET_DEPTH_*` variable), then restart. With the feature off, the host has no such member: check that it is there before you call it. They are experimental and can change in any release. Their types are in `pi-pocket/api/owned-store`, `pi-pocket/api/agent-facet`, `pi-pocket/api/knots`, and `pi-pocket/api/dep-builder`.

### `loadNativeAddon`

```ts
loadNativeAddon?<T = unknown>(web: Web, addonName: string): T;
```

Since 1.0.0 · Deprecated: use [`web.native`](web.md#native). It stays a working alias.

Loads a prebuilt native addon of the module that `web` belongs to, after it checks the addon against the module's build receipt. Feature `depBuilder`.

`addonName` is a key of `piPocket.build.nativeAddons`. The addon must be the exact file of the build the owner approved: a changed byte refuses it. Node cannot unload an addon: after an update or an Undo that changes it, the server still holds the old one, and Pi Pocket says that a restart is required.

### `buildExtension`

```ts
buildExtension?(spec: string, action: "install" | "update" | undefined, call: ToolCallRef, context: Context): Promise<string>;
```

Since 1.0.0 · Experimental

Asks the owner to build one extension on this machine: `spec` is `<name>[@<version>]` or `git+https://<host>/<path>[#<ref>]`. Where an OS network sandbox exists, 1 card shows the lockfile and the built files together. Elsewhere, the owner approves the lockfile, then the built files (one card when an approved lockfile builds the same bytes again). Without `action`, it follows what is installed. After a build update, the notice shows **Undo**. It works offline. Feature `depBuilder`.

The build bundles the package's own dependencies. Server code keeps `pi-pocket/store`, `pi-pocket/api/*`, and a library that Pi Pocket supplies and the package does not have, as imports: they resolve from Pi Pocket when the module loads. Another `pi-pocket` path is refused. As for an npm release, the card of the built files shows the owned store that the server code declares, and the store must match it when the module loads. The receipt and the card hash every file that ships, the package's own files too. A build that does not go live is not approved: the same lockfile asks for both cards again.

The build runs offline in an OS sandbox on macOS, and on Linux with user namespaces. On Windows, and on Linux without them, it has only a scrubbed environment, and the card says so. Windows also holds the build in no Job object: the OS does not limit its file access or its memory (only the Node worker has a heap limit), and at the time limit or Stop, the bundler process ends only when it loses its pipe to the worker.

### `knots`

```ts
readonly knots?: KnotsApi;
```

Since 1.0.0 · Experimental

Knots, checked against the live role of the request or tool call. Feature `universalKnots`.

## Host boundary

The server passes one public host contract to every module. There is no additional host for bundled code. The host does not give a module raw approval, session administration or recovery services. Use the [public server imports](types.md#server-imports) and the checked operations above. An installed module is still trusted server code, not a sandbox.

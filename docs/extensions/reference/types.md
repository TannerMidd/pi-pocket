# Types for your editor

[types/pocket.d.ts](../../../types/pocket.d.ts) has the types of Pi Pocket's public extension API. With it, your editor completes names and finds mistakes, and Pi reads the exact shapes. The reference pages give the same members in words.

## Get the types

Use one of these:

1. **`_pocket.d.ts` in the drop-in folder.** Pi Pocket makes this link to its types file each time that it starts. Its leading `_` keeps it from loading as a module. The same import then works on all machines. If you point the link at another readable file, such as your own checkout's types, Pi Pocket leaves it as it is. A file of your own with this name also stays.
2. **The path in Pi Pocket's folder:** `/path/to/pi-pocket/types/pocket.d.ts`.
3. **[Download `pocket.d.ts`](https://tannermidd.github.io/pi-pocket/docs/pocket.d.ts)** from the documentation site. It is for the latest release.

Where Pi Pocket cannot make links (on Windows, or when the system refuses them), `_pocket.d.ts` is a copy of the types file instead. Its first line says so, and Pi Pocket refreshes it at each start when the types change. Do not edit it.

## Server imports

Since 0.38.0 · Experimental

The running package makes the same server imports available in the drop-in folder and in the app's own modules. Use `import type { Host, Web } from "pi-pocket"`. The local `_pocket.d.ts` import below still works. For server utilities, use a package name without a file ending, never an absolute path or the server's private files:

```typescript
import type { Host, Web } from "pi-pocket";
import { snippet } from "pi-pocket/api/fence";

export default function setup(host: Host, web: Web) {
    web.provide({ version: snippet(host.pocketVersion) }, { capability: "version-label" });
}
```

The shared helpers are:

- `pi-pocket/api/fence`: `defang`, `attribute`, `quoted`, `snippet`, and `clip` format untrusted text. For ordinary quoting and fences you can also use [`host.text`](host.md#text).
- `pi-pocket/api/errors`: `describe` turns a caught error into text. Use `web.error` for an error safe to show to a route's caller.
- `pi-pocket/api/paths`: `expandHome`, `homePath`, `displayPath`, `workspaceScheme`, and `openNoFollow(root, path)`. The last opens a regular local file for reading under a root **you have already authorized**. It rejects a link at the last component and paths outside the real root. Close the returned file handle in `finally`. It is not a grant of access, or an environment for remote workspaces.
- `pi-pocket/api/secrets`: `isEnvFile` checks a file name and `secretKinds` identifies common credential patterns without returning matches. Neither gives access to stored secrets or detects every secret.
- `pi-pocket/api/classify`: classifier selection, length limits and deadlines. `pi-pocket/api/classifier-activity` tracks aggregate status and bounded verdicts for calls through the same host classifier, even across a reload. It does not give a module the provider's credentials or another module's raw answers.
- `pi-pocket/api/model-facts` formats model facts. `pi-pocket/api/onnx-runtime` gives the compatible version and platform checks, not an installer.
- `pi-pocket/api/tool-schema`: `literal` and `record` for tool schemas. `pi-pocket/api/when` parses and describes dates and repeat windows without scheduling work. `pi-pocket/api/approvals` gives types for [tool reviews](host.md#approvals). Its `guardTool(host)` returns a `ToolTask` `beforeTool` handler that checks the call with `host.guard.judge` and requests any required review.

Use the [service registry](web.md#provide) for optional peers, not imports of another module. On an older server that lacks a required package export, import fails before setup. Set a minimum Pi Pocket release in a gallery entry. Browser modules use the browser API, not these server imports.

## Import the types

Use `import type`. Node removes it, so the import has no effect when the module runs:

```typescript
import type { Host, Web } from "./_pocket.d.ts";

export default function setup(host: Host, web: Web) {
    web.route("GET", "status", () => ({ folder: host.dataDir }));
}
```

Do not write `import { type Host }`. The gallery's check reads that form as an import that runs, and it refuses a drop-in that imports a file that is not its own.

A browser module is JavaScript. Give the types in JSDoc:

```javascript
/** @param {import("./_pocket.d.ts").Pocket} pocket */
export default function setup(pocket) {
    pocket.rail({ id: "usage", title: "Usage", icon: "pulse", run: () => {} });
}
```

From a browser module in a folder, the path is `../_pocket.d.ts`.

The types file imports types from Pi Durable, Pi AI, and Preact by package name. The drop-in folder's `tsconfig.json` gives them, also where the system refuses links: Pi Pocket writes it at each start, and its `paths` lead each of Pi Pocket's packages to its types. Its first line says that Pi Pocket made it, and Pi Pocket refreshes it when its folders change. Do not edit it. To use your own settings, replace it with a file of your own, without that first line: Pi Pocket then leaves it as it is. Where links work, the drop-in folder's `node_modules` link to Pi Pocket's packages gives the types to tools that do not read `tsconfig.json`.

`tsc` skips `<name>.js` when there is a `<name>.ts`. To check both with `tsc`, put the browser module in the folder `<name>/`. An editor checks each file that you open.

## What the types file has

- [`Host`](host.md) and the types that it uses: `SafeText`, `LinkedSessions`, and `LinkedSession`.
- [`Web`](web.md) and the types that it uses: `WebAccess`, `WebMethod`, `WebHandler`, and `WebRequest`.
- [`Command`, `CommandContext`, and `CommandResult`](command-context.md).
- [`Pocket`](pocket.md) and the types that it uses: `BrowserModule`, `Action`, the objects that you give (`RailSpec`, `MenuSpec`, `LauncherSpec`, `PageSpec`, `SheetSpec`, `ToolCallSpec`, `CallSummary`), `Added`, `PageProps`, `SheetProps`, and the props of the pieces.
- `Module`, `ToolOptions`, `Person`, `Role`, and `NoticeLevel`, on this page.
- Since 0.22.0, experimental: `PublicPageHandler`, `PublicPageRequest`, `PublicPageAnswer`, `PublicLinks`, `PublicLinkRequest`, and `PublicLinkInfo` ([Public pages](../public-pages.md)); `AskRequest`, `AskField`, `AskAnswer`, `HiddenValue`, `CommandRun`, `CommandEnvProvider`, `BrowserPageHandle`, `BrowserControl`, and `BrowserTarget` ([People's values](../people-values.md)); `AppEvents`, `AppEventName`, `SettingField`, and `SettingValue` ([Events, services, and settings](../services-settings.md)).

Both drop-ins and bundled modules use this host. The types file does not include Pi Durable's own API: import `defineExtension`, `defineTool`, and the rest from `@earendil-works/pi-durable`.

Each member has `@since`, and `@experimental` when it applies. [API versions](api-versions.md) tells you what these mean.

## The module

### `Module`

```ts
interface Module {
    default(host: Host, web: Web): Extension | readonly Extension[] | void | Promise<…>;
    pocketApi?: number;
    pip?: boolean;
}
```

Since 0.1.0 · Stable

A module: one `.ts` file that default-exports a setup function. [Modules, loading, and errors](../modules.md) tells you how Pi Pocket loads it.

### `default`

```ts
default(host: Host, web: Web): Extension | readonly Extension[] | void | Promise<Extension | readonly Extension[] | void>;
```

Since 0.1.0 · Stable

Sets up the module. It gets the [host](host.md) and [`web`](web.md). It returns the module's extensions: one, a list, or nothing when the module only adds to the app. It can be async. Pi Pocket 0.14.0 added `web`, async setup, and modules that return nothing.

### `pocketApi`

```ts
pocketApi?: number;
```

Since 0.14.0 · Stable

The version of the extension API that the module needs. A Pi Pocket with an older version does not set up the module. See [API versions](api-versions.md#pocketapi).

### `pip`

```ts
pip?: boolean;
```

Since 0.33.0 · Experimental

`true`: the module's extensions also go to PiP's conversation, after PiP's own, while the module is on. Pi Pocket does not load a module whose `pip` is not a boolean, or that sends PiP an extension with an `afterRun` hook. An older Pi Pocket ignores it. See [Extensions for PiP](../modules.md#extensions-for-pip).

## Tool options

### `ToolOptions`

```ts
interface ToolOptions {
    readonly subagents?: "always";
    readonly codemode?: "durable";
}
```

Since 0.29.0 · Experimental

Pi Pocket's options on a tool definition, beside Pi Durable's own. Add them with `Object.assign` after `defineTool` ([Tools](../tools.md#tools-for-every-subagent)).

- `subagents: "always"`: give the tool to every subagent whose extensions include it, when the session enables it, even when its `tools` list leaves it out. It is added once. A deferred tool is offered at once with a tool list; a tool that only scripts call brings codemode. Without a list, or on send, nothing changes. It does not add its extension. The tool's prompt and spawn result do not mention the marker or the tools it adds.

- `codemode: "durable"` (since 0.38.0): [run script calls in their own Durable tasks](../tools.md#persisted-script-calls). Use this when a checked action needs a persisted tool invocation. It does not add a tool to the session or grant permission.

Older Pi Pocket ignores these fields. The API version stays 2: these are additions, not a break.

## Shared types

### `Person`

```ts
interface Person {
    readonly id: string;
    readonly name: string;
    readonly role: Role;
}
```

Since 0.14.0 · Stable

A person: the person who sent a request (`request.user`), who ran a command (`ctx.user`), or who uses a tab (`pocket.me()`).

- `id`: the person's id. `web.send(event, data, { to: id })` sends to this person's tabs.
- `name`: the person's name, as the app shows it.
- `role`: the person's role.

### `Role`

```ts
type Role = "owner" | "guest" | "viewer";
```

Since 0.14.0 · Stable

A person's role. The [Glossary](glossary.md#owner) tells what each role can do.

### `NoticeLevel`

```ts
type NoticeLevel = "info" | "warning" | "error";
```

Since 0.1.0 · Stable

How important a notice is.

## How Pi Pocket keeps the types correct

Pi Pocket's checks fail when the types file and its code do not agree:

- In `npm run check`, `test/public-types.ts` compares the real host, `web`, and command context with the public types, in both directions. It also fails for a host member missing from the types file.
- In `npm run check`, `test/types-file.ts` checks the types file itself.
- In `npm test`, `test/extension-ui.test.ts` compares the members of the real `pocket` with `Pocket`.

A change that adds a member also adds it to the types file, with `@since`, and to its reference page.

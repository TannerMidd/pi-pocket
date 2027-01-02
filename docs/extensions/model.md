# The author's model

An app on Pi Pocket uses 8 core concepts. A first app needs no other. 5 advanced concepts are for special cases. [Build an app](build-an-app.md) uses all 8 in 1 example.

Pi Pocket keeps the safety of each app: the owner approves new code before it runs, **Undo** takes a change back, and the host keeps approvals, Stop, sign-in and recovery. An agent acts with the lowest role of the people who see its session.

## The 8 core concepts

### 1. Module

A module is 1 folder in the drop-in folder, with up to 3 entries and 1 manifest:

| Entry              | Runs                                                    | With the rights of |
| ------------------ | ------------------------------------------------------- | ------------------ |
| `name.ts`          | once, in the server                                     | the owner          |
| `name/index.js`    | in each browser tab that loads it                       | that tab's person  |
| `name/agent.ts`    | in each session's agent process                         | that session's Pi  |
| `name/pocket.json` | nothing: the manifest says what the module is and needs | —                  |

A drop-in, an npm package, a git build and a built-in module have this same shape. An npm package keeps the manifest in `package.json` as `piPocket`. `pi-pocket plugin new name` writes a module with a manifest; `pi-pocket plugin check name` prints the manifest of a module, also one that the host derives for a module with none.

### 2. App

An app is 1 or more modules that the owner turns on, updates, turns off and undoes as 1 change. The manifest's `app` name proposes the members on the first card. The host then gives the app a key (`name#hash`), bound to the source of each member. A module that only says the same `app` name does not join: a new member always needs a card.

An app has a **look**: the views, the layout preset and the theme that it offers. The look is a separate choice.

### 3. Change

A change is the only way that new code goes live:

1. Pi writes a draft.
2. The owner taps 1 card. The card says what runs, where, with which powers and which data.
3. The tab that tapped runs a trial of those exact files.
4. The change goes live. **Undo** in the notice takes it back. When the change migrated a table, Undo also puts the store back to its snapshot, and rows saved since then are lost: it asks with a card first.

A new version's code can run within the powers that the owner approved: with "Let Pi update this app" on, an edit or a save loads, is tried, and goes live with no card. Wider powers wait for the card. Before the import, the host compares the manifest with the approved one. Before it publishes the loaded version, it compares what the version registered (routes and their access, a public page, tools, commands, services, the agent entry's services and subagents, the browser part's access, the store quota) with the approved version. Until the card, no wider registration has an effect: no new route answers, and no new page, tool or service shows. The version before keeps running. The approved baseline is what the owner approved last: the trace of the files that its load really imported (each by its real path, with its link target and its bytes, in the module's folder or outside it), its powers and its reach, written in 1 step once it is live. Before the import, the host reads the module's own code files and the traced files: a change to one of them is a change of the module. During the import, each file that the load imports, with any extension and in any format (`import`, `import()`, `require`, an absolute path, a `#subpath`), must be one that the check read, with the same bytes and the same link target. Only Pi Pocket's own install and Node's built-ins are not checked. A new file of the module may join while a version whose saves go live with no card loads; a new file from outside the module asks the owner (turn the module on again); once a version is live, a file that its check did not read never loads, except a package file: a file that Node finds from a package name (`require("lodash")`) in the `node_modules` lookup of the importing file, also in the module's own folder, inside that package's folder, and the files that it imports inside that folder. When a running version first loads one late (a `require` inside a function), it is accepted, and joins its record; after that, a change of its bytes is checked as any other. A path into a folder named `node_modules` is no package file: it asks. Each approval (off and on, a card) starts a new record: it keeps only what that load checked. Files saved while a version loads are a new save, with a check of their own. JSON, logs and data that no code imports are not checked. A module that writes a JSON file and then imports it is refused: read data files with `fs`, do not import them. After its import, a load reads its manifest from what the check read, never from the disk. A drop-in with no baseline needs a card, also at a start: at the first start of beta 5, each drop-in that is on asks once. Paths compare by real path, case-folded where the volume folds case (macOS and Windows): 2 names that differ only in case are 1 file. A shared helper (`_*`) that the module's code names counts as its own code, also for a late `import()`. An own `.json` that the module imports with `import` loads again with each version. CommonJS, and JSON or `.mjs` loaded with `require`, load 1 time for each process: when such a file changes, the next load asks for a restart of Pi Pocket, and the version before keeps running. The approval also keeps the bytes of the module's own JSON as its check read them: a later `import()` of those bytes loads; changed bytes load only when "Let Pi update this app" is on, and else wait for the owner. A changed file outside the module that Node keeps from an earlier load asks for a restart of Pi Pocket, and the version before stays. A rollback of an app puts back code and `pocket.json` only: it never deletes or replaces the module's data.

**Known limit:** package bytes are trusted on their first load: a package file that a running version first loads late is not shown on a card. **Known limit:** a worker (`new Worker(file)`) and a child process (`child_process`) run their files outside the load, so the host does not check those files. With "Let Pi update this app" off, a changed worker file runs at the next `new Worker`, and a worker file outside the folder is never held. Keep worker code small, in the module's folder, and review it on the card. Every card decision compares with that baseline, never with the files on disk. When a card could not know what a version reaches (a route that it opens to viewers, say), the tap approves nothing more, and the next card names it.

**Turn on** also applies the app's look in that tab; **Turn on without this look** keeps the person's own choices. If 1 member fails its trial, the whole app goes back. A machine build with no OS network sandbox (Windows, and Linux without user namespaces) needs a second card for the built files.

### 4. Tools and prompt

Tools, prompt sections and hooks are as in Pi Durable ([Tools](tools.md), [Prompt sections](prompt-sections.md), [Hooks](hooks.md)). Put them in the server entry or in the agent entry; the shape is the same. The manifest lists the agent entry's tools (`agent.tools`): they are the module's own tools, also in the browser's `pocket.toolCall`. A hook in the agent entry can only narrow, never widen.

### 5. Data

`web.data.table(name)` gives a table: rows, indexes, queries, live watches and transactions. The schema is in the manifest:

```json
"data": { "tables": { "notes": { "version": 1,
    "fields": { "id": "str", "title": "str", "done": "bool", "at": "int" },
    "indexes": { "recent": ["at"] } } } }
```

The host picks the storage for each table once, at the first sight of its name, and pins it for the table's life (`data-tiers.json` in the data folder). A schema changes only in additive steps: a higher `version` with new optional fields or indexes. Other changes are refused: there are no migrations yet. It keeps snapshots, quotas and recovery. You need not know which storage it is, but the choice has 2 effects: a table with `share: "rows"`, a `ref` field or `live: "deltas"` gets row grants, references and row deltas; every other table is large and fast, and a watch hears only that it changed.

Agents and browsers read only what the manifest declares (`agent.reads`, `browser.reads`): the tables, the fields, and for an agent the tools that may read. A table with no row grants and no knot rule has no audience check, so the host lets an agent read it only when the owner alone sees the session, and a browser only in the owner's tabs. For reads that other people share, declare `share: "rows"` or a knot rule, or serve the rows from your own route.

`web.data.transaction(request, writes)` writes several tables in 1 step, for a live request or tool call. A route with `access: "view"` reads and never writes: a write there answers 403, so give a route that writes `steer` access or the owner's default. `web.data.job(key, writes)` is for work with no request: a runner or a timer. A job writes only tables with no row grants and no `ref`, and for knots only their summaries; its `tx.get` and `tx.query` read those tables with no request (a query only on an index). A used `key` answers its first result and never writes twice.

No table call waits while the module loads: it rejects at once. Use `web.data.onReady(fn)` for work that must wait until the module is live.

### 6. Knots

A knot is a shared object with an owner, a place, roles, a summary, links and actions ([Knots](knots.md)). Declare a knot type with `web.defineKnotType`. The host keeps the envelope, checks the caller's role on each read, applies the lowest-role rule to agents, and draws an inspector for a knot that your screens do not show. The module keeps the knot's other data in its own tables. A server keeps at most 100,000 knots ([Limits](knots.md#limits)).

An action shows in the inspector only with `inspector: true`. An action with `danger: "…"` asks the person with that text before it runs.

### 7. Places

`pocket.contribute(target, spec)` adds, wraps or replaces a named place in the app ([UI extension points](ui-points.md)). Each person chooses what replaces a place. The host's surfaces stay the host's: decisions (approvals, questions, Stop), the account and sign-in.

### 8. Services

`web.provide` and `web.use`: modules call each other by name or by `cap:<name>`, in the server, in the browser (`pocket.provide`, `pocket.use`) and in the agent entry (`ctx.use`). See [Points and services](points.md).

## Advanced

A first app needs none of these. The reference explains each one.

- **Jobs.** Background work with no request, such as a runner or a queue. It writes with `web.data.job`, and uses Durable tasks and memos where it must survive a restart.
- **Routes and RPC.** `web.route`, `web.agentRpc` and `ctx.serverCall`, for custom access rules and for all writes from an agent ([Routes](routes.md)).
- **Live hubs.** `liveHub` and `publish` on a knot type, for presence and events.
- **Native code.** `build.native` in the manifest, with sidecar `libraries`, and `web.native(name)`.
- **Host controls.** `core:controls` inside protected controls, and where a whole-window view places the decisions surface.

Plumbing, not concepts: `web.send`, `web.settings`, `web.preferences` and `pocket.api`. Commands, `@` sources, file viewers, action keys, turn notes, the inbox, relay connectors, workspace providers and themes are in the reference for special cases.

## What stays from beta 4

Modules with API 1 and 2 load as before, also with no manifest. The manifest's `api` (3 for the beta 5 model) is the version of the manifest, not of the extension API. The extension API stays 2: `pocketApi` goes up only when a change breaks modules, and beta 5 only adds. A module with a manifest of `api: 3` exports `pocketApi = 2`, or none. `web.records`, `web.store`, `withDurable`, `web.agentFacet`, `ctx.serviceCall` and `host.loadNativeAddon` still work in beta 5, marked deprecated. Beta 6 removes them: new code uses `web.data`, the manifest's `agent` block, `ctx.use` and `web.native`. Stored data keeps its shape. Each drop-in that is on asks the owner once at the first beta 5 start.

# web

`web` is the second argument of a module's default export. With it, a module adds to the app what a tool cannot: routes on the server, a browser module, commands for the message box, and how its own inputs show. [Adding to the app](../app.md) tells you how the parts work together.

Register routes, the browser module, commands, and presentations while the module loads. After that, these calls throw. What you register goes when this version of the module goes: an edit replaces it, or the owner turns the module off.

The types are `Web` and the types that it uses, in [types/pocket.d.ts](../../../types/pocket.d.ts).

## About the module

### `api`

```ts
readonly api: number;
```

Since 0.14.0 · Stable

The version of the extension API. [API versions](api-versions.md) tells you when it changes.

### `module`

```ts
readonly module: string;
```

Since 0.14.0 · Stable

The module's name: the name of its file without `.ts`. The routes of `server-status.ts` are under `/api/x/server-status/`.

## Registering

### `route`

```ts
route(method: WebMethod, path: string, handle: WebHandler, options?: { access?: WebAccess }): void;
```

Since 0.14.0 · Stable

Adds a route at `/api/x/<module>/<path>`. `handle` answers its requests.

- `method` is a [`WebMethod`](#webmethod).
- `path` is relative to the module's routes: `"status"`, or `"items/:id"`. A part written `:name` matches any one part of the address. [Names](names.md#routes) gives the characters that a part can have.
- When paths overlap, the most specific path answers, whatever the order of registration. From the left, a fixed part comes before a `:name` part: `items/new` comes before `items/:id`.
- `access` says who can use the route. The default is `"owner"`. See [`WebAccess`](#webaccess).
- A method and a path of the same shape can have only one route.

[Routes](../routes.md) tells you about the checks that come before a handler, errors, and what to check in a handler.

### `conversationRoute`

```ts
conversationRoute(
    method: WebMethod,
    path: string,
    handle: (request: ConversationWebRequest) => unknown,
    options: { conversation: string; access?: WebAccess },
): void;
```

Since 0.16.0 · Stable

Register a route with an authorized conversation binding. `conversation` names a required path parameter, without `:`: for `"runs/:source"`, use `{ conversation: "source" }`. Registration refuses a name not in the path. All ordinary route access and header checks still apply; session-only invitees cannot use it. Before the handler runs, GET requires seeing the actual source; other methods also require steering and the turn. Missing, invalid, private PiP, or inaccessible sources never reach the handler. Check `typeof web.conversationRoute === "function"` on older servers.

### `records`

```ts
records<const T extends readonly RecordVersion[] | RecordOptions>(name: string, versions: T): ConversationRecords<RecordFields<T>>;
```

Since 1.0.0 · Deprecated: use [`data`](#data). It stays a working alias over the same engine.

Declare a [versioned collection](../records.md) while a drop-in loads. Keep the module name, set name, scope, grants mode and each version. Supply every schema from 1, oldest first. The array form uses conversation scope and the module's own routes. Multiple collections and the options form need Pi Pocket 1.0.0-beta.3 or later.

### `saveRecords`

```ts
saveRecords(request: WebRequest | ToolCallRef, batch: RecordBatch): Promise<Record<string, RecordSnapshot>>;
```

Since 1.0.0 · Deprecated: use `data.transaction`. It stays a working alias.

Save [linked collections together](../records.md#link-collections-and-save-together). Key the input and the returned snapshots by collection name. One original live request or tool call, one scope, one transaction. The same access, grant and revision checks apply as for `save`. Every reference must resolve in the final state. A failure commits nothing and sends no change events.

### `RecordBatch`

Since 1.0.0 · Experimental

- One to four distinct names declared with `web.records`, each mapped to `{ revision, changes }` as for `save`. Since 1.0.0 · Experimental: one to eight while the depth feature `recordsV2` is on ([limits](limits.md#versioned-records)).
- For an [explicit rewrite](../records.md#compute-a-migration), give exactly one change for that collection: `{ rewrite: rows }` with all existing ids and complete new fields, or `{ rewriteStaged: token }` with a complete [paged rewrite](../records.md#stage-a-large-rewrite-in-pages) and its matching `revision`.
- Only here, `{ add: fields, as: "label" }` names a new row for this batch. In a reference field, `"@label"` resolves to its permanent id. The order does not matter. Aliases must be unique across the batch.

### `RecordField`

Since 1.0.0 · Experimental

- `"string"`, `"number"`, `"boolean"`: required scalars. To allow omission, use e.g. `{ type: "string", optional: true }`.
- `{ enum: ["open", "closed"] }`: one of the declared strings.
- `{ ref: "projects" }`: a row id in the named managed collection in this module and scope. Not a lookup or permission grant.
- An enum or reference can also have `optional: true`. Omit the key, not `null` or `undefined`. Replacement clears omitted optional fields in the writer's schema. Adoption bridges accept only required scalars.

### `RecordFields`

Since 1.0.0 · Experimental

`RecordFields<typeof options>` infers the fields of the last literal version when `typed: true`. This includes optional keys and enum choices. Dynamic histories and untyped lists keep `Record<string, string | boolean | number>`. References are string ids checked against the target collection on save.

### `RecordQuery`

Since 1.0.0 · Experimental

- `id`: one row by permanent id. An invisible or missing id gives no matches.
- `where`: all named fields must match. Give a scalar for equality, `{ in: [...] }` (up to 32), `{ ne: value }`, `{ exists: boolean }`, or bounds (`gt` or `gte`, `lt` or `lte`). Only `exists: false` matches an omitted field.
- `orderBy`: array of distinct field names. `direction`: `"asc"` (default) or `"desc"`. Ties use the id. Without explicit order, the best matching index sets the order, otherwise id. Strings compare by UTF-16, absent before present in ascending order.
- `join: { via, where?, orderBy? }`: inner join through the reference field `via`. The other options apply to the linked collection. Partner order comes first.
- `count: true`: total matches. `aggregate`: map of up to 16 aliases to `{ op: "sum" | "avg" | "min" | "max", field }` for numeric fields. Missing values do not contribute. An empty sum is zero; the other empty results are `null`.
- `groupBy`: one field. Return groups in first-match order instead of individual rows. Counts and aggregates cover **all** matches, before paging.
- `limit`: 1–1,000 rows or groups (default 100). `after`: pass `next` for the same query, including the same limit. Re-read from the start on 409.

### `RecordQueryResult`

Since 1.0.0 · Experimental

- `rows`: copies of visible rows; after a join each has `linked`, a copy of its partner.
- `revision` and, for joins, `linkedRevision`: visible collection revisions for the same caller and source. `next` is present only for a further page.
- `count` when requested, grouped or aggregated. `aggregate` gives the named results. `groups` when grouped: `{ key, count, aggregate, linked? }` per group. An absent key is `null`. Grouping by the join reference includes its partner.
- `plan`: index name (or `$id`), `probes` (binary search steps and key lookups), `examined` (authorized candidates visited), `sorted` (matches sorted outside the index). Excludes cold document reads, projection and index construction. [Query example](../records.md#query-a-table).

### `RecordOptions`

Since 1.0.0 · Experimental

- `versions`: the complete array of `RecordVersion` declarations.
- `typed: true`: opt into `RecordFields` inference for reads, saves and queries. Does not affect storage.
- `scope`: `"conversation"` (default) or `"app"` (one list for the server).
- `grants`: `true` for [owner-managed row grants](../records.md#share-individual-rows), otherwise off.
- `services`: `"read"` to let any live consumer module read through this module's `web.provide` service without naming consumers, or a map of up to 32 exact **consumer module** names to `"read"` or `"edit"`. Use the original live route request. Without row grants, the consumer needs an owner-only route.
- `tools`: map of this module's tool names to `"read"` or `"edit"`. Pass the actual `api` in `execute`. Without row grants, a private owner session is required. See [tools and session audiences](../records.md#use-records-in-a-tool).
- Both default to no access. Neither grants a person any rights or grants access from a contract declaration alone.

### `adoptRecords`

```ts
adoptRecords<T extends { rows: { id: string }[] }>(
    name: string,
    primary: ConversationDocToken<T>,
    versions: readonly RecordVersion[],
): AdoptedRecords<T>;
```

Since 1.0.0 · Deprecated: use [`data`](#data). It stays for compatibility.

Instead of `records`, declare [a bridge to an existing list](../records.md#keep-an-existing-list). Check `typeof web.adoptRecords === "function"` first. `primary` is your original Pi Durable singleton token for `x.<module>.<name>`: version 1, conversation, latest, current, no migration. `versions` starts with exactly the existing scalar fields other than `id`. The first successful save binds this mode for the module. Unmodified pre-bridge code cannot load after that.

### `AdoptedRecords`

Since 1.0.0 · Experimental

- `read(request, primary)` returns `Promise<RecordSnapshot | { drift: string }>`. A drift token means the primary no longer matches the stored fields. It is not a revision for saving.
- `save(request, primary, revision, changes)` returns `Promise<RecordSnapshot>`. Use the [same changes](#conversationrecords) and the revision the person edited.
- `reconcile(request, primary, drift)` returns `Promise<RecordSnapshot>`. Only after explicit review of a changed primary. Retain the added fields by id, and fill in committed defaults for new ids. Missing prior ids or invalid data stop the operation.
- Each call requires the module's live `ConversationWebRequest`. Pass as `primary` the **exact result**, including `undefined`, of `await request.snapshot(token, request.conversation.id, request.context)` on that request with the declared token. Both writes require a non-GET `steer` or `owner` route and the turn. Do not nest these methods in a commit.

### `RecordVersion`

Since 1.0.0 · Experimental

- `version`: the next integer from 1.
- `fields`: the complete map of field names to [RecordField](#recordfield) declarations.
- `migrate` (after 1): a literal default for each new required field, and no others. Add a reference as optional; a fixed id cannot work in every scope.
- `ops` (after 1, managed only): a list of [RecordOp](#recordop) declarations **instead of** `migrate`.
- `rewrite: true` (after 1, managed only): instead of defaults or ops, require [author-computed rows](../records.md#compute-a-migration) and `earlier: "refuse"`.
- `indexes` (managed only): complete map of names to ordered lists of distinct fields. Omit to drop all indexes. For just an index change use `migrate: {}`.
- `large: true` (managed only): increase the [budgets](limits.md#versioned-records) starting with this version.
- `earlier` (after 1): `"project"` allows earlier code to edit its own fields through additions and renames; `"refuse"` requires this version or later once written.

### `RecordOp`

Since 1.0.0 · Experimental

- `{ add: name, default: value }` (omit `default` for optional fields), `{ rename: name, to: name }` or `{ drop: name }`.
- `{ convert: name }`: use the next required scalar type. A string source requires a typed `fallback`.
- `{ split: name, to: names, separator: string, fallback?: string }` or `{ join: names, to: name, separator: string }`.
- Only `add` and `rename` support `earlier: "project"`. See [operations and recovery](../records.md#change-a-schema). No callbacks.

### `sharing`

Since 1.0.0 · Experimental

`web.sharing.read(request)` and `web.sharing.change(request, revision, change)` manage the native session tree, using only a live route request from this module. Both return `Promise<RecordSharingView>`. The same methods on `list.sharing` use the declaring module's own tree for that scope. Use an owner-only route for owner operations. A manager can act on a `steer` route. Writes require a non-GET request. See [sharing trees](../records.md#sharing-trees).

### `RecordRole`

Since 1.0.0 · Experimental

`"read"`, `"edit"` or `"manage"` at a workspace or project. The host still checks the server role, session, request, turn and operation.

### `RecordPlaceSource`

Since 1.0.0 · Experimental

`{ kind: "place" | "group"; id: string; access: "read" | "edit" }`. The id must name a native People place or owner-managed group. `access` caps an existing place role, or gives that role to members of the group. It cannot delegate Manage.

### `RecordSharingChange`

Since 1.0.0 · Experimental

A single closed command. Use `create`, `rename`, `move`, `inherit`, `remove`, `grant`, `candidate`, `member`, `roster` or `session`. Only the owner can use `{ bind: placeId, source: RecordPlaceSource | null }` on a module's app tree or `{ limit: placeId, user, access: "edit" | "read" | "none" | null }` on any place. `null` clears that binding, limit or direct grant. Never send a caller id. See [command examples and limits](../records.md#sharing-trees).

### `RecordSharingView`

Since 1.0.0 · Experimental

- `revision`: pass back the version reviewed. It is not a row revision.
- `owner`: whether this request can use the owner controls.
- `places`, `groups`: visible workspaces, projects and groups, with `controls` or `members` only where permitted. A place's `role` is the caller's role. The owner's `effective` rows show the strongest access and a source.
- `native`: only for the owner on a module's app tree. `places` and `groups` give eligible sources as `{ id, name }`. Only the owner sees `controls.source` and the active `controls.limits` keyed by account id.
- `recipients`: eligible people for this request. Only the owner sees the full directory.
- `sessions`: only for an app tree and only for the owner. The session ids with explicit rules, their `place` (or `"private"`), `direct` full-account grants and `effective` readers. `otherSessions` lists ids already bound to other trees. Session-only invites remain separate.
- `record`: the owner's report for `list.sharing.read(request, rowId)`, with the record's `id`, optional `place`, direct `groups` and `effective` readers.

### `RecordRecipient`

Since 1.0.0 · Experimental

- `id`: eligible full account id for `{ grant: rowId, user: id, access }`.
- `name`: that account's display name.

### `RecordSnapshot`

Since 1.0.0 · Experimental

- `rows`: copies of the visible `{ id, fields }` in this version's schema. Only the declaring module's owner-only routes also get the `grants` map on each protected row and its optional `groups` map. In the declaring module a visible parent can supply a `place` id.
- `revision`: opaque string. Save with the revision you edited, not one you fetch at save time.

### `ConversationRecords`

Since 1.0.0 · Experimental

- `read(request)` returns `Promise<RecordSnapshot>` without changing storage.
- `query(request, options?)` returns `Promise<RecordQueryResult>` for a [RecordQuery](#recordquery) with the same read checks as `read`, on both sides of a join.
- `prior(request)` gives the declaring owner's route the stored snapshot with its `version` when a rewrite is pending. Do not use as a fallback for a failed read.
- `rewritePage(request, { key, limit?, after?, restart? }, compute)` stages at most one [page of replacements](../records.md#stage-a-large-rewrite-in-pages). Use a stable `key` (1–64 ASCII letters, digits, `_` or `-`), 1–1,000 rows (`limit` defaults to 500), the previous `token` as `after` for checked continuation, or omit `after` to resume. `restart: true` replaces progress on a successful new page. `compute({ version, offset, rows })` returns `{ id, fields }[]` in input order or a promise for it. The result is a promise of `{ token, staged, total, ready, revision }`. Only a `ready` result can be committed with `saveRecords`.
- `discardRewrite(request, token)` abandons that exact staged generation. Returns `Promise<void>`. Staging, abandoning and publishing all require the declaring module's owner-only write route, never a service or tool.
- `save(request, revision, changes)` returns `Promise<RecordSnapshot>` after one atomic change. Supply an array of `{ add: fields }`, `{ replace: id, fields }` or `{ remove: id }`. Give all required fields each time. The host makes ids.
- `recipients(request)` returns `Promise<RecordRecipient[]>` for a protected (`grants: true`) collection on the declaring module's live owner-only route (bound conversation route for conversation scope; owner-only route for app scope). Lists only eligible non-owner full accounts (`{ id, name }`), excluding session-invite accounts, pending invites and, for conversation-scoped collections, users who cannot see the bound conversation. Non-owner routes, other modules and tools are refused.
- A protected collection also accepts `{ grant: id, user: accountId, access: "read" | "edit" | null }` (`null` revokes). Only the module's owner-only route can grant, move or add private protected rows. Use `{ grant: id, group, access }`, `{ place: id, parent }` or `{ add: fields, place }` for group and place sharing. A manager can add a row to a managed place through a declaring `steer` route. A reader cannot write. An editor can replace or remove that item.
- `sharing.read(request, rowId?)` and `sharing.change(request, revision, change)` use the module's scoped [sharing tree](#sharing), only from this module's own routes. Only an owner-only route can ask for a row report.
- Pass the original `ConversationWebRequest` (`WebRequest` also works for app scope) or a permitted tool's `api` (for `read`/`save`, not `recipients`). A route save needs a non-GET route with `"steer"` or `"owner"` access. Never nest a record operation inside a commit.

### `client`

```ts
client(entry: string, options?: { access?: WebAccess; transcript?: true; editor?: true; screens?: true }): void;
```

Since 0.14.0 · Stable

Sets the module's browser module. A module has one browser module at most. With a manifest (beta 5), the host starts the manifest's `browser.entry` at the end of the load, with its options, when the module did not call `client` itself: no call is needed.

- `entry` is the name of a file or folder immediately beside the module. It must not be a link. [Names](names.md#browser-modules) gives the characters that it can have.
- A `.js` or `.mjs` file is served alone.
- A folder must have an `index.js`, which loads first and can import the other files of the folder.
- `access` says whose tabs load it. The default is `"owner"`. See [`WebAccess`](#webaccess).
- `transcript: true` requests session history and live tools in the [conversation or tool card](../views.md#conversation-the-transcript). `editor: true` requests the unsent draft in the [editor](../views.md#composer-the-message-box). `screens: true` requests [replacement screen controllers](../screen-replacements.md), file names and review navigation. These are experimental on Web. Use literal options. State what the module reads. The person must choose that view in **Appearance → Layout** on this device after reading the disclosure. An imported layout, an automatic choice or an older selection does not grant access. Switching away revokes the selection. These checks protect the public API, not against hostile code in the same page or process.

[Browser modules](../browser-modules.md) tells you which files a folder serves, and when tabs load a new version.

### `command`

```ts
command(name: string, command: Command): void;
```

Since 0.14.0 · Stable

Adds the command `/name` to the message box, for the people who can run it. The command runs on the server, and it does not ask Pi.

- [Names](names.md#commands) gives the rules for `name`.
- [Command context](command-context.md) gives the fields of `command` and what its handler gets and returns.
- [Slash commands](../commands.md) tells you who can run a command, how a run is kept, and how a person stops it.

### `presentEntry`

```ts
presentEntry(spec: PresentEntry): void;
```

Since 0.28.0 · Experimental

Says how an input this module sends shows in the transcript, while the module is on. The model still reads the message in full. Nothing registered here is stored.

- `kind` is `x.<module>.<name>`: this module's name, then a name of letters, digits, `_` and `-`.
- `label` is one short line ([limits](limits.md#presentations)).
- `userPrefix`, when set, matches a user message that starts with it only when nobody wrote that message. A message a person sent stays theirs. It is a few characters at least, and cannot start with `[`: the app's own inputs nobody typed (subagent reports, linked sessions, schedules) do ([limits](limits.md#presentations)).
- A module registers a limited number of presentations ([limits](limits.md#presentations)). Two modules cannot share a kind, and no prefix can start another one.
- Turning the module off, or a load that fails, drops the registration. Open transcripts show the change at once, as do rows whose author becomes known.
- An input stored as the module's own kind cannot be sent again from its message sheet, and [`pocket.messages`](pocket.md#messages) leaves it out: it is not a person's message to Pi. A user message that `userPrefix` matched stays one.
- Each browser chooses how these inputs show: a person picks Show, Fold, or Hide in a row's message sheet, and a browser module can read or set that choice for its own kinds with [`pocket.entryPresentation`](pocket.md#entrypresentation).

The module puts a short `summary` string on the entry's data when it submits. The transcript shows `label`, or `label · summary` when that string is there. See [`PresentEntry`](#presententry).

### `surfaceComponent`

```ts
surfaceComponent(spec: SurfaceComponentSpec): void;
```

Since 0.31.0 · Experimental

Adds a component to surfaces, the cards that Pi shows with its `ui` tool, while the module is on. See [`SurfaceComponentSpec`](#surfacecomponentspec) and [Surfaces](../surfaces.md).

- `type` is `x.<module>.<Name>`: this module's name, then letters and digits. It cannot clash with a built-in type or another module's.
- The server checks every card that uses the type: the props against `props`, and a `bind` path against `bind`. A card that fails is refused, so Pi hears why.
- The component reads props and data, binds at most one value, and makes no new kinds of action. A card never carries code: the renderer is [`pocket.surfaceComponent`](pocket.md#surfacecomponent) in the module's own browser module.
- With the module off, or in a browser that does not load it (a person invited to one session), the card shows the component's `text`. A module registers 20 components at most. Turning the module off, or a load that fails, drops the registration.

### `publicPage`

```ts
publicPage(handle: PublicPageHandler): void;
```

Since 0.22.0 · Experimental

Draws the module's public pages: what anyone with one of its links sees at `/l/<token>`, with no sign-in. A module has one handler. Pi Pocket sends each page in a sandbox: no script, an opaque origin, and forms that post only to this server. See [`PublicPageHandler`](#publicpagehandler) and [Public pages](../public-pages.md).

### `links`

```ts
readonly links: PublicLinks;
```

Since 0.22.0 · Experimental

Makes, lists, and ends the module's public links. Unlike the registering calls, it works while the module runs: from a route, a tool, a timer, or the page handler. A version of the module that went makes, lists, and ends none. See [`PublicLinks`](#publiclinks).

### `provide`

```ts
provide(service: object, options?: { capability: string }): void;
```

Since 0.22.0 · Experimental

Offers other modules an object of this module's own: functions and values that they call with `web.use(module)`. A module provides one service, while it loads. When this version of the module goes (an edit, or the owner turns it off), its service goes too, and modules that listen with `onService` hear it. A service is what it says it is: it runs with the providing module's code, so check what other modules give it, as you check what a person gives a route. See [Extensions that work together](../services-settings.md#services).

An optional `capability` lets peers find a service independently of its file name. Use `web.provide(service, { capability: "formatter" })`, `web.use("cap:formatter")` and `web.onService("cap:formatter", refresh)`. The name has 1 to 64 lowercase letters, digits and hyphens, starting with a letter. The first successfully loaded provider keeps its place through edits. If it stops providing, the next live provider takes its place. Failed edits change nothing. A capability is not a grant, proof of identity, or permission to receive secrets or private data.

### `use`

```ts
use(module: string): unknown;
use<T>(module: string): T | undefined;
```

Since 0.22.0 · Experimental

The service that a module offers now, by the module's name, or `undefined` while that module is off, still loading, or offers none. Ask again each time that you need it, and do not keep it: a reload replaces it. As with `pocket.use<Table>("fruit-table")` in the browser, `web.use<Table>("fruit-table")` tells the editor what you expect. It does not check a live provider. Without a type argument the result is `unknown`. Check its shape before you call it, since another version of the module may offer another one.

### `onService`

```ts
onService(module: string, listener: () => void): () => void;
```

Since 0.22.0 · Experimental

Calls `listener` when a module's service comes, changes (the module loads again), or goes. It does not call for a service that is there when you start to listen: check `use` then too. Use it to show or hide what you add to the app that needs that service. It returns how to stop. It stops by itself when this version of your module goes.

### `settings`

```ts
settings(fields: readonly SettingField[], options?: { access?: WebAccess }): void;
```

Since 0.22.0 · Experimental

Declares the module's settings, while it loads. Core keeps the owner's values in `config.json`, shows them in Menu → Extensions under the module, and checks each value against its field before it keeps it. A mistake in `fields` throws, so the module does not load and the Extensions sheet says why. See [`SettingField`](#settingfield) and [Extensions that work together](../services-settings.md#settings).

`options.access` (experimental since 1.0.0) limits who reads the settings in the browser, and who hears that they changed: `"owner"`, `"steer"`, or `"view"`. The narrower of this and the `access` of [`client`](#client) holds. Without it, the people of `client` read them. Only the owner changes them.

### `preferences`

```ts
preferences(fields: readonly (SettingField & { secret?: false })[]): void;
```

Since 1.0.0 · Experimental

Declares a form of [personal preferences](../services-settings.md#personal-preferences) for this module's browser users. Call it once while loading, in a module that registers [`client`](#client). A bad field, a secret, a second declaration, or no browser module prevents the version from loading. On older servers check `typeof web.preferences === "function"`.

Each person the browser module's `access` lets in reads and saves only their own choices, on all their devices. Use [`pocket.preferences`](pocket.md#preferences) and [`pocket.onPreferences`](pocket.md#onpreferences) in the browser. These fields are separate from [`settings`](#settings); they do not affect `web.setting` or `web.onSettings`.

### `setting`

```ts
setting(name: string): SettingValue | undefined;
```

Since 0.22.0 · Experimental

A setting's value now: the owner's, or the field's default, or `undefined` when it has neither. A value that no longer fits the field, from an older version of the module, gives the default. A name the module did not declare throws. Read it when you need it: the owner can change it at any time.

### `onSettings`

```ts
onSettings(listener: () => void): () => void;
```

Since 0.22.0 · Experimental

Calls `listener` after the owner changes the module's settings. The module's tabs hear it too, with `pocket.onSettings`. It returns how to stop, and stops by itself when this version of the module goes.

## Sending and answering

### `send`

```ts
send(event: string, data?: unknown, options?: { to?: string }): void;
```

Since 0.14.0 · Stable

Sends an event to the browser module. There, `pocket.on(event, run)` gets it.

- `data` is a value that JSON can hold.
- Without `to`, the event goes to the tabs of all the people that the browser module's `access` lets in. With `to`, it goes only to the tabs of the person with that id.
- Send events only after the module has loaded, and only from a module that has a browser module. Other events go nowhere.
- `send` never throws, because modules call it mostly from timers. When it cannot send an event, it writes the reason to the server's log, one time for each kind of mistake in a version.

[Events](../events.md) tells you about the limits, and about tabs that fall behind.

### `error`

```ts
error(status: number, message: string): Error;
```

Since 0.14.0 · Stable

Makes an error for a route or a command handler to throw: `throw web.error(404, "No such item")`. The person who asked gets `status` and `message` as they are. `status` is from 400 to 599.

Do not put text in `message` that this person must not see. Any other error that a handler throws gives a status of 500, and only the owner sees its words.

### `onDispose`

```ts
onDispose(dispose: (reason: "reload" | "off" | "stop") => unknown): void;
```

Since 0.14.0 · Stable

Runs `dispose` when this version of the module goes: an edit replaces it, the owner turns it off, or the server stops. The reason is `"reload"` for a replacement or discarded load, `"off"` when turned off or removed, and `"stop"` when the server stops. Older servers give no reason. Stop timers and close connections there. `dispose` can return a promise. [Cleanups](../cleanups.md) tells you how long a stopping server waits for it.

## Depth features

These members are there only while their depth feature is on. The features `recordsV2`, `agentFacets` and `universalKnots` are on by default. `ownedStores` and `depBuilder` are on by default on macOS and Linux, and off on Windows. The owner can turn each one off or on (`experimental.depth` in `config.json`, or a `PI_POCKET_DEPTH_*` variable), then restart. With the feature off, `web` has no such member: check that it is there before you call it. They are experimental and can change in any release. Their types are in `pi-pocket/api/owned-store`, `pi-pocket/api/agent-facet`, `pi-pocket/api/knots`, and `pi-pocket/api/dep-builder`.

### `store`

```ts
store?<Q extends Record<string, OwnedQueryDef>>(spec: OwnedStoreSpec<Q>): OwnedStore<Q>;
```

Since 1.0.0 · Deprecated: use [`data`](#data), with the schema in the manifest. It stays a working alias.

Opens the module's own SQLite store, with tables and queries from `pi-pocket/store`. Feature `ownedStores`.

A drop-in opens only the store that its approval card showed. Before its code runs, Pi Pocket reads the declaration from the module's server files (`.ts`, `.mts`, `.cts`). It accepts a declaration with these parts:

- The call is `web.store({ ... })`, `web.store?.({ ... })`, or a call of a name set to `web.store`: `const { store } = web`, `const s = web.store`, or `{ store }` in the parameters. `web` is the second parameter of the file's default export, any name `web`, or a name set to one of them (`const w = web`). A `store` call on another object does not count.
- The argument is an object literal with `optIn: true`. `purpose`, `quotaMiB` and `durableIntents` are literals.
- `tables` is an array literal. Each item is `table("name", { version: n, ... })` (or `defineTable`), `evolveTable(base, ...)` (one version above `base`), or a `const` set to one of them. The `const` can be in another server file of the module, exported by name and imported by a relative path with its extension (`import { Events } from "./notes/tables.ts"`).

`withDurable(op, writeRows, durableOp)` saves rows and a host-declared Durable change together. `op` names one operation for good: give each operation its own id, such as a new UUID. An id that the store saw before gets a 409, and nothing is saved.

A declaration with any other form, or two declarations that differ, count as made at run time: `web.store` refuses it, and nothing opens. A call in a helper that gets `web` under another name is not read. An npm release's review reads its files on its own terms.

### `agentFacet`

```ts
agentFacet?(entry: string, options?: AgentFacetOptions): void;
```

Since 1.0.0 · Deprecated: use the manifest's `agent.entry`, which Pi Pocket reads as this.

Declares the module's agent facet, a file in the module's own folder that runs in each session's agent process. Feature `agentFacets`. With a manifest, the host starts `agent.entry` at the end of the load, with `subagents` and `timeoutMs` from the manifest, when the module did not call `agentFacet` itself: no call is needed, and the entry loads once.

### `agentRpc`

```ts
agentRpc?(handlers: Readonly<Record<string, AgentRpcHandler>>): void;
```

Since 1.0.0 · Experimental

Answers the agent facet's server calls, by method. Feature `agentFacets`.

### `defineKnotType`

```ts
defineKnotType?<S extends KnotSummary = KnotSummary>(spec: KnotTypeSpec<S>): KnotTypeHandle<S>;
```

Since 1.0.0 · Experimental

Declares a knot type, `<module>.<name>`. Feature `universalKnots`.

### `defineKnotInterface`

```ts
defineKnotInterface?(spec: KnotInterfaceSpec): void;
```

Since 1.0.0 · Experimental

Declares a knot interface, `cap:<name>`. Feature `universalKnots`.

### `knots`

```ts
readonly knots?: KnotsApi;
```

Since 1.0.0 · Experimental

Knots, checked against the live role of the request or tool call. Feature `universalKnots`.

## Beta 5

These members are in every `web`. Until the release that lands them, each one throws, or rejects, with `feature_unavailable` (a 501 with `code: "feature_unavailable"` and the name of the feature). A module that calls one while it loads then does not load, with that error. Their types are in `pi-pocket/api/data` and `pi-pocket/api/manifest`.

### `data`

```ts
readonly data: WebData;
```

Unreleased · Experimental

The module's tables, declared in its manifest (`pocket.json`, or `package.json#piPocket`): `table(name)` for rows, queries and watches, `transaction(caller, writes)` for several tables in 1 step, `job(key, writes)` for work with no request, and `onReady(ready)`. The host picks each table's storage tier once, and never moves it.

- **A write needs a route that can write.** A `transaction`, `put` or `delete` with a route request checks that route's access at `steer`, and refuses a `GET`. A route with `access: "view"` reads and never writes: its write answers 403. Give a route that writes the owner's default access or `access: "steer"`. When the module's own rule decides (a knot capability that the host checked before a knot action, or the owner's setting), write with a `job`.
- **A job reads too.** The `tx` of a `job` has `get(table, key)` and `query(table, query)`: the module's own server code, with no request (a runner, also after a restart), so no person's role applies. It reads only the tables that a job may write (no row grants, no `ref`, no conversation scope), as they are committed now, and it queries only on an index: the `where` fields are the first fields of an index of the manifest (or of the key), and the `orderBy` fields come next in it. A job with reads alone and no key writes and records nothing.
- **Mixed with `web.store` and `web.records`.** In the deprecation period a module can keep some names on `web.store` or `web.records` and use `web.data.table` for the others. The manifest declares them all in `data.tables`. Each name has 1 API: a name that both sides take does not load. The store tables of both sides are 1 store.

### `native`

```ts
native<T = unknown>(addonName: string): T;
```

Unreleased · Experimental

Loads a prebuilt native addon of this module, as `host.loadNativeAddon(web, addonName)` does. Throws `feature_unavailable` where machine builds are off.

## Requests

### `WebHandler`

```ts
type WebHandler = (request: WebRequest) => unknown;
```

Since 0.14.0 · Stable

Answers the requests of a route. The value that it returns goes back as JSON, and `undefined` goes back as `{}`. It can be async.

Since 0.32.0 · Experimental: a handler can also return a Web `Response` to stream binary or chunked data. Only `content-type`, `content-disposition`, `cache-control`, and `x-*` headers are forwarded (`x-content-type-options: nosniff` is always set), `3xx` redirect statuses are refused with a `500`, and disconnecting cancels the stream.

### `WebRequest`

```ts
interface WebRequest {
    createSession(request: {
        cwd: string;
        title?: string;
        place?: string;
    }): Promise<{ id: number }>;
    archiveSession?(id: number, archived?: boolean): Promise<void>;
    folders?(): Promise<{ defaultCwd: string; favorites: string[] }>;
    readonly method: WebMethod;
    readonly params: Readonly<Record<string, string>>;
    readonly query: URLSearchParams;
    readonly body: Readonly<Record<string, unknown>>;
    readonly user: Person;
    readonly signal: AbortSignal;
    readonly snapshot: DocumentReader["snapshot"];
    readonly context: Context;
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
    sessions(): readonly WebSession[];
}
```

Since 0.14.0 · Stable

What a handler gets.

- `method`: the request's method.
- `params`: the values of the path's `:name` parts, by name. They are text from outside: check a value before you make a file path from it.
- `query`: the query string. `pocket.api("usage?days=7")` sends `days`.
- `body`: the JSON object that the browser sent. It is empty for GET and DELETE.
- `user`: the person who asked, as `{ id, name, role }`.
- `signal`: it aborts when the browser stops waiting for the answer, not on normal handler return. Give it to the work that the handler waits for.
- Since 0.16.0, `snapshot` reads fresh committed documents with `context`. Its `context.abortSignal` is cancelled on disconnect or handler return, independently of the older `signal`. `commit` changes the module's own documents atomically and returns the callback's answer. Follow the `x.<module>.…` naming rule. Viewers cannot commit, even through a GET open to `view`.
- Document operations recheck the current person. Retaining a request, its context, or a callback does not extend its lifetime: commits after disconnect or handler return are refused, and an unfinished callback rolls back. Await all writes before returning. These APIs are for module documents, not core's internal documents or a way to start model work.
- An unbound catalog save has no source plan, turn, or spend checks. A bound commit also requires the source's current steering and turn rights.
- Since 0.20.0 (experimental), `sessions()` gives the sessions that the person who asked can see now, as their session list shows them, archived ones too. See [`WebSession`](#websession). Use it to check the ids that a browser sends, and to keep data about sessions from people who cannot see them. Each call reads the list again.
- Since 0.28.0 (experimental), `createSession` starts an ordinary session on owner-only routes. It refuses anyone but the owner. Pass `place` (a native workspace or project id, or `"private"`) to restrict it in the creation commit. Otherwise a conversation route inherits the source session's rule. See [Execution environments for workspaces](../workspaces.md).
- Since 0.31.0 (experimental), `archiveSession` archives or restores an ordinary session on owner-only routes, and `folders` returns `{ defaultCwd, favorites }` (the default folder and the owner's favorite folders) on owner-only routes. Both refuse anyone but the owner.

### `WebSession`

```ts
interface WebSession {
    readonly id: number;
    readonly title: string;
    readonly cwd: string;
    readonly archived: boolean;
    readonly updatedAt: number;
}
```

Since 0.20.0 · Experimental

A session in a person's session list: its id, a number as in its address (`/s/12`), its title, its folder, whether it is archived, and when it last moved up the list, in milliseconds since 1970. It has no subagents, and no PiP's conversation.

### `ConversationWebRequest`

```ts
interface ConversationWebRequest extends WebRequest {
    readonly conversation: {
        readonly id: ConversationId;
        readonly title: string;
        readonly cwd: string;
        readonly model?: ModelRef;
        readonly thinkingLevel: ModelThinkingLevel;
    };
    readonly linkedSessions: HumanLinkedSessions;
    conversationUsage(conversationId?: ConversationId): Promise<ConversationUsage>;
}
```

Since 0.16.0 · Stable

Authoritative source metadata, plus request-lifetime human linked-session capabilities. An omitted `model` means the source has none. Metadata is a snapshot, not a promise that settings cannot change. A start rejects a source model, thinking level, or folder changed while it waits.

### `ConversationWebRequest.conversationUsage`

```ts
conversationUsage(conversationId?: ConversationId): Promise<ConversationUsage>;
```

Since 0.28.0 · Experimental

A server-side member of `ConversationWebRequest`, available only inside a `web.conversationRoute` handler. Without an id, it reads the bound source. An id can select another visible conversation, including a subagent. It returns committed usage only, with no entries, text, session ids, or write capability.

Use a GET conversation route with `access: "view"` for a status item:

```typescript
web.conversationRoute(
    "GET",
    "usage/:source",
    async (request) => {
        if (typeof request.conversationUsage !== "function") {
            throw web.error(503, "Usage needs Pi Pocket 0.28.0 and a server restart.");
        }

        return request.conversationUsage();
    },
    { conversation: "source", access: "view" },
);
```

The route checks its source and the signed-in person before the handler runs. The member checks them again when called and before returning. A target id requires visibility too. Missing conversations and PiP conversations are refused. Descendant sums and counts include only conversations the person can still see. A retained callback fails after the handler returns or the browser disconnects. There is no actor override. Do not broadcast the result to other people or keep it in a shared document: their visibility can differ.

This addition does not change route access: session-only invitees still cannot use extension web routes. Full-account viewers can read through a GET route with `access: "view"` for a session they can see; no steering, turn, or spend check applies to this read. A gallery entry that needs this member sets `minPocket` to `0.28.0`.

Each call reads usage documents and scans stored entries. It also reads the in-memory conversation tree. Cost grows with the stored history, including tool output, of the selected conversation and its descendants, not just their active context. Poll sparingly, not on each streamed token. The result is not an atomic snapshot: work can commit between the ledger and history reads or between conversations.

### `UsageTotals`

```ts
interface UsageTotals {
    readonly requests: number;
    readonly input: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly output: number;
    readonly reasoning?: number;
    readonly cost: number;
    readonly lastPrompt: number;
}
```

Since 0.28.0 · Experimental

- `requests`: the number of stored assistant responses owned by this conversation, including error or aborted responses. Pi's own retry after an error stores a response of its own, so it counts. Requests with no assistant entry, such as compaction attempts and cache-keeper warm requests, are not counted.
- `input`: reported uncached input tokens, summed across requests.
- `cacheRead`: reported input tokens read from a prompt cache.
- `cacheWrite`: reported input tokens written to a prompt cache, including any 1-hour subset. That subset is not added twice.
- `output`: reported output tokens, including any separately reported reasoning tokens.
- `reasoning`: the sum of separately reported reasoning tokens. It is absent when none were reported, and can be 0 when a provider reports 0. Do not add it to `output`.
- `cost`: estimated US dollars from core's usage ledger, not a provider invoice. It includes model and tool usage, as core's spend does.
- `lastPrompt`: `input + cacheRead + cacheWrite` of the newest stored assistant response that reports any of them, by entry id: a failed request with no usage leaves the one before. It is 0 without such a response. It measures the last request, not the next request's context after a reset or compaction.

Token and cost totals come from core's `pi.usage` ledger. They include compaction and auxiliary requests recorded there, even when those requests have no response entry. Tool-reported usage counts too. A fork starts its own ledger; inherited responses do not count toward `requests` or `lastPrompt`. Old responses still count after a compaction or reset. A number that a provider does not report contributes 0; reasoning stays absent until one provider reports it. A conversation with no usage returns zeros and no reasoning field. Results are independent copies; changing a result changes no stored data. A call reads only the entries that came since the last call for the same conversation, so a module can ask often.

### `ConversationUsage`

```ts
interface ConversationUsage {
    readonly own: UsageTotals;
    readonly children: UsageTotals & { readonly count: number };
}
```

Since 0.28.0 · Experimental

`own` covers only the selected conversation. `children` sums every visible conversation it started, at any depth: subagents, linked sessions, and their descendants. It excludes the selected conversation, its ancestors, siblings, and forks. Archived descendants still count. Each conversation counts once, including one with no usage. `children.count` is their count, and `children.lastPrompt` is the sum of each descendant's `lastPrompt`, not the newest prompt across the family. No descendants gives zeros and count 0.

Requested by @Haichiu in #195.

### `HumanLinkedSessions`

```ts
interface HumanLinkedSessions {
    start(
        request: {
            title?: string;
            message: string;
            model?: string;
            thinking?: ModelThinkingLevel;
            cwd?: string;
        },
        key: string,
    ): Promise<{ session: ConversationId; address: string }>;
    list(): Promise<HumanLinkedSession[]>;
}
```

Since 0.16.0 · Stable

`cwd` is since 0.19.0. It names an existing folder for the new session, as in [`host.linkedSessions.start`](host.md#linkedsessions). A blank `cwd` counts as no `cwd`. A relative `cwd` resolves against the folder of the server process, not the folder of the source. An older Pi Pocket ignores it.

- `start` acts as the authenticated person and bound source, never the source's last requester. There is no actor override. Current seeing, steering, turn, plan, spend, team, model allow-list, and provider checks apply. Only the owner or a full-account guest can start a linked session.
- Explicit `thinking` must be a level that the model has; it is never silently lowered. Omission inherits the level of the source, lowered to one that the model has. Use `host.modelInfo` for effective choices.
- Use a stable, module-namespaced key. A receipt belongs to the same clicking person; a key recorded for someone else is a 409. Starts and their initial message reuse the existing linked-session receipt and request ids. No source message or source attribution is changed.
- `list` returns only linked sessions the clicking person can see. GET needs seeing, not driving. It exposes ids for human navigation, not for a model transcript. Other metadata keeps the shared-audience rule.
- Both methods end with the request. A start waits for admission of its initial message, not a model answer. The final authorization boundary is the start of Durable's submission admission on its mutation line. Intervening source/target policy changes invalidate the short admission lease; config, access, model allowance, and spend are checked again there. Once admitted, later cancellation or policy changes do not undo work.

### `HumanLinkedSession`

```ts
interface HumanLinkedSession extends Omit<LinkedSession, "failed"> {
    conversationId: ConversationId;
}
```

Since 0.16.0 · Stable

`conversationId` is visible to the authenticated person and can be passed to `pocket.openConversation`. `address` remains the source's opaque address. `title`, `cwd`, `busy`, and `archived` still show only when the source's whole audience sees this session.

### `SettingField`

```ts
type SettingField =
    | { name: string; label: string; description?: string; type: "boolean"; default?: boolean }
    | {
          name: string;
          label: string;
          description?: string;
          type: "text";
          default?: string;
          placeholder?: string;
          secret?: boolean;
      }
    | {
          name: string;
          label: string;
          description?: string;
          type: "number";
          default?: number;
          min?: number;
          max?: number;
      }
    | {
          name: string;
          label: string;
          description?: string;
          type: "choice";
          default?: string;
          choices: { value: string; label: string }[];
      };
```

Since 0.22.0 · Experimental

One setting.

- `name`: its key: letters, digits, and `_`, up to 40, starting with a letter. Each setting's is its own.
- `label`: what the Extensions sheet calls it, one line of up to 80 characters. `description`: a line of up to 300 under it.
- `type`: `boolean` (a switch), `text` (up to 4096 characters), `number` (with `min` and `max`; `min` is not more than `max`, and a `default` is between them), or `choice` (one of `choices`, up to 50).
- `secret` (text only; on another type it throws): the value never leaves the server, nor does its `default`. The sheet shows only that it is set, and `pocket.settings` leaves both out. Use it for a key or a token.
- `default`: the value until the owner sets one, and again after **Default** or **Clear**.

A module declares up to 30 owner settings and 30 personal preferences. A preference cannot be secret. Its default applies until that person saves a value and again after they reset it.

### `SettingValue`

```ts
type SettingValue = string | number | boolean;
```

Since 0.22.0 · Experimental

A setting's value: `true` or `false`, text, a number, or a choice's `value`.

### `PublicPageHandler`

```ts
type PublicPageHandler = (
    request: PublicPageRequest,
) => PublicPageAnswer | Promise<PublicPageAnswer>;
```

Since 0.22.0 · Experimental

Draws a public page. A `POST` to a link with `uses` counts one before the handler runs. A handler that throws, or answers with a status of 400 or more, gives it back.

### `PresentEntry`

```ts
interface PresentEntry {
    kind: string;
    label: string;
    userPrefix?: string;
}
```

Since 0.28.0 · Experimental

What [`presentEntry`](#presententry) registers. `kind` is the stored kind. `label` is the line the transcript shows. `userPrefix` matches the start of a user message that nobody wrote.

### `SurfaceComponentSpec`

```ts
interface SurfaceComponentSpec {
    type: string;
    props: object;
    bind?: object;
    text(props: Record<string, unknown>, data: Record<string, unknown>): string;
}
```

Since 0.31.0 · Experimental

What [`surfaceComponent`](#surfacecomponent) registers. `props` and `bind` are pi-schema schemas. `text` gives plain text, up to 500 characters, for the transcript, an export, a chat, and browsers without the module's renderer; it must not throw.

### `PublicPageAnswer`

```ts
type PublicPageAnswer = string | { html: string; status?: number };
```

Since 0.22.0 · Experimental

The page's HTML, or its HTML with a status from 200 to 599 (200 when not given), up to a [size](limits.md#public-links). An error made with `web.error` shows a short page with its message and status. Any other error shows a page that gives no reason, and the server's log has its words.

### `PublicPageRequest`

```ts
interface PublicPageRequest {
    readonly method: "GET" | "POST";
    readonly link: PublicLinkInfo;
    readonly query: URLSearchParams;
    readonly form: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
    readonly context: Context;
    readonly snapshot: DocumentReader["snapshot"];
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
}
```

Since 0.22.0 · Experimental

A request to a public page, from anyone with its address. It has no person.

- `method`: `"GET"` to show the page (`HEAD` comes as `"GET"`), `"POST"` for a form on it.
- `link`: the link that the address names. It is still open.
- `query`: the query string.
- `form`: the fields of a posted form, `application/x-www-form-urlencoded`, as text. The last of a name that comes twice counts. Empty for `GET`.
- `signal`: aborted when the browser stops waiting.
- `snapshot`, `context`, and `commit`: read and change the module's own documents. They end when the handler returns.

### `PublicLinks`

```ts
interface PublicLinks {
    create(link: PublicLinkRequest): Promise<PublicLinkInfo>;
    get(token: string): Promise<PublicLinkInfo | undefined>;
    list(): Promise<PublicLinkInfo[]>;
    end(token: string): Promise<boolean>;
}
```

Since 0.22.0 · Experimental

The module's public links. Each method sees only the links of its own module.

- `create`: makes a link. A request out of its [limits](limits.md#public-links) throws.
- `get`: one of the module's open links, or `undefined`.
- `list`: the module's open links, newest first.
- `end`: ends a link at once, and gives whether there was one to end.

### `PublicLinkRequest`

```ts
interface PublicLinkRequest {
    hours: number;
    uses?: number;
    by?: string;
    conversation?: number;
    data?: unknown;
}
```

Since 0.22.0 · Experimental

What a module asks for when it makes a link.

- `hours`: how long it stays open: more than 0, and 720 (30 days) at most.
- `uses`: how many answered posts it takes before it closes. Without it, any number until its time.
- `by`: who it is for, such as a route's `user.id`.
- `conversation`: the session that it is about.
- `data`: a small JSON value of the module's own, given back with the link.

### `PublicLinkInfo`

```ts
interface PublicLinkInfo {
    readonly token: string;
    readonly path: string;
    readonly url: string | null;
    readonly createdAt: number;
    readonly expiresAt: number;
    readonly uses: number | null;
    readonly by: string | null;
    readonly conversation: number | null;
    readonly data: unknown;
}
```

Since 0.22.0 · Experimental

A link, as its module sees it.

- `token`: 32 hex characters, the whole of its access.
- `path`: `/l/<token>`.
- `url`: the whole address on the server's public one (a tunnel's), or `null`. In the browser, use `location.origin` and `path` when it is `null`.
- `createdAt`, `expiresAt`: when it was made and when it closes, in milliseconds since 1970.
- `uses`: how many answers it takes still, or `null` for any number.
- `by`, `conversation`, `data`: as the module gave them, or `null`.

### `WebMethod`

```ts
type WebMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
```

Since 0.14.0 · Stable

The methods that a route can have.

## Access

### `WebAccess`

```ts
type WebAccess = "owner" | "steer" | "view";
```

Since 0.14.0 · Stable

Who can use a route, or whose tabs load a browser module.

- `"owner"`, the default: the owner alone.
- `"steer"`: the owner and full-account guests.
- `"view"`: the owner, full-account guests and full-account viewers.

A full account need not have access to every session. `web.conversationRoute` also checks access to the requested session. Session-only invitees cannot use extension routes or load your browser module. They can load selected built-in screens, such as Diagrams, but not their extension routes. Each route has its own `access`, so a browser module for everyone can call a route for the owner alone.

`access` is the same for all methods. A POST route with `"view"` lets viewers change something through it, though they cannot steer a session. Give `"owner"` or `"steer"` to a route that changes things.

To a person that its `access` does not let in, a route is not there. The person gets the same 404 as for a path that the module does not have. Thus another route whose path matches can answer the person. Give the same `access` to routes whose paths overlap, or check `user.role` in the handler.

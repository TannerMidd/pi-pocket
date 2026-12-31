# Versioned records in a drop-in

Since 1.0.0 · Experimental

A drop-in can keep related tables per conversation or across the app. [Query a table](#query-a-table) for typed rows, live dashboards, joins, pagination and larger collections. The host checks the schema before the module goes live, supplies defaults to earlier data and keeps later fields when compatible older code writes. Start a list with `web.records`, or [keep an existing list](#keep-an-existing-list) with `web.adoptRecords`. Neither converts an existing document or lets a module change Pi Pocket's data.

**Multiple lists, app scope, grants, services and tools need Pi Pocket 1.0.0-beta.3 or later.** The options object below fails to load on an earlier host instead of silently losing its restrictions. Do not fall back to the array form when you need them.

## Start a list

In `trip.ts`, inside the default export:

```ts
if (typeof web.records !== "function") {
    throw new Error("Update Pi Pocket to use this checklist.");
}

const list = web.records("departure", [
    { version: 1, fields: { title: "string", packed: "boolean" } },
]);

web.conversationRoute("GET", "list/:id", list.read, { conversation: "id", access: "view" });
web.conversationRoute(
    "POST",
    "list/:id",
    (request) => {
        const { revision, title } = request.body;

        if (typeof revision !== "string" || typeof title !== "string" || !title.trim()) {
            throw web.error(400, "Give the revision and an item name.");
        }

        return list.save(request, revision, [{ add: { title, packed: false } }]);
    },
    { conversation: "id", access: "steer" },
);
```

`read(request)` gives `{ revision, rows }`. Each row has a permanent `id` and a copy of its `fields`. Save with **the revision that the person edited**. For example, to replace one item and remove another in the same change:

```ts
await list.save(request, revision, [
    { replace: itemId, fields: { title: "Map", packed: true } },
    { remove: otherId },
]);
```

- One save succeeds as a whole or fails as a whole. It returns the new snapshot. Wait for it before the handler returns. Do not call `read` or `save` inside a document commit: a call can wait on itself.
- With this declaration only the module's live [conversation route](routes.md#bind-a-source-conversation) can use the original request. The host binds the source, person and access. A save requires a non-GET route with `owner` or `steer` access, current steering rights and the turn. A viewer can read through `view`; an invite to one session reaches no route.
- A stale revision, including after a server module reload, gives 409. Read again and reconcile with the person's work. Do not retry blindly. Keep edits on an error. An invalid field or change gives 400. A storage or format failure is **not an empty list**.

## Declare another collection

In the same module, call `web.records` again with another name. This list has one copy on the whole server, not one per conversation:

```ts
const airports = web.records("airports", {
    scope: "app",
    versions: [{ version: 1, fields: { code: "string" } }],
});

web.route("GET", "airports", airports.read);
```

Use ordinary `web.route` for an app list with no source. Use `web.conversationRoute` when a source matters: a non-GET still needs the turn. Read and save from the same source. Each collection has its own schema, rows and revision. `list.save` edits only that list. The default `scope` is `"conversation"`.

## Link collections and save together

A project and its first task should appear together. Declare both lists in the same drop-in. This example uses the default owner-only routes. Send back **both displayed revisions**, including for empty lists.

```ts
const projects = web.records("projects", [{ version: 1, fields: { name: "string" } }]);
const tasks = web.records("tasks", [
    {
        version: 1,
        fields: {
            title: "string",
            state: { enum: ["open", "done"] },
            due: { type: "string", optional: true },
            project: { ref: "projects" },
        },
    },
]);
const bound = { conversation: "id" };

web.conversationRoute(
    "GET",
    "plan/:id",
    async (request) => ({
        projects: await projects.read(request),
        tasks: await tasks.read(request),
    }),
    bound,
);
web.conversationRoute(
    "POST",
    "plan/:id",
    (request) => {
        const { projectRevision, taskRevision, name, title } = request.body;

        if (
            typeof projectRevision !== "string" ||
            typeof taskRevision !== "string" ||
            typeof name !== "string" ||
            typeof title !== "string" ||
            !name.trim() ||
            !title.trim()
        ) {
            throw web.error(400, "Give both revisions, a project name and a task title.");
        }

        return web.saveRecords(request, {
            projects: { revision: projectRevision, changes: [{ add: { name }, as: "new" }] },
            tasks: {
                revision: taskRevision,
                changes: [{ add: { title, state: "open", project: "@new" } }],
            },
        });
    },
    bound,
);
```

The answer has the same `projects` and `tasks` keys as the GET. The task's `project` is now the permanent project id, not `"@new"`. For an existing project use its id directly, even in `tasks.save`. Only a reference in this batch interprets `@new`; a string title keeps those characters. An alias must name one addition to the right collection. Order does not matter.

- A reference names a collection in this module and scope. For a conversation list, it resolves only inside that conversation. It gives no access. Delegated services and tools must have read permission on every target in the chain, even for an optional link.
- Optional means the key can be absent, not `null`. Leaving it out on replacement clears it. You can add `optional: true` to an enum or reference too. Add a reference after version 1 as optional with no default for that key.
- A change must leave every link valid. Delete a project and its tasks together, or reassign the tasks first. A stale revision, hidden target, missing id or failed change cancels the whole save. Nothing is published before commit.
- To link to a protected target, protect the source too. Every reader of a linking row must be able to read its target. Grant the target first, revoke it last, or change both in one batch. Only a writer who can see **all** rows can delete a target of protected records. Otherwise a refusal could reveal a hidden link.

See [RecordField](reference/web.md#recordfield), [RecordBatch](reference/web.md#recordbatch) and [limits](reference/limits.md#versioned-records).

## Query a table

With `typed: true`, a literal history gives `.read`, `.save` and `.query` the last version's field names and types, including enum choices and optional fields. `large: true` raises the [collection budgets](reference/limits.md#versioned-records) to 100,000 rows or 32 MiB, whichever comes first. Add it to a **version**, not a route. Without it the original limits apply.

```ts
const jobs = web.records("jobs", {
    typed: true,
    versions: [
        {
            version: 1,
            large: true,
            fields: { project: { ref: "projects" }, hours: "number", done: "boolean" },
            indexes: { board: ["done", "hours"], projectWork: ["done", "project"] },
        },
    ],
});

const page = await jobs.query(request, {
    where: { done: false, hours: { gte: 2, lt: 8 } },
    orderBy: ["hours"],
    direction: "desc",
    join: { via: "project" },
    limit: 25,
    after: cursor, // undefined for the first page; then use page.next
});

const summary = await jobs.query(request, {
    where: { done: false },
    orderBy: ["project"],
    join: { via: "project" },
    groupBy: "project",
    aggregate: { work: { op: "sum", field: "hours" } },
});
```

`page.rows` includes `linked` project rows. `summary.groups` gives each matching project's key, linked row, count and `aggregate.work`. Pass `{ id }` to look up a row. A missing or hidden id gives the same empty result. Both collections are authorized **before** matching, ordering, joining, counting or paging. The cursor is for the same options and visible revisions only. On 409 start again. Use the revision of the page a person edited for a write, never a cursor. See [RecordQuery](reference/web.md#recordquery) for predicates and the plan.

For an ordered page, put equality columns first in the index, then the range and remaining sort columns, in order. A row id breaks ties. For the first example `board` seeks both bounds, then walks only the requested window plus a lookahead. The next page resumes there. A join looks up each partner by id. Counting, grouping and measures must visit the matches; unmatched orders, including sorts on partners, sort the matches in memory. Do not ask for totals on each page unless you need them.

The first query reads and verifies the full collection, builds an authorized projection and builds the chosen order. Repeated queries on unchanged data reuse these indexes. The host rechecks access each time. A write drops every projection of the changed collection in that scope before notifying readers. For app data this includes calls from every conversation. A sharing tree change drops all of the module's projections. Reload and restart start cold. The cache evicts old projections after 64 entries or 96 MiB of estimated weight; larger entries work without caching. Writes, recovery, and the original `read` still handle full snapshots. Keep responses small: query pages rather than returning an entire large save result. To change or remove indexes append a version with the same fields, `migrate: {}`, `earlier: "project"` and the **complete** new index map. Never change an existing version.

### Try a live dashboard

Copy [project-data.ts](../examples/project-data.ts), [project-data.js](../examples/project-data.js), [project-dashboard.ts](../examples/project-dashboard.ts) and [project-dashboard.js](../examples/project-dashboard.js) together. Turn both modules on. In **Projects**, add a project and a first task. Open **Workload** in another tab. Finish a task and watch its project total change. To let another person follow, share the project first and its task second. Revoke the task first. The editor shows only the first 50 tasks; the dashboard totals all open work, not just this page.

`pocket.useRecordQuery("summary", targets)` watches both collections, then GETs the dashboard's own route. It drops obsolete answers when inputs, access or data change. Give one [watch target](reference/pocket.md#onrecords) per dependency, including the source conversation id for a conversation collection. A route resolves `web.use<Workload>("cap:project-workload")` **on each read** and passes the actual request. Watch the capability, not the file. The route selects the query; the browser gets no database access.

For an independent replacement, also copy [project-forecast.ts](../examples/project-forecast.ts). This provider groups a flat shift table by job and converts minutes to hours. It uses the `tasks` watch name but needs neither a project table nor a join. Turn it on and turn off `project-data`. To add a shift, an owner's client can GET `shifts` on `project-forecast` and POST `{ revision, job: "Picking", minutes: 90 }` to that same route. The dashboard changes providers without code changes. With both off it reports no provider. Re-enable the first provider to recover its own view. Each owns its data and permissions; switching a service does **not** copy rows or grants. The host retains the schema ledger, transaction, authorization checks and notification delivery.

## Share individual rows

For a new collection, opt into `grants: true`. Each new row starts private to the owner unless you [place it](#sharing-trees). The host applies the same checks to browser calls through `pocket.api`, other HTTP requests, services and tools. It filters **before** returning rows, ids or revisions. There is no unfiltered total or unfiltered lookup by id. [Listen for visible changes](#keep-a-chart-live) instead of broadcasting a write.

```ts
const fruit = web.records("fruit", {
    versions: [{ version: 1, fields: { name: "string" } }],
    grants: true,
    services: "read",
    tools: { orchard_count: "read" },
});

web.conversationRoute("GET", "rows/:id", fruit.read, { conversation: "id", access: "view" });
```

For a Share button in the declaring module, use [`pocket.shareRecord`](reference/pocket.md#sharerecord). The host supplies the sheet, the list of people and the save. No sharing route is needed. In the table's browser module, with `row` from the table and `conversationId` from the conversation that contains it:

```js
function Share({ row, conversationId }) {
    if (pocket.me()?.role !== "owner" || !pocket.shareRecord) {
        return null;
    }

    const share = () => pocket.shareRecord({ collection: "fruit", row: row.id, conversationId });

    return pocket.html`<button class="button" onClick=${share}>Share</button>`;
}
```

The owner can let someone read or edit, or remove access. If the list changed since the sheet opened, review the current permissions before choosing again. For an app collection omit `conversationId`.

For a custom server workflow, only an **owner-only route of the declaring module** can create private rows, issue direct row grants, move existing rows, or call `fruit.recipients(request)` to list eligible full accounts as `{ id, name }[]` (scoped to the bound conversation or the app, excluding the owner, session-invite accounts, pending invites and inaccessible users). Non-owner routes, tools and other modules cannot discover that list. In the declaring module's owner-only route, `row.grants` maps account ids to `"read"` or `"edit"`. Use an existing full account's id, not its display name, token or a session invite. The original request's `user.id` identifies the signed-in person. A target id in a body never selects who acts.

```ts
// In an owner-only POST, after validating the input. Use null instead of "edit" to revoke.
await fruit.save(request, revision, [{ grant: rowId, user: accountId, access: "edit" }]);
```

- A reader sees only their rows. An editor can also replace or remove their rows through an authorized write path. A viewer still cannot write. No grant overrides route access, steering, the turn or session visibility. The owner sees all rows through human routes.
- A hidden id and an unknown id give the same failure. A hidden row change does not change another person's revision. Revocation applies to the next operation, including a save using a previously valid revision. No grant recalls copies already delivered.
- In a browser, fetch the current list before displaying a count. Use that list for detail views too. Do not cache results across people, display stale data after access fails, or broadcast records, ids, counts or private activity with `web.send`. The host cannot retract an old response or filter arbitrary text a trusted module sends.

### Sharing trees

Use **People → Workspaces & groups** to create a workspace, project or group. Select a place to create a child. Grant a person or group **Read**, **Edit** or **Manage**. A parent grants its role to new and existing children. At each child, the owner can cap inheritance at Read or turn it off. The strongest remaining grant wins. Change the group roster once to update its descendants, including open views. Removing a parent or group grant never removes a separate direct grant. **Effective access** shows the strongest grant and one source for each eligible full account. A place here is a sharing rule, not a folder permission, a workspace URI or a person's sidebar layout.

**Personal limits** let the owner reduce access for one account at a place. `{ limit: project, user, access: "read" }` caps that person's parent, group and linked access at Read. `"edit"` caps it at Edit. `"none"` removes those paths. `null` removes the limit. A limit cannot add access. Children inherit the result. A direct grant at the same place, an independent grant to a row or a session, or a grant farther down the tree can still give access. Check **Direct roles** and **Effective access** before assuming a person has no other path.

Only an owner can give Manage. A manager can create children, assign Read or Edit to owner-selected candidates and manage groups scoped to that place. Select **People managers can share with** to choose those candidates. Removing a candidate only ends the manager's ability to assign that person: review existing grants separately. A scoped group can grant access only at its own place or directly to rows there. It cannot grant Manage. Top-level groups have owner-managed rosters. Moves, inheritance limits, deletion, session bindings, direct row grants, candidate lists and complete roster replacement are owner-only. There is no group nesting. A tree holds up to 256 places and groups, 16 levels, 512 KiB. Use at most 1,000 accounts in a roster replacement.

For records, the declaring module has a separate tree per scope: one for its app collections and one per conversation for its conversation collections. It cannot address another module's tree. Open **Groups & inherited access** in a Share sheet, or open the tree with `pocket.shareRecord({ collection: "fruit", conversationId })`. This second form also works for a full account managing a project. `fruit.sharing.read(request)` returns just the visible tree. `fruit.sharing.read(request, rowId)` also shows an owner's row report. Use a live declaring route and pass the original request; set `access: "steer"` for managers, omit `access` for owner-only operations. Use the revision from the screen the person reviewed. On 409 show it again, never replay a grant automatically.

```ts
// In a declaring owner-only POST. A manager can create a child under an existing managed place.
const tree = await fruit.sharing.change(request, treeRevision, {
    create: "project",
    name: "Market",
    parent: workspace,
});
// In a later POST use the selected project's id and a fresh row revision, not tree.revision.
await fruit.save(request, listRevision, [{ add: { name: "Pear" }, place: project }]);
```

**Access from People** connects an app collection's place to one native workspace, project or owner-managed group. Only the owner can link them. For example, send `{ bind: project, source: { kind: "place", id: workspace, access: "edit" } }` to `fruit.sharing.change`. A place imports its current roles up to that ceiling. For `kind: "group"`, each member gets the specified role. Use `"read"` or `"edit"`, never Manage. The owner gets source ids from `tree.native`. Use `{ bind: project, source: null }` to unlink. Unlink before deleting the source, even if the module is off. Conversation trees fork independently and cannot link to People.

For example, grant Cast Edit on a native workspace. Link an app project to the workspace, place records there and bind a session to either place. Removing a Cast member changes the workspace and project together. Without any other grant the member loses those records, live queries, tool access to those records, and the session in every pane. Linking to Cast itself instead would bypass workspace-specific limits: it is a separate path from that group. Recovery checks the live binding, roster and limits again. It never restores the old roster.

`{ place: rowId, parent: project }` moves an existing row. Use `parent: null` to make it independent. `{ grant: rowId, group, access: "read" }` adds a direct group grant. Only a manager or owner can add a placed row. A protected link must not reveal a hidden target: place both rows together, grant the target to every directly granted group and person on the source, and keep those grants until you unlink. [Recovery](#recover-records) restores valid row placements and direct grants, not old memberships. Its preview uses the current tree and becomes stale if it changes.

For sessions, **Session access** binds an existing session to one app tree. Choose **Private** to stop inheritance while keeping direct access. **Normal access** explicitly returns to ordinary server access and clears this session's binding. A session-specific invite remains an independent grant and a ceiling: it never opens other sessions or managed collections. Only the owner can issue new invites into a restricted session. Full-account viewers need Read or stronger; steering accounts need Edit or stronger, because they can steer any session they can open. Forks and linked children copy the source binding and direct grants at creation. A later group removal affects them all. A later change to one session's **direct** grants affects just that session. Binding an old session cannot retract already delivered data, existing invitations or public links.

**Replace the workflow.** Copy [roster.ts](../examples/roster.ts) and [roster.js](../examples/roster.js) into the extensions folder. Create a group in People, give it Edit on a workspace, and bind a test session to that workspace. Enable the module. In **Cast**, choose the group and toggle someone on stage. The module submits its own complete roster through the typed `web.sharing` contract. Its [`pocket.onSharing`](reference/pocket.md#onsharing) listener refreshes it when another tab edits People. In **Appearance → Layout**, choose **Cast** for **Group members** to arrange the roster in People via [`core:roster`](points.md#group-members). Here the host renders the member controls, not the module. Disable it and return to People: the same membership, session rules and owner controls remain. Use ids, not display names, for external roster imports.

```ts
// web.sharing targets the native People tree. Use list.sharing instead for that module's own app tree.
web.route("POST", "apply", (r) => {
    const { revision, change } = r.body;
    // A real UI should also validate its own form, and expose only the operations it needs.
    return web.sharing.change(r, String(revision), change as RecordSharingChange);
});
```

See [RecordSharingChange](reference/web.md#recordsharingchange). Examples: `{ member: group, user, include: false }`, `{ grant: project, group, access: null }`, `{ session: id, place: project }`, `{ session: id, user, allow: true }`. On an owner route `request.createSession({ cwd, place: project })` binds a new session to a **native** place in its creation commit. Use `place: "private"` for an owner-only start. The host owns account identity, validation, durable edges, final authorization, delivery and revocation. A provider cannot supply its own actor, broaden a tool or service policy, or suppress the native fallback. With a module off the owner can still manage its app tree in People. Re-enable compatible code to inspect its records or a conversation tree.

### Pass a request to a service

`services` opts into delegated access through the provider's `web.provide(...)` service:

- `services: "read"` lets any live consumer module read through the provider's service without naming consumers ahead of time.
- A map such as `services: { "fruit-chart": "read", "fruit-editor": "edit" }` limits delegated access to those exact **consumer** module names, and is the only way to allow `"edit"`.

In the sample, the [table](npm/table/fruit-table.ts) declares `services: "read"` and provides `counts(request)`; the [chart](npm/chart/fruit-chart.ts) or any other consumer calls it from its own conversation route. The table calls `fruit.read(request)` with that same object and counts only those rows. A copied request, an expired handler, a provider without `web.provide(...)` or an unlisted consumer when using a map has no authority. The host checks the original actor, route, method, source and both live module versions. Request properties cannot change them.

`"read"` cannot save, add rows, manage grants or list recipients. `"edit"` (named consumers only) allows an authorized save but cannot manage grants, list recipients or create protected rows. Without grants, delegated calls require an owner-only route. Keep additional application rules in the provider. `web.use` and a type or package name alone grant nothing.

### Keep a chart live

The chart listens to the table, but reads through **its own route**. The listener gets no rows, ids or counts. When a grant goes away, the next read leaves the row out. Clear the old result if the read fails. Subscribe before the first read and ignore late replies:

```js
// Within the chart component. Remount with a new key when the conversation changes.
pocket.useEffect(() => {
    let request = 0;
    const refresh = async () => {
        const current = ++request;
        const result = await pocket.api(`chart/${conversationId}`).catch(() => null);

        if (current === request) {
            setBars(result?.bars ?? []);
        }
    };
    const target = { module: "cap:fruit-table", collection: "fruit", conversationId };
    const stop = pocket.onRecords(target, refresh);

    void refresh();

    return () => {
        request++;
        stop();
    };
}, [conversationId]);
```

For the [table's own view](npm/table/fruit-table.js), omit `module`. The [chart](npm/chart/fruit-chart.js) uses the same `module: "cap:fruit-table"` as its server's `web.use("cap:fruit-table")`. For a named provider use the module name in both places instead. The selected provider must offer that capability and allow the chart to use its collection. A name never grants access. See [`pocket.onRecords`](reference/pocket.md#onrecords).

A reader's table calls `pocket.api("rows/" + sessionId)`. The chart calls its own `chart/:id` route. If the owner shares just one of two plums, the reader sees `plum ▇` and the owner sees `plum ▇▇`. The earlier unpublished fruit example used a raw array of strings without ids. This sample starts a new managed collection. It neither reads nor changes that raw document; do not replace a live writer expecting automatic conversion.

### Use records in a tool

Name the module's own tool in `tools`. In its `execute(args, api, context)`, pass `api` itself. For the `orchard_count` declaration above:

```ts
const page = await fruit.read(api);

return { output: [{ type: "text" as const, text: String(page.rows.length) }] };
```

The host checks the live Durable call, the current requester, steering and the turn. Results enter the transcript, so the list contains only rows that **everyone who can see this session** may read. Without grants this requires a private owner session. Use an ordinary, non-isolated session without single-session invitees. A copied `api`, subagent, PiP, direct script call without a Durable task, parked continuation or task restored across a server restart cannot use the handle. Ask for a fresh call instead. For Codemode set [`codemode: "durable"`](tools.md#persisted-script-calls).

Only `"edit"` tools can call `save(api, revision, changes)`. Do not mark a writer read-only or safe to replay. Validate the action and its arguments. Do not publish private data in tool inputs or outputs: another person can get access to the transcript later. These checks protect managed operations; they are [not a sandbox](policies/security-model.md#s1-a-drop-in-runs-with-the-owners-rights).

## Add a field

Keep version 1 exactly as it was. Append the next complete schema and say how to fill every added field:

```ts
const list = web.records("departure", [
    { version: 1, fields: { title: "string", packed: "boolean" } },
    {
        version: 2,
        fields: { title: "string", packed: "boolean", carrier: "string" },
        migrate: { carrier: "" },
        earlier: "project",
    },
]);
```

Now add and replace with all 3 fields. Existing rows have `carrier: ""` until someone assigns a carrier. Use only fixed, non-secret schema defaults, **never** values from a person, conversation, setting or file. No migration code runs.

`earlier` is required at each step after 1:

- `"project"`: earlier code can still edit what it knows. Version 1 sees `title` and `packed`. Replacing an item preserves its carrier; adding gives the default; removing deletes the **whole item**. Choose this only if an old edit is safe. For example, an old title change might invalidate a new approval. The host cannot check meaning.
- `"refuse"`: once this version writes anywhere, older code that lacks this step cannot load, even in another conversation. Use this if the new fields affect what an earlier writer may do.

The running code can lag behind storage only when **every** missing step says `project`. This is not a downgrade. Never rewrite history. Keep the drop-in filename, set name, scope and grants mode stable. Every committed collection must stay declared, in any order. Returning to code that omits a committed collection is not a compatible rollback. To change how callers reach a list, edit the route, tool or service policy; it is not part of the stored schema.

## Change a schema

For managed records, use `ops` **instead of** `migrate` when a step needs more than defaults. For example, replace version 2 above with this step **before it has ever been saved**, or append a new step with the correct number and fields:

```ts
const list = web.records("departure", [
    { version: 1, fields: { title: "string", packed: "boolean" } },
    {
        version: 2,
        fields: { label: "string", packed: "boolean", carrier: "string" },
        ops: [
            { rename: "title", to: "label" },
            { add: "carrier", default: "" },
        ],
        earlier: "project",
    },
]);
```

Version 1 reads `label` as `title`. A version 1 edit updates `label`, not `carrier`. A version 1 addition gets an empty carrier. The row id and sharing stay with the row. Only choose `project` when the old **meaning** still fits.

Give 1 to 32 literal operations in order. Each operation uses names from the preceding result. Together they must produce exactly the declared `fields` and change the schema or its mapping. No callbacks, regular expressions, computed defaults or per-row code. Only `add` and `rename` support `project`; for the rest, set `earlier: "refuse"`.

- `{ add: "count", default: 0 }` creates a field. Give a matching default for a required field. For an optional field omit `default`; the key starts absent. A new reference must be optional.
- `{ rename: "title", to: "label" }` moves an existing field to a free name without changing its declaration. Rename before conversion. An absent optional field stays absent.
- `{ drop: "legacy" }` removes a field and all its values.
- `{ convert: "cost", fallback: 0 }` changes between different **required** string, number or boolean types. The new declaration gives the destination type. A string source requires a fallback of that type; other sources forbid it. Text is trimmed. Numbers accept finite decimal values with optional sign and exponent; negative zero becomes zero. Boolean text accepts `true`, `yes`, `1`, `false`, `no` or `0`, ignoring case. Other text uses the fallback. Zero becomes false and other numbers true; booleans become 1 or 0. String output uses ordinary JavaScript `String`.
- `{ split: "name", to: ["given", "family"], separator: " ", fallback: "" }` takes a required string. The last part gets the rest, including further separators. Missing parts get `fallback` (default `""`); an empty part stays empty. You can then convert a part.
- `{ join: ["given", "family"], to: "name", separator: " " }` replaces required scalars with a single string, in the order given. Split and join take 2 to 32 distinct part names and a literal separator of at most 64 UTF-8 bytes. Only join allows an empty separator.

Check sizes with representative rows, including long text. The [record limits](reference/limits.md#versioned-records) still apply after transformation. A bad declaration stops loading. Reading a row that cannot migrate fails without changing storage; a failed save commits **none** of its changes.

## Compute a migration

For a change that needs your own code, append a version with `rewrite: true` and `earlier: "refuse"`. For example, replace a text budget with integer cents, cap old outliers and add a compound index:

```ts
const budgets = web.records("budgets", {
    scope: "app",
    typed: true,
    versions: [
        { version: 1, fields: { title: "string", budget: "string" } },
        {
            version: 2,
            fields: { title: "string", cents: "number" },
            indexes: { byCost: ["cents", "title"] },
            rewrite: true,
            earlier: "refuse",
        },
    ],
});

// An explicit owner-only action. Never run a migration during module loading.
web.route("POST", "upgrade", async (request) => {
    const old = await budgets.prior(request);

    if (old.version !== 1) {
        throw web.error(409, "Check the stored version.");
    }

    const rows = old.rows.map(({ id, fields }) => {
        const dollars = Number(fields.budget);
        const cents = Number.isFinite(dollars)
            ? Math.round(Math.max(0, Math.min(1e6, dollars)) * 100)
            : 0;

        return { id, fields: { title: String(fields.title), cents } };
    });

    await web.saveRecords(request, {
        budgets: { revision: old.revision, changes: [{ rewrite: rows }] },
    });

    return { upgraded: rows.length };
});
```

`prior` returns detached rows at the **actual stored version**. Handle every version your users can have, including skipped releases. Transform directly to the latest schema. Do not assume the stored version is the last one you shipped. No old rows means the normal first save can start at the latest version. Until the rewrite, normal reads and edits of a collection with old rows fail rather than showing incompatible data.

Give every id once. The host checks current authority, revision, version history, final fields, links, sharing and size again. Row ids, order and grants stay. Group related rewrites or edits in the same `saveRecords` call. A thrown calculation, stale revision or rejected row commits nothing. No extension callback runs inside the commit. External effects in your own code are **not** rolled back; keep the computation pure. A committed rewrite blocks older code and creates a recovery point.

### Stage a large rewrite in pages

For a long calculation use `rewritePage` instead of passing every row to your own code at once. Run **one page per owner action or request**. Here is the paged alternative for `budgets` above. The client only sends a progress token and receives counts, never a page of old or replacement fields.

```ts
web.route("POST", "price-page", async (request) => {
    const after = request.body.after;

    if (after !== undefined && typeof after !== "string") {
        throw web.error(400, "Check the progress token.");
    }

    const page = await budgets.rewritePage(
        request,
        { key: "dollars-to-cents-v1", limit: 500, after },
        ({ version, rows }) => {
            if (version !== 1) {
                throw web.error(409, "Check the source version.");
            }

            return rows.map(({ id, fields }) => {
                const amount = Number(fields.budget);
                const cents = Number.isFinite(amount)
                    ? Math.round(Math.max(0, Math.min(1e6, amount)) * 100)
                    : 0;

                return { id, fields: { title: String(fields.title), cents } };
            });
        },
    );

    if (page.ready) {
        await web.saveRecords(request, {
            budgets: { revision: page.revision, changes: [{ rewriteStaged: page.token }] },
        });
    }

    return { token: page.token, staged: page.staged, total: page.total, saved: page.ready };
});
```

- Repeat the POST with `after` set to the last returned `token`. Stop on `saved: true`. A competing advance makes the old token stale. To resume after losing a response, omit `after`. This resumes the current generation, **not** a second copy. If the final response was lost, first check whether the new schema already reads successfully.
- Give the calculation a stable `key`. Change it when its logic changes. Use 1–1,000 rows per call (default 500). Each invocation receives the stored `version`, zero-based `offset` and detached `{ id, fields }` rows. Return a complete replacement per input in the same order, synchronously or asynchronously. No grants are passed to the calculation. A failed page leaves the last complete page intact.
- A new host process can resume with the same key, owner, schemas, source, rows and sharing. A ready generation returns its current `revision` and `token` without computing again. Never reuse a pre-reload collection revision. For a conversation collection, run the same bound owner route for each source. Keep each source's progress separate. A fork starts with no staged pages. App data has one staging slot even when called from different conversations; use the same source throughout.
- `ready` means **staged**, not published. Finish with the matching revision and token. A batch can publish up to 4 related collections in the same scope together (8 with the depth feature `recordsV2`, unreleased and experimental). The host rechecks the current writer, source, schema, sharing, progress and final rows under the same checks as the one-shot rewrite. All rows, references, recovery and cleanup commit together. Failure publishes nothing. A partial generation is never a view or a recovery point.
- On 409 inspect the cause. A changed source, target schema, calculation or sharing requires a fresh calculation. After deliberate confirmation, pass `restart: true` (and `after` if known) to replace progress on the first successful new page. To abandon a generation without replacing it call `await budgets.discardRewrite(request, token)` from an owner-only POST. An obsolete token cannot discard a newer generation.
- The host keeps one private staging document per collection and scope, not an author-readable document. No staged fields go to watches, queries, services, sharing or row exports. A full store backup can include unfinished work. Stopping calls does not erase it. Successful publication, a successful one-shot rewrite or an explicit discard clears it. Staged page JSON is limited to the collection's byte budget. Cold validation, the final atomic save and recovery still operate on full documents.

## Recover records

**Source Undo never restores data.** Before a save crosses a step that refuses older code, Pi Pocket saves the prior rows, ids, revisions, sharing and history positions for **all collections in that save**. This includes which lists did not yet exist, even on a first save in an empty scope.

Separate saves in the same upgrade share one recovery point. For example, if both `orchards` and `fruit` declare a new `refuse` step, saving `orchards` first and `fruit` later lets you recover both together. Each collection keeps its state from just before its first inclusion, even if it appears again in a later batch. The time shown is when the point started. Each save and its point commit together, or neither does. The **combined** snapshot must fit in 16 MiB of compact UTF-8 JSON (64 MiB with a committed `large` collection in this scope). If it does not fit, the save fails and the previous point stays intact.

Only the latest point is kept per module per session, plus a separate one for app-wide records. At the start of a point, Pi Pocket notes the last `refuse` step declared for each collection in that scope. A save that crosses a refusal outside those targets **replaces** the point. Reloading, adding a `project` step, saving at the same version or a failed save does not replace it. For an older point without targets, Pi Pocket keeps the point on the next incompatible save unless an included collection now declares a later refusal. A fork inherits the session point with the current records. This is not a backup or a change log. There is no point for migrations already committed before the feature was installed.

1. Keep the current files and prepare code that declares the original histories. Keep a separate copy of any later work you need. To recover a session, open that session first.
2. As owner, open **Extensions**, select the drop-in and turn it off. Open **Recover records**, then **Check recovery point** for the session or for app-wide records.
3. Check the scope, time, collections, row changes, restored or revoked access and required versions. **Recover records…** opens a second confirmation. Cancel or go Back to keep the data. **Discard later writes** restores each listed collection to its own saved state in that scope. It removes the migration and **all later writes** to that collection, including sharing changes. This can give people access again. It consumes the point and cannot be undone.
4. Files and other scopes stay unchanged. Leave the extension off. Restore compatible code before turning it on. Keep every other committed declaration. Another session or fork can still require a newer version: keep that history or review that session separately. Enabling newer code can migrate the data again on the next save.

**If the sharing tree changed**, the preview counts and lists the saved access grants that recovery will remove. It shows each affected row id and the missing place or group id, or a group that no longer applies at that row’s place. Confirming leaves rows from missing places unplaced and removes only invalid group grants from the saved rows. A rename keeps the same id. Recreating a place or group with the same name does not restore its access. After recovery, use **Share** to move a row or grant access again.

The host rechecks the point, records, links, grants, ledger and owner at recovery. If the preview is stale, review again. If the host cannot verify a safe restore, it changes nothing. Keep the extension off and repair the cause rather than editing host documents.

## Keep an existing list

Use `web.adoptRecords` **instead of** `web.records` only for a list that your drop-in already owns. This bridge stays exclusive: one conversation list, the module's own routes, no managed grants. Use required scalar fields and additive `migrate` only. The bridge rejects `ops`, optional fields, enums and references. It has no managed recovery point; keep your existing backup and recovery procedure. The original document stays the sole source of rows, order and version 1 fields. No import, marker or change to its definition. The host keeps only the added fields by id and verification metadata in a second conversation document (the sidecar).

**Before the first save:** tell the owner that it binds the module across conversations. Afterward, the original code without the bridge cannot load, even through staged Undo. Undo of a first activation can still turn the module off and restore its old files, but it cannot make those files loadable. Do not downgrade to a host that lacks this check. Prepare a version with the bridge and just the version 1 declaration as a way back. Choose `project` only for independent additions. If you need unmodified original writers, do not adopt.

Check all these conditions:

- The document is a Pi Durable singleton, kind `x.<module>.<name>`, version 1, conversation scope, `latest` history, `current` fork, no migration. Its initial value is `{ rows: [] }`. Keep its original `checkpointWhen`. Do not change the token.
- The only property is `rows`, an array. Each row is `{ id, ...fields }`. Each `id` is a unique lowercase UUID v4, issued once and **never reused**. Version 1 describes exactly the other fields. All [record limits](reference/limits.md#versioned-records) apply.
- Retire **all** raw writers, including tools, timers and shared code. Move reads and edits to the same audience on bound [conversation routes](routes.md#bind-a-source-conversation). Keep any extra visibility and value checks you had. Names and validation prevent mistakes; they cannot prove who wrote an old document or stop trusted server code from changing it.

For example, in `readings.ts`, keep `Readings` exactly as the old module defined it. It stores `{ rows: [{ id, name, value }] }` at `x.readings.list`. See the [complete example](../examples/readings.ts).

```ts
if (typeof web.adoptRecords !== "function") {
    throw new Error("Update Pi Pocket for existing record lists.");
}

const list = web.adoptRecords("list", Readings, [
    { version: 1, fields: { name: "string", value: "number" } },
    {
        version: 2,
        fields: { name: "string", value: "number", note: "string" },
        migrate: { note: "" },
        earlier: "project",
    },
]);
```

On **each** request, pass the actual snapshot, not a copy, another token, or an empty fallback. A missing document gives `undefined`. Only a deliberate save can start the list in a new conversation.

```ts
const primary = await request.snapshot(Readings, request.conversation.id, request.context);
const page = await list.read(request, primary);
```

If `page` has `rows`, show them and keep `page.revision`. In the save handler get a fresh `primary` as above, then `await list.save(request, primary, revision, changes)` with the **displayed** revision. The host rechecks it and the primary inside the commit. It writes only the original fields to `Readings`. A removal deletes both parts. Even an empty list keeps its sidecar. A fork starts with both current documents.

**If `page` has `drift` instead of rows**, do not save. Read again first: the two reads can straddle an edit. If the mismatch persists, stop outside writers. Show the current primary from the permitted snapshot for review. Only if the person confirms that the same ids still mean the same things, send the displayed drift token to a separate, deliberate non-GET action. With that request's fresh snapshot, call `await list.reconcile(request, primary, drift)`. It keeps every surviving id's added fields and supplies committed defaults for new ids. It does not change the primary or advance the declaration. Never do it automatically.

If a previously saved id is missing, the primary vanished, or a document is unreadable, **stop**. Reconciliation will not discard fields or recreate lost rows. Restore a verified matching source through your existing recovery procedure, keeping newer work. A content fingerprint cannot reconstruct data or detect an outside change that restored the same content. An absent and a newly stored empty list can look identical inside a commit. Never change or retire host documents: if someone removed a sidecar before a fresh read, the host cannot distinguish that from an untouched conversation.

## What stays

- A load, a read, a staged check and Undo never migrate records. The first successful save of a new version binds its complete declaration for this drop-in and updates **only the collections saved in the addressed scope** in one Pi Durable commit. Until a save, new steps are not recorded. Untouched conversations can still have older rows. A fork starts with the current list; there is no rewind history for it.
- Re-enabling the same file needs the same history. The app-wide ledger holds schema metadata, not rows. App-wide rows have their own documents and do not fork or disappear with a conversation. Turning off or removing the module does not reset it. Conversation rows follow ordinary conversation storage; do not assume that cleanup removes schema metadata or erases old bytes. A module is trusted server code, not isolated from other modules. Keep secrets out.
- An incompatible change fails before the switch. A [staged](customize.md#change-several-files-as-one) refusal leaves the live sources in place. An ordinary bad save can leave incompatible code on disk. The old version keeps running **until restart**; then this module fails. Restore the matching declaration and save again. Undo never takes back a committed change to data.

See [web.records](reference/web.md#records) and [limits](reference/limits.md#versioned-records). The repository has both versions in `test/records/`.

# Versioned records in a drop-in

Since 1.0.0 · Experimental

A drop-in can keep a small list with each conversation. The host checks the schema before the module goes live, supplies defaults to earlier data and keeps later fields when compatible older code writes. Start a list with `web.records`, or [keep an existing list](#keep-an-existing-list) with `web.adoptRecords`. Neither converts an existing document or lets a module change Pi Pocket's data.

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
- Only the module's live [conversation route](routes.md#bind-a-source-conversation) can use the original request. The host binds the source, person and access. A save requires a non-GET route with `owner` or `steer` access, current steering rights and the turn. A viewer can read through `view`; an invite to one session reaches no route.
- A stale revision, including after a server module reload, gives 409. Read again and reconcile with the person's work. Do not retry blindly. Keep edits on an error. An invalid field or change gives 400. A storage or format failure is **not an empty list**.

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

The running code can lag behind storage only when **every** missing step says `project`. This is not a downgrade. No rename, type change, removal or rewrite of history. Keep field meanings, the drop-in filename and the set name stable.

## Keep an existing list

Use `web.adoptRecords` **instead of** `web.records` only for a list that your drop-in already owns. The original document stays the sole source of rows, order and version 1 fields. No import, marker or change to its definition. The host keeps only the added fields by id and verification metadata in a second conversation document (the sidecar).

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

- A load, a read, a staged check and Undo never migrate records. The first successful save of a new version binds its complete declaration for this drop-in and updates **only the source conversation** in one Pi Durable commit. Until a save, new steps are not recorded. Untouched conversations can still have older rows. A fork starts with the current list; there is no rewind history for it.
- Re-enabling the same file needs the same history. The app-wide record of it holds schema metadata, not rows. Turning off or removing the module does not reset it. Conversation rows follow ordinary conversation storage; do not assume that cleanup removes schema metadata or erases old bytes. A module is trusted server code, not isolated from other modules. Keep secrets out.
- An incompatible change fails before the switch. A [staged](customize.md#change-several-files-as-one) refusal leaves the live sources in place. An ordinary bad save can leave incompatible code on disk. The old version keeps running **until restart**; then this module fails. Restore the matching declaration and save again. Undo never takes back a committed change to data.

See [web.records](reference/web.md#records) and [limits](reference/limits.md#versioned-records). The repository has both versions in `test/records/`.

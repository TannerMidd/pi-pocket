# Knots in a drop-in

Since 1.0.0 · Experimental

A **knot** is a typed object that people share: a document, a board, a poll. It has a name, an owner, a place in the app's sharing tree, roles, and a small summary. A **knot type** says what one kind of knot can do. Pi Pocket keeps the knot's envelope and decides who may do what; your module keeps the payload and runs the actions.

Knots are there only while the depth feature `universalKnots` is on (the default). Check for each member first:

```ts
if (typeof web.defineKnotType !== "function" || web.knots === undefined) {
    return; // Knots are off on this server.
}
```

## Declare a knot type

In `acme-docs.ts`, inside the default export:

```ts
const documents = web.defineKnotType({
    name: "document", // the type is acme-docs.document
    schemaVersion: 1,
    title: "Document",
    description: "A text document.",
    category: "content",
    interfaces: ["cap:text-document"],
    summaryFields: { words: "number" },
    capabilities: {
        read: { label: "Read", atLeast: "viewer" },
        comment: { label: "Comment", atLeast: "participant", implies: ["read"] },
        edit: { label: "Edit", atLeast: "editor", implies: ["comment"] },
    },
    actions: {
        read: {
            capability: "read",
            replay: "safe",
            handler: async ({ knot }) => loadText(knot.id),
        },
        comment: {
            capability: "comment",
            replay: "unsafe",
            handler: async (ctx, input) => addComment(ctx, input),
        },
    },
    storage: { mode: "envelope" },
});
```

A module declares only its own types, `<module>.<name>`; `pocket.*` is the app's. Declare each type once, while the module loads. When the module goes off, its knots stay, with `available: false`: queries still list them, and their actions answer 503 until the module comes back.

The host runs an action only when the caller's role gives its capability. Your handler never decides who may call it. `ctx.principal` says whether a person or an agent acts, and `ctx.request` is the request or tool call, when there is one. A `GET` route runs only an action with `replay: "safe"`: a browser can send a `GET` again. `ctx.updateSummary` reads the role again through the same `throughPlaceId` as the action.

## Roles

| Role          | From the sharing tree                           | Can, by default                          |
| ------------- | ----------------------------------------------- | ---------------------------------------- |
| `viewer`      | `read`                                          | Read the knot and its live stream        |
| `participant` | `participate` (an overlay on a `read` edge)     | Comment, vote, change shared state       |
| `editor`      | `edit`                                          | Edit, make knots in the place, move them |
| `admin`       | `manage`, the knot's owner, or the server owner | Share, archive, delete                   |

A knot's place passes its roles to the places below it. Opened through a place below its own, a knot gives at most `participant` there. Someone with no role gets 404, never 403.

An agent acts with **the lowest role** of the person who asked and of everyone else who sees the session. A capability with `for: "people"` is never an agent's.

## Use knots

`web.knots` takes the request of your own route, or a running tool call. Each call checks the live role:

```ts
web.route("GET", "/read/:id", (request) => web.knots.invoke(request, request.params.id, "read"), {
    access: "view",
});
```

`query` lists the knots the caller can read (by type, interface, place, summary, or text). `create`, `move`, `archive`, `remove`, and `setGrant` change one. `link`, `links`, and `unlink` connect knots with a kebab-case `rel`, such as `blocks`: a caller sees a link only when it can read both ends.

## Keep the payload in your own store

With `storage: { mode: "store" }` and [`web.store`](reference/web.md#store), write your rows and the knot's summary in one step. After a crash, the host finishes the summary itself, with no module code:

```ts
const op = `save-text:${crypto.randomUUID()}`;

await documents.updateWithStore(request, id, store, op, async (tx) => tx.put(texts, row), {
    words,
});
```

Give each operation its own `op` id, such as a new UUID for each save. The host records each id once: an id that it saw before (one that waits, was applied, or was refused) gets a 409, and nothing is saved. A retry of the same save with the same id is refused too: make a new id for each try.

`removeWithStore` deletes the rows and the knot the same way. Without a store, `lifecycle.onDelete` cleans up after a delete; the host runs it again until it succeeds.

## Limits

Since beta 5, knots are indexed records. One server keeps at most 100,000 knots, 100,000 links and 100,000 grant rows, and one knot has at most 256 links and 256 grants. A knot's name, description, summary (at most 8 fields) and storage reference each hold at most 4,096 bytes; a write over a limit is refused with the limit's name. A query uses an index for each way that a caller can see a knot, and then checks the caller's role again for each knot.

- **Writes near the cap are slower.** Each table is 1 Durable document in memory, and a commit costs time in proportion to its size: at 100,000 knots, a write takes about 60 to 170 ms. Reads stay fast (a query's p95 was 1.2 to 5.1 ms at the cap), because the indexes narrow each query. A typical knot takes about 291 bytes, so 100,000 knots take about 29 MB of the 32 MiB of a table.
- **The owner's full list reads every knot.** The server owner is an admin of every knot, so the owner's query with no type and no place reads them all. A query by type or place, and every query of another person or of an agent, reads only the knots that its indexes reach. As the owner, filter by type or place.

Keep large sets of rows in your own tables, and make a knot for the things that people share.

## Live knots

With `liveHub: true`, people can open `/api/knots/:id/stream`: they get `ready`, everyone's `presence`, the knot again when it changes (`knot`), and your events. Send one with `documents.publish(id, "moved", { card: 3 })`. A person who loses the knot gets `closed` at once.

## Show knots

The app's Mesh points are `pocket.knot.view`, `pocket.knot.card`, `pocket.knot.make`, `pocket.knot.actions`, and `pocket.place.view`. Contribute with the knot type or an interface as the `key`. When no contribution fits a knot, or one fails, the host draws its knot inspector: the envelope, the summary and the links, roles and grants only for a manager, and the actions with `inspector: true`. A module's page can read these points with [`pocket.usePoint`](reference/pocket.md#usepoint).

## Widgets

Saved widgets are knots of the type `pocket.html-widget`, with their `thg_` ids. They keep their own sharing and `/api/things` in this release.

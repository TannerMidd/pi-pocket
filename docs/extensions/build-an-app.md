# Build an app

This guide builds **Notes**, a shared list that Pi can read, with all 8 concepts of [the author's model](model.md). The whole app is in [`docs/examples/notes/`](../examples/notes/notes.ts). Read the model page first: this guide does not explain the concepts again.

## 1. Make the module

```sh
pi-pocket plugin new notes
```

This writes a folder that is also a drop-in folder:

```text
notes/
  notes.ts            the server entry
  notes.js            the browser entry
  notes/pocket.json   the manifest
  plugin.test.mjs     a test of the routes, for plugin test
```

Notes puts its browser entry in its own folder (`notes/index.js`) and adds an agent entry (`notes/agent.ts`). Move the files, and change the manifest to match. `pi-pocket plugin check notes` checks the files and prints the manifest. It runs none of your code.

## 2. Say what the app is and needs

The manifest is the only place that says what the module is and needs. The owner's card is drawn from it, and the host refuses code that asks for more.

```json
{
    "name": "notes",
    "app": "notes",
    "api": 3,
    "server": "notes.ts",
    "browser": { "entry": "notes/index.js", "access": "view" },
    "agent": {
        "entry": "notes/agent.ts",
        "tools": ["open_notes"],
        "reads": { "notes": { "fields": ["title", "done"], "tools": ["open_notes"] } }
    },
    "data": {
        "tables": {
            "notes": {
                "version": 1,
                "fields": { "id": "str", "title": "str", "done": "bool", "at": "int" },
                "indexes": { "recent": ["at"], "open": ["done"] }
            }
        }
    }
}
```

| Key       | What it says                                                                                              |
| --------- | --------------------------------------------------------------------------------------------------------- |
| `name`    | The module's name: the file `notes.ts`, the routes under `/api/x/notes/`, the tools `notes__…`.           |
| `app`     | The app that the first card proposes. It is not an identity: the host gives the key.                      |
| `api`     | `3`: the version of the manifest. The extension API stays 2 ([API versions](reference/api-versions.md)).  |
| `browser` | The browser entry, and whose tabs load it: `owner` (the default, as for `web.client`), `steer` or `view`. |
| `agent`   | The agent entry, its tools, and what those tools may read.                                                |
| `data`    | The tables. A field is `str`, `int`, `num`, `bool` or `json`, or `{ "type": …, "optional": true }`.       |

The host starts the browser and agent entries that the manifest names, with its options: the server entry does not start them.

Other keys, when you need them: `knots` (inspector options of knot types), `requires` and `provides` (services), `companions` (other members of the app and their exact sources), `build` (native code) and `pip`.

## 3. The server entry

The server entry runs once, in the server, with the owner's rights. Notes has 2 routes: anyone who can view the app lists the notes, and the owner adds one.

```ts
export default function setup(_host: Host, web: Web) {
    const notes = web.data.table<Note>("notes");

    web.route("GET", "notes", (request) => notes.query(request, { orderBy: ["-at"], limit: 50 }), {
        access: "view",
    });
    web.route("POST", "notes", (request) => {
        const { title } = request.body;

        if (typeof title !== "string" || !title.trim()) {
            throw web.error(400, "Give the note a title.");
        }

        return notes.put(request, { id: crypto.randomUUID(), title, done: false, at: Date.now() });
    });
}
```

- Each call takes the request (or the running tool call) as its first argument. The host checks access with it before a write.
- Get the table while the module loads, but do not read it then: the call rejects until the module is live. Put such work in `web.data.onReady(fn)`.
- To write several tables together, use `web.data.transaction(request, (tx) => { tx.put(a, row); tx.put(b, other); })`. They all go in, or none does.
- A route with `access: "view"` reads and never writes: a write there answers 403. A route that writes has the owner's default access, or `access: "steer"`.
- For work with no request (a runner, a timer), use `web.data.job(key, (tx) => …)`. Give a `key` when the work can run twice: a used key answers the first result again. In a job, `await tx.get(table, key)` and `await tx.query(table, { where, orderBy })` read with no request (a query only on an index).

## 4. The browser entry

The browser entry runs in each tab that loads it, with that person's rights:

```js
export default function setup(pocket) {
    pocket.launcher({
        id: "open-notes",
        label: "Open notes",
        async run() {
            const { rows } = await pocket.api("notes");

            pocket.notify("info", `${rows.filter((row) => !row.done).length} open notes`);
        },
    });
}
```

`pocket.api` calls the module's own routes, so the route's rule decides who reads. To read a table directly, declare it in `browser.reads` and use `pocket.data.query`, `get` or `watch`. A table with no row grants is then read only in the owner's tabs. Do not await a read in `setup`: the trial refuses a setup that waits on the server.

To add to a screen, use `pocket.contribute(place, spec)` ([UI extension points](ui-points.md)). To replace a whole screen or the window, offer a view ([Views](views.md)): each person chooses it, and the app's look can choose it for the tab that turns the app on.

## 5. Pi's tool

The agent entry runs in each session's agent process. Its tools are the module's own tools, named in the manifest:

```ts
export default (ctx: AgentFacetContext) => ({
    tools: [
        {
            name: "open_notes",
            description: "List the notes that are not done.",
            parameters: { type: "object", properties: {} },
            replay: "safe",
            async execute() {
                const { rows } = await ctx.data!.table("notes").query({ where: { done: false } });

                return {
                    output: rows.map((row) => `- ${row.title}`).join("\n") || "No open notes.",
                };
            },
        },
    ],
});
```

`ctx.data` reads only what `agent.reads` declares: the `notes` table, its `title` and `done` fields, and only in `open_notes`. The host checks before the read and again before the answer: the tool call still runs, the person who asked may still steer, and the audience. `notes` has no row grants, so Pi reads it only when the owner alone sees the session. In a shared session the read is refused.

- `ctx.data` has no writes. A write goes through `ctx.serverCall` to your `web.agentRpc` handler, or through a knot action, so your own rules run.
- Sections and hooks have no tool call, so `ctx.data` refuses them. They use `ctx.serverCall`.
- A tool that the entry serves but the manifest does not list fails the load check. A listed tool that the entry does not serve answers `feature_unavailable`.

## 6. Share with other people

Notes shares through its route: anyone who can view the app reads the whole list. For rows that each go to some people, choose 1 of these:

- **Row grants.** Add `"share": "rows"` to the table. Each row has its own grants, and a per-row check admits agent and browser reads.
- **Knots.** Make each shared thing a knot ([Knots](knots.md)), and link the rows to it: `"reads": { "cells": { "fields": […], "knot": { "field": "notebook", "capability": "read" } } }`. A row is read only when the caller's lowest role gives `read` on its knot.
- **Your own rule.** Keep the rule in your route or `web.agentRpc` handler.

To make each list a knot, declare a knot type in the server entry. The host keeps the envelope and checks each role; your table keeps the notes, with the knot's id in a field:

```ts
const list = web.defineKnotType({
    name: "list",
    schemaVersion: 1,
    title: "List",
    description: "A list of notes",
    category: "content",
    summaryFields: { open: "number" },
    capabilities: {
        read: { label: "Read", atLeast: "viewer" },
        edit: { label: "Edit", atLeast: "editor", implies: ["read"] },
    },
    actions: {
        clear: {
            capability: "edit",
            inspector: true,
            danger: "Mark every note in this list as done?",
            handler: async (ctx) => {
                // … mark the list's rows done in the notes table …
                return ctx.updateSummary({ open: 0 });
            },
        },
    },
    storage: { mode: "envelope" },
});
```

A knot type gets the host's inspector for free: it shows an action only with `inspector: true`, and asks with the text of `danger` before it runs. The manifest says the same, so the card can show it with no code run:

```json
"knots": { "list": { "actions": { "clear": { "inspector": true, "danger": "Mark every note in this list as done?" } } } }
```

Only a person with the manage role sees the roles and grants there. An agent acts with the lowest role of the people in its session.

## 7. Test it

`pi-pocket/testing` runs a module with no server: in-memory tables, people, places and knots, and Pi's `ctx` with the declared reads.

```ts
import { testWeb } from "pi-pocket/testing";
import assert from "node:assert/strict";
import { test } from "node:test";
import setup from "./notes.ts";
import facet from "./notes/agent.ts";

test("Pi reads the open notes, only with the owner alone", async () => {
    const kit = testWeb({ folder: import.meta.dirname, module: "notes" });

    setup(kit.host, kit.web);
    await kit.ready();
    assert.equal((await kit.call("POST", "notes", { body: { title: "Milk" } })).status, 200);

    const [tool] = facet(kit.agent({ tool: "open_notes" })).tools;

    assert.equal((await tool.execute()).output, "- Milk");

    const sam = kit.person("Sam", "guest");
    const shared = facet(kit.agent({ tool: "open_notes", audience: [sam] })).tools[0];

    await assert.rejects(shared.execute());
});
```

- `kit.call(method, path, { as, body })` calls a route as the owner or as a person from `kit.person`.
- `kit.agent({ tool, audience, requester })` gives Pi's `ctx` for 1 tool call. `audience` lists the other people who see the session.
- `kit.place(name, grants)` makes a place with roles, for knots.
- `startTestServer()` opens a whole throwaway Pi Pocket with a scripted model, for a test through HTTP. `mapSource(url, folder)` lets a build fetch `url` from a local folder.

`pi-pocket plugin test notes --browser` runs `plugin.test.mjs` on a throwaway server and loads the browser entry in Chromium ([Testing](testing.md)).

## 8. Turn it on

Copy the folder's files into the drop-in folder (`~/.pi-pocket/extensions/`). Then, in a session, say "turn on Notes". Pi calls its change tool once:

```json
{ "kind": "change", "action": "apply", "app": "notes" }
```

The owner taps 1 card. It lists what runs where, who loads the browser part, the tools, what Pi may read, the tables and the look, from the manifest. It does not list each route. A later change that gives a route a wider access names it on its card. A card that adds a module to an app names the app and its members. If the app changes before the tap, the tap is void. The tab that tapped runs the trial and then shows the app. **Undo** in the notice takes the whole app back. When the change migrated a store table (a new `version`), Undo also puts the store back to its snapshot from before the change, and the rows saved since then are lost. So it asks with a card in the session first, also when Pi does the Undo. After a build update, the notice shows **Undo** too. It works offline.

On another device, or for another person: Appearance → **Use the Notes look**.

## 9. Change it later

Ask Pi for the change. Pi writes a draft, and it goes live after its trial. An edit that asks for more (a wider access, a new read, a new table, a new member) always needs a card, and so do new npm, gallery or built bytes.

The host checks this in 2 places, on every path: a direct save, a staged edit, Pi's change, a reload and a start.

- Before it imports the files, it compares their manifest with the one that the owner approved last.
- Before it publishes the loaded version, it compares what the version reaches with what the approved one reached: each route and its access, public pages, who loads the browser part, transcript, editor and screen access, the tools, the commands, PiP, the agent entry's services and subagents, and the store quota.

A version that reaches further is not published, and the version before keeps running. Its card names what is wider. An Undo goes back to the approved version that ran before the change, never to a held save. When that version asks for more than the approved baseline now, the Undo is checked like any other change. A change with no version to go back to has no Undo, and says so.

**Let Pi update this app** is on by default for an app of your own (drop-ins written in this Pocket): Pi's edits within the approved powers go live after their trial with no card, as do your own saves, and **Undo** always shows. It is off by default for an app from npm, the gallery or a build. The owner changes it for each app in Extensions; turning it on for an app from outside asks first. The app's server code runs with the owner's rights.

With the switch off, each edit asks with a card. A direct save of the app's files waits too: the version before keeps running, a notice names the file and the app, and a restart does not load the saved files. Only the card puts them live. After the tap, the tab tries the saved version first, and **Undo** puts back the version that ran.

An update reloads only the members whose files changed; the others keep running. The changed members go live 1 at a time, each after its trial. When 1 of them fails, each one before it goes back, so no member stays changed alone.

The host picks each table's storage the first time that it sees the table's name, and pins it for the table's life in `data-tiers.json` in the data folder. Stored data and the pin win over the rule: a later schema that needs the other storage is refused, never moved.

A schema changes only in additive steps: a higher `version` with new optional fields (`"optional": true`) or new indexes. Any other change, such as a removed or renamed field or a new type, is refused with `feature_unavailable`: this Pi Pocket has no migrations. Retire a table that you no longer use with `"data": { "retired": ["old"] }`: its name stays reserved and its rows stay.

## 10. From beta 4

Beta 4 modules keep working in beta 5. Beta 6 removes the beta 4 paths in the left column: move each module to this model before then.

| Beta 4                                          | Beta 5                                                           |
| ----------------------------------------------- | ---------------------------------------------------------------- |
| `web.records(name, …)`, `web.store({ tables })` | `web.data.table(name)`, with the schema in the manifest          |
| `withDurable(op, …)`, `updateWithStore`         | `web.data.transaction` or `web.data.job`: the host makes the ids |
| `web.client(file, { access, editor, screens })` | the manifest's `browser` block: the host starts its entry        |
| `web.agentFacet(entry)`, `ctx.serviceCall`      | the manifest's `agent` block, and `ctx.use`                      |
| A facet's read through `ctx.serverCall`         | `ctx.data`, with `agent.reads`                                   |
| `typeof web.store === "function"`               | nothing: every member is there                                   |
| 2 turn-on cards and Layout choices              | 1 card, with the look                                            |
| `host.loadNativeAddon(web, name)`               | `web.native(name)`, with `build.native` in the manifest          |

A table keeps its stored data and its storage: a beta 4 records collection or store table of the same name is the table. `pi-pocket plugin check` prints the manifest that the host derives for a beta 4 module, so you can save it and start from there.

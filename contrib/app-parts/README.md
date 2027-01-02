# App parts for the web

Build a page from named, replaceable views. Copy `app-parts.js` and `app-parts.d.ts` into your browser module's folder. The browser needs only the JS file. It imports the `preact` and `preact/hooks` supplied by Pocket. No install, new store or registry. Check `typeof pocket.pageHref === "function"` before using an addressed page on older hosts.

## The contract

Publish a declaration file with your view names, model and actions. For example, `saved.d.ts`:

```ts
import type { PageLinks } from "./app-parts.d.ts";

export type Section = "all" | "pinned";

export interface Saved {
    module: "saved";
    views: "list" | "tabs";
    model: { section: Section; count: number };
    actions: PageLinks<Section> & { home: () => void };
}
```

The `saved` module declares the views once in setup. Use `defineApp<Saved>` in TypeScript or this annotation in a JS module:

```js
import { defineApp, definePage, sections } from "./app-parts.js";

/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    const { h } = pocket;
    /** @type {typeof defineApp<import("./saved.d.ts").Saved>} */
    const define = defineApp;
    const { App, views } = define(pocket, {
        title: "Saved sessions",
        views: {
            list: {
                title: "List",
                component({ parts, model }) {
                    return h("section", {}, h(parts.tabs, {}), `${model.count} sessions`);
                },
            },
            tabs: {
                title: "Sections",
                component({ actions }) {
                    return h("a", { href: actions.href("pinned") }, "Pinned");
                },
            },
        },
    });
    const list = pocket.use("core:session-list");

    definePage(pocket, {
        id: "sessions",
        title: "Saved sessions",
        codec: sections("all", "pinned"),
        component({ route }) {
            const [, refresh] = pocket.useState(0);

            pocket.useLayoutEffect(() => list.subscribe(() => refresh((n) => n + 1)), []);

            const section = route.value;
            const count = list
                .get()
                .sessions.filter((row) => section === "all" || row.pinned).length;
            const { go, replace, href } = route;

            return h(
                App,
                {
                    target: section,
                    model: { section, count },
                    actions: { go, replace, href, home: pocket.openHome },
                },
                h(views.list, {}),
            );
        },
    });
    pocket.launcher({ id: "list", label: "Saved sessions", page: "sessions" });
}
```

`App` also works inside a workspace or panel without a page. Supply plain objects: the model is frozen one level, actions must be own string-keyed functions. All views get `AppView<Saved>`: the model, target-bound actions, all named `parts`, and Pocket's own `pocket`, `slot` and `BuiltIn`. Draw a part without props. Do not draw a view inside itself. `each: true` remounts that part when `target` changes. Keep drafts in the app, not in a replaceable view. A retained action returns `undefined` after its target leaves; it does not cancel a request that already started.

## Another plugin

Copy just the two declarations `app-parts.d.ts` and `saved.d.ts` beside this plugin's `index.js`. Use their exact `.d.ts` names in type-only comments: the application check includes relative paths in comments and must find both files in this folder. No runtime import from the first plugin. The type checks the full point name and the replacement's props. The host still owns the person's choice, Undo and failure fallback. Types do not validate a different installed revision at runtime. Keep the point name for compatible additions. For an incompatible change to a view's props, give the new view a new name, such as `shelf.row-v2` instead of `shelf.row`. An old contribution then waits for its own point; it does not get the new props.

```js
/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    /** @type {import("./app-parts.d.ts").ContributeTo<import("./saved.d.ts").Saved>} */
    const contribute = pocket.contribute;

    contribute("saved.tabs", {
        id: "switch",
        title: "Section switch",
        component({ model, actions }) {
            const next = model.section === "all" ? "pinned" : "all";

            return pocket.h("button", { onClick: () => actions.go(next) }, `See ${next}`);
        },
    });
}
```

## When another module can change under an open page

A method can keep its name and type but change its meaning. For example, a button says **Pin Zebra**. Shelf used to take a session id. Now it takes a shortcut number. Session 6 is Zebra, but shortcut 6 is Alpha. Checking that `pin` is a function, even on each press, can pin Alpha.

For a browser service like this, copy the optional `peer.js` and `peer.d.ts` beside the **consumer**. The provider needs neither file. Agree on a public type, for example:

```ts
interface Shelf {
    module: "shelf";
    api: 1;
    methods: {
        read(): { title: string; rows: { id: number; title: string }[] };
        pin(id: number): void;
    };
}
```

- **Offer** a fresh `pocket.provide(Object.freeze({ api: 1, read, pin }))` in each setup. `PeerService<Shelf>` types the object if you want it. Use plain objects with own functions, not getters. Put data behind reads. Keep `api` for compatible additions. Change this positive integer when an argument, a result or its meaning breaks compatibility. It is not the host's `pocketApi` or the version of the helper.
- **Look up** `peer<Shelf>(pocket, "shelf", 1, { read: true, pin: true })` in the drawing. In JS, use `/** @type {typeof peer<Shelf>} */ const lookup = peer;` and call `lookup(…)`. Name all the methods you need. The answer is `undefined` for a missing service, another `api` or a missing method. Show that this part is unavailable. Subscribe with `pocket.useLayoutEffect(() => pocket.onService("shelf", refresh), [])` so it comes back by itself.
- **Act** with the method from the drawing or choice the person saw. Do not fetch a new method for an old choice. If the service or that method changed, the call throws `PeerUnavailableError` (`code: "PEER_UNAVAILABLE"`) **before** dispatch, even for an async method. Catch it around the call, refresh and ask the person to choose again. Do not retry automatically. Other errors and return values pass through. This cannot cancel work already started. Keep the target in `App` and discard late replies for a target that left.

This checks compatibility, not access, argument types, returned data or an author's versioning discipline. It does not change ordinary `pocket.use` or protect a consumer that does not opt in. It does not adapt between versions.

To change a service and keep its old readers working, its author can offer both versions side by side: [VERSIONS.md](VERSIONS.md). This is an agreement between authors. Pocket does not check or convert anything.

### Try Reading notes and Shelf

Copy [Reading](examples/reading/index.js) to `reading/index.js` with `app-parts.js`, `app-parts.d.ts`, `peer.js` and `peer.d.ts` in `reading/`. Copy [Shelf](examples/shelf.js) beside that folder. Register them in **separate** modules `reading.ts` and `shelf.ts`, respectively:

```ts
// reading.ts
export default function reading(_host: unknown, web: import("pi-pocket").Web) {
    web.client("reading", { access: "owner" });
}
```

```ts
// shelf.ts
export default function shelf(_host: unknown, web: import("pi-pocket").Web) {
    web.client("shelf.js", { access: "owner" });
}
```

Open **Reading notes** from the launcher. The note is temporary. With Shelf on, pick a session and pin it in the real session list. Without Shelf the note still works. Neither module adds a route or sends anything.

In a checkout, `node --test --test-concurrency=1 test/app-peers*.test.ts` checks the scripts separately and exercises the switches in headless Chromium. Only the test enables these examples for a whole-app guest so a second person can keep typing through the owner's change and Undo.

## Address state

`definePage` returns `href(value)`, `go(value)` and `replace(value)` for your page. Its component gets the same functions and the parsed `route.value`, plus Pocket's `close`. With a `draftVersion` in the page's spec, it also gets Pocket's own `useDraft` for unsaved words, which stay through the page's own links and its next version. Use it in the page, not in a replaceable view, and give it a fallback for older clients: `useDraft = (_, initial) => pocket.useState(initial)`. Use `href` for a normal link, `go` for a history step and `replace` for a correction. Only the current Home or session is addressable, not an arbitrary host or session. No sign-in or access travels with the link.

`sections` makes a codec for fixed public names: the first is the start, encoded as the empty piece. Or supply `PageCodec<State>` with `parse(piece)` and `format(value)`. The host escapes and bounds the string. The codec must accept `""` as its start and return `undefined` for unknown input. A malformed piece falls back to the start. Do not dispatch an action from an address. Use **only non-sensitive public UI keys**: never session text, user names, raw notes, credentials or access tokens. Fragments persist in copies and browser history.

For levels inside one page, such as a document, its version and a tab, see [routes.md](routes.md). It is a recipe to copy for two fixed public document keys, not a general router.

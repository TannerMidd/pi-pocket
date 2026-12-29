# Points and services

A browser module can let other modules extend it. It defines a **point**: a place with a name. Any module can contribute to it. A module can also offer a **service**: an object that other modules call. Pi Pocket's own modules use the same functions as yours. All of this is unreleased and experimental ([API versions](reference/api-versions.md)).

## Define a point

```js
export default function setup(pocket) {
    const { html } = pocket;

    pocket.definePoint("row", { mode: "slot", title: "Task row", default: Row });
    pocket.definePoint("action", { mode: "list", title: "Task action" });
    pocket.page({ id: "tasks", title: "Tasks", component: Tasks });

    function Row({ task }) {
        return html`<p>${task.name}</p>`;
    }

    function Tasks() {
        const TaskRow = pocket.usePoint("tasks.row");
        const actions = pocket.usePoint("tasks.action");
        const task = { id: 1, name: "Write the docs" };

        return html`
            <${TaskRow} task=${task} />
            ${actions.map(
                (each) =>
                    html`<button key=${each.id} onClick=${() => each.run(task)}>
                        ${each.title}
                    </button>`,
            )}
        `;
    }
}
```

The app adds the module's name: `row` in the module `tasks` is `tasks.row`. The mode says how many contributions the point draws:

- **`slot`** draws one. `usePoint` gives a component. It is the one that the person chose, or else the point's `default`.
- **`list`** draws all, in the order of the modules. `usePoint` gives an array. `before` and `after` in a contribution move it.
- **`keyed`** draws one for each key, such as a file type. `usePoint` gives `get(key)`, `all(key)`, and, in the point's own module, `choose(key, id)`.

A `default` is a component, or the name of a contribution: `"ext:<module>:<id>"`. Turning a module on never changes what a `slot` draws. Only the person's choice, or the point's owner, does that.

`validate` can refuse a contribution. It gets its `id`, `module`, `title`, `keys`, and `data`, and whether it `draws` and `runs`. Return a reason, or throw. A refused contribution is left out, and the others stay.

## Contribute

```js
pocket.contribute("tasks.action", {
    id: "done",
    title: "Done",
    run: (task) => pocket.notify("info", `${task.name} is done`),
});
```

- Give a `component`, a `run` function, or plain `data`. A `slot` and a `keyed` point need a `component`, and a `keyed` point a `key` too.
- The order of loading does not matter. A contribution waits until its point is there, and shows again when the other module comes back.
- The component gets the props that the point's owner gives, and `pocket` (yours), `slot`, and `BuiltIn`, which draws what would show without yours.
- The app's own [views](views.md) are points too: `pocket.contribute("home", spec)` does the same as `pocket.view({ slot: "home", ...spec })`.

`contribute` returns `{ update, remove }`. When the module goes, all that it added goes.

## Offer a service

```js
// In the module "tasks":
pocket.provide({ count: () => tasks.length });

// In another module:
const count = pocket.use("tasks")?.count() ?? 0;
const stop = pocket.onService("tasks", () => console.log("tasks came, changed, or went"));
```

A module offers one service, from when it is set up. Ask with `use` each time: do not keep the object, because the other module can go or change. The app draws again when a service comes or goes, so a component can read it as it draws.

The app offers `core:sessions`, the facts of the session that the tab shows. `get()` gives a frozen object, and `subscribe(run)` hears of a change. It has only what the person can already see. See [`ShownSession`](reference/pocket.md#shownsession).

It also offers `core:home`, for a home screen of your own: facts, how a session's row looks, and what the buttons open. Each action checks the person's role again. See [`HomeService`](reference/pocket.md#homeservice).

For a session list of your own, it offers `core:session-list`: each session's facts, and what the list does with sessions, such as archive or pin. The app draws a call that waits, and answers it: `Ask` is a place for that. See [`SessionListService`](reference/pocket.md#sessionlistservice).

## The session list's points

The app's session list is a module, `pocket-sessions`. These are its points:

| Point                    | Mode   | Draws                                            | Props              |
| ------------------------ | ------ | ------------------------------------------------ | ------------------ |
| `pocket-sessions.header` | `slot` | the list's name, and New                         | `model`, `actions` |
| `pocket-sessions.search` | `slot` | the search, and modules' filters                 | `model`, `actions` |
| `pocket-sessions.tabs`   | `slot` | the tabs                                         | `model`, `actions` |
| `pocket-sessions.rows`   | `slot` | the groups, the rows, and the bar of a selection | `model`, `actions` |
| `pocket-sessions.index`  | `slot` | the index of sessions                            | `model`, `actions` |
| `pocket-sessions.row`    | `list` | something on each row, beside its title          | `session`          |

`model` and `actions` are those of the [view `sessions`](views.md#sessions-the-session-list), and `session` is a [`SessionFacts`](reference/pocket.md#sessionfacts). A row is a button, so put nothing to press in `pocket-sessions.row`:

```js
pocket.contribute("pocket-sessions.row", {
    id: "branch",
    title: "Branch",
    component: ({ session }) => session.branch && html`<small>${session.branch}</small>`,
});
```

To take the place of the whole list, contribute to `sessions`. To leave sessions out of it, use [`pocket.sessionFilter`](reference/pocket.md#sessionfilter). While the module is off, or cannot load, the app draws a plain list.

## When one fails

What you get from `usePoint` is guarded. When a contribution throws, the app says so in a notice, and only that one is left out:

- A person's choice in a `slot` falls back to the default, and that to the `fallback` prop that you give the component.
- A component in a `list` or a `keyed` point draws its `fallback` prop, or nothing.
- A `run` that throws says so in a notice.

`usePoint` gives `null` when no module defines the point. In [safe mode](browser-modules.md#safe-mode), no browser module loads.

Browser modules are not isolated from one another. The guards keep a mistake in one place. They are no protection from code that you do not trust.

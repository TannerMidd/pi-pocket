# Points and services

Mesh Architecture has two ways for modules to work together. **Contribute to a point** to add to a place or replace a drawing. **Use a service** to call another module. You do not import its code. The same calls work inside a shipped module and a drop-in. These APIs are experimental since 1.0.0 ([API versions](reference/api-versions.md)).

Browse the [UI extension points](ui-points.md) for the names, choices and contracts of shipped views and screens.

| What you want                  | What to write                                                                                                                                                                                                                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Change an existing part        | Find the [target](customize.md#find-the-owner-first), then `pocket.contribute(target, { id, title, component })`. For a whole [view](views.md), a child like `pocket-home.welcome` or a [screen](#existing-screens), only the target and its props change. |
| Let other modules add to yours | `pocket.definePoint` gives you the component to draw. Anyone can contribute, including you.                                                                                                                                                                |
| Call a service                 | Ask with `pocket.use(name)` each time. The other module calls `pocket.provide(object)`. On the [server](services-settings.md#services), use `web` instead of `pocket`.                                                                                     |

## Define a point

Here the Tasks module offers a row and a place for actions. It needs no lookup or loop to draw either:

```js
export default function setup(pocket) {
    const { html } = pocket;
    const { Component: Row } = pocket.definePoint("row", {
        mode: "slot",
        title: "Task row",
        default: ({ task }) => html`<p>${task.name}</p>`,
    });
    const { Component: Actions } = pocket.definePoint("action", {
        mode: "list",
        title: "Task actions",
    });

    function Tasks() {
        const task = { id: 1, name: "Write the docs" };

        return html`<${Row} task=${task} /><${Actions} task=${task} />`;
    }

    pocket.page({ id: "tasks", title: "Tasks", component: Tasks });
}
```

The app adds the module name: the returned `id` for `row` is `tasks.row`. Define the point once during setup. Draw its `Component` with the props you want others to see:

- **`slot`** draws one: the person's choice or the point's `default`.
- **`list`** draws all components, in module order. `before` and `after` can move one. A contribution with only data or a function has no drawing.
- **`keyed`** draws the choice for one key, or the owner's contribution for it: `h(Cell, { forKey: "text", task })`. The point consumes `forKey`; the component gets `task`.

Pass `fallback` for a missing drawing. In a list it also stands in for each failed component. For your own ordering, tabs, buttons that call `run`, or a key picker, read the same point with [`pocket.usePoint(id)`](reference/pocket.md#usepoint) in a component. It gives a component for a slot, entries for a list, or `get(key)`, `all(key)` and (for the owner) `choose(key, id)`. This older path still works. If you also support older hosts, check that the definition has `Component` before using it.

A `default` is a component, or the name of a contribution: `"ext:<module>:<id>"`. Turning a module on never changes what a `slot` draws. Only the person's choice, or the point's owner, does that. While a chosen view of a `slot` is there, Appearance → **Layout** lists the point by its title, with **Reset**. The same is true for the app's own selectable `core:` slots and for each tool whose [card](#tool-cards) was chosen. A point with no such choice is not in the list.

`validate` can refuse a contribution. It gets its `id`, `module`, `title`, `keys`, and `data`, and whether it `draws` and `runs`. Return a reason, or throw. A refused contribution is left out, and the others stay.

When the owner [asks Pi to apply a drop-in](customize.md), `apply_customization` chooses its first available non-default view for each module's `slot` it contributes to, such as `pocket-home.welcome`. This also applies to `core:` slots marked selectable and to each [tool card](#tool-cards) key the module offers. The 2 [Files actions](#replace-the-files-actions) opt in separately. It does not choose other actions, companion-only slots, lists or other keyed points. Undo restores only the choices that changed and have not changed again.

## Contribute

```js
pocket.contribute("tasks.action", {
    id: "show",
    title: "Show task",
    component: ({ task }) =>
        pocket.html`<button onClick=${() => pocket.notify("info", task.name)}>Show task</button>`,
});
```

- Give a `component`, a `run` function, or plain `data`. A `slot` and a `keyed` point need a `component` ([Find](#change-how-find-matches) and [command destinations](#change-command-destinations) can take `data` in its place), and a `keyed` point a `key` too.
- The order of loading does not matter. A contribution waits until its point is there, and shows again when the other module comes back.
- The component gets the props that the point's owner gives, and `pocket` (yours), `slot`, and `BuiltIn`, which draws what would show without yours.
- The app's own [views](views.md) are points too: `pocket.contribute("home", spec)` does the same as `pocket.view({ slot: "home", ...spec })`.

`contribute` returns `{ update, remove }`. When the module goes, all that it added goes.

## Share a contract

To replace protected control bodies without receiving privileged actions or text, see [`core:controls`](screen-replacements.md#host-control-trees). Each control has a separate local choice.

A literal target gives the editor its props through [`PointMap`](reference/pocket.md#pointmap). For example, `pocket.contribute("pocket-sessions.row", …)` supplies `session`. To do the same for your point, publish the props in a declaration file. The module name here is `tasks`:

```ts
// The tasks publisher's contract.d.ts
import type { ContributionSpec } from "pi-pocket";

export type TaskProps = { task: { id: number; name: string } };

declare module "pi-pocket" {
    interface PointMap {
        "tasks.action": ContributionSpec<TaskProps>;
    }
}
```

Use `TaskProps` with `definePoint<TaskProps>` in a typed source. Expose the declaration to the consumer's editor, not to the browser. In a checked JavaScript consumer, with the publisher's types available during development:

```js
/** @import { TaskProps } from "@example/tasks/contract" */
/** @param {import("pi-pocket").Pocket} pocket */
export default function setup(pocket) {
    pocket.contribute("tasks.action", {
        id: "number",
        title: "Task number",
        component: ({ task }) => pocket.h("span", null, task.id),
    });
}
```

If the publisher removes `id`, `tsc --checkJs` reports that use. The import is a comment. No other module's script runs. This is an editor check, not a live compatibility check. Keep `validate` for runtime requirements. For an unknown or dynamic name, the existing explicit `contribute<TaskProps>` still works.

## An app of named views

For a page, workspace or panel with several replaceable views, the web package includes `contrib/app-parts/`. Copy `app-parts.js` and `app-parts.d.ts` into your browser folder. Its README shows how an app and a separate contribution share typed models, actions and parts. Each named view is an ordinary `slot` point. `definePage` adds an app-owned codec for [pages with an address](browser-modules.md#pages-with-an-address), not another router.

## Agent Board

With [Agent Board](../extensions.md#built-in-starter-agent-board) on, contribute to `agent-board-starter.layout` to replace the layout of the owner's existing page. This `slot` is for a trusted browser module: it sees private thread summaries. Keep the client owner-only. [Apply the drop-in](customize.md) to choose it in this browser. No other page, tool or route is needed.

```js
export default function setup({ contribute, h }) {
    contribute("agent-board-starter.layout", {
        id: "reader",
        title: "Thread first",
        component: ({ model, parts, BuiltIn }) =>
            model.wide ? [h(parts.Detail), h(parts.List)] : h(BuiltIn),
    });
}
```

Render `BuiltIn` or mount each part once without props. `List` includes search, filters, import and posting. `Detail` has the thread, replies and feedback controls. On narrow screens the detail covers the list when open. The board owns navigation, drafts, read marks, confirmation and all writes.

The frozen `model` gives `wide`, `selected` (thread ID or `null`), `query`, `show`, `area`, `status`, and `items` (all threads, newest activity first). Each item has `id`, `label` (title or excerpt), `kind`, `area`, `status`, `at` (last activity in milliseconds), `replies` (count) and `unread`. Use `actions.open(id)` to open a known thread, `actions.back()` to return to the list or `actions.search(text)` to start a search with filters reset. Use the current render's actions, not a saved copy. No import file or transport is passed to the view.

## Existing screens

To change a page, sheet or panel **where it already opens**, contribute to `screen:<module>:<kind>:<id>`. Use the registering module's name, `page`, `sheet` or `panel`, and its registered id. A title is not an id. The slot exists while that module registers that screen. [Discovery](customize.md#find-the-owner-first) lists candidates and the host's explicit exceptions. It does not open or enable them.

When [discovery](customize.md#find-the-owner-first) lists `composition`, the screen takes a second, independent choice alongside its component. `alongside` names what to contribute: `data` (a rule) or `behavior` (a plan). Use separate contributions to the **same** target. When `differentModules` is true they must also come from different modules. Neither choice gives the other any new props or access.

- **Add beside a body** that others can change too: use [a layer](#layers), not a view.
- **Independent Web body.** Read [`replacement` in discovery](screen-replacements.md). A scoped client can opt into `contract: 2` on the same target to replace the controls, not just rearrange them. The person must choose the drawing after the local disclosure. For protected flows use a [host-rendered layout and a separate navigator](screen-replacements.md#change-the-organization-of-reviews). The control and data limits below apply to the original contracts.
- **Another module's own screen.** It can publish facts, actions and parts of it, in versions: [give the version](#publish-a-screen-of-your-own) as `contract` to get them. Without that, wrap the body as below.
- **Wrap an existing body.** Draw `BuiltIn` exactly once. The host keeps the frame, Back and recovery. `model` contains `module`, `kind`, `id`, `title` and `conversationId`. Panels add `beside` and `leaving`; sheets can have `sessions` (ids). There are no private opening props. `actions.close()` belongs to this instance. For example, `screen:session-tags:sheet:edit` lets you put instructions above the real editor. It cannot save tags: no `actions.api`, borrowed credentials or rights to the other module's routes.
- **Launcher results** (`screen:core:panel:launcher`, web). To add a command, use `pocket.launcher`. To rearrange the results of Ctrl/⌘+K, use [`LauncherScreen`](reference/pocket.md#launcherscreen). `model.results` gives each ordinary result an opaque `id`, a `kind` (`session`, `widget`, `action` or `theme`) and a `position` from 1. Render `BuiltIn` or each `parts["result:" + id]` once. The app supplies real options. Group them with `role="group"` and an accessible name, in keyboard order. `model.activeId` is the selected result or `null` for a reserved command. On a press, call `actions.choose(id)`, `clear()` or `close()`. Only ordinary navigation commands are delegated, never management, changes to sessions or commands of other modules. The app keeps the search, labels, filters, previews, keyboard, reserved commands and **Reset view**. With no ordinary matches the app draws alone.
- **Host sheets.** `screen:core:sheet:<id>`, for the ids below. Type one as `CoreScreens["<id>"]` ([reference](reference/pocket.md#corescreens)). Draw `BuiltIn`, **or** each required part once: this replaces the body, with the real controls in it. **People** (`chat`) has no parts: wrap it. While a view of yours shows, the frame of every host sheet has **Reset view**, which no view can move or hide. Account access, trust, spend, sharing, public links, extension management, Lancet Guard, module settings, locked modules and the last question before something is lost are never yours to draw. A valid-looking name does not create one. Discovery gives the `status` of each sheet that has no public body.
- **Folder picker** (`screen:core:sheet:folder`, web). Draw `BuiltIn` or each of `parts.Places`, `parts.Entries` and `parts.Footer` once. `model.entries` gives each listed folder an opaque `id` and a 1-based `position`, not a path. `actions.enter(id)` goes into one. `actions.up()` goes to its parent when `model.canGoUp`. Use `model.targetId` (the selected folder or current location) for `actions.open(id)` when `canOpen`, or `actions.toggleFavorite(id)` when `canFavorite`. `starred` describes that target. The host keeps the path field, listing, errors, access and worktree checks. Never reuse an id after a new listing.
- **Session model picker** (`screen:core:sheet:model`, web). Draw `BuiltIn` or each `parts["model:" + row.id]` once. `model.models` gives visible rows with opaque `id`, 1-based `position`, `current`, `favorite` and `levels`. `model.activeId` is the highlighted id or `null`. On a press, `actions.choose(id, thinking?)` takes a current id and an optional level from that row; `actions.toggleFavorite(id)` changes the local star. Search, scope, providers, usage, authorization and keyboard handling stay with the host. A default-model or PiP picker is not this screen. Neither picker accepts arbitrary identifiers, paths or API calls. On every host sheet, call actions directly on a press in the current drawing.
- **Appearance** (`appearance`). Only `parts.Layout` is required: it holds the choice of views and **Reset all**. Draw `parts.Themes` and `parts.Conversation` where you want them, or leave them out for your own controls: `model.themes`, `model.looks` and `model.textSize`, with `actions.chooseTheme(id)`, `chooseLook(id)` and `setTextSize(n)`. These ids are the themes' own and last. The sections have no tabs in your view.
- **Keyboard shortcuts** (`shortcuts`). Draw each `parts["group:" + id]` once, in any order. Its id is its title in small letters, such as `message-box`. `parts.Footer` is optional. `actions.resetAll()` works when `canReset`. Keys record in the app's own rows only.
- **Branch picker** (`branch`). Draw each `parts["branch:" + id]` once. A row says its `kind` (`local`, `remote`, or `new` for a name typed), `current` and `elsewhere`, never its name. `actions.choose(id)` switches as a press on the row does, with the same checks and messages. The search, the notes and the keyboard stay the app's.
- **Session actions** (`session`): the menu of a session, and its sheet on a phone. `model.sessions[0]` is the session. Draw each `parts["item:" + id]` once, or group them by `group`. `actions.run(id)` does one, such as `rename` or `extension:<module>:<id>`, if this person still can. `parts.Draft` is there for a session with a draft and no title. To change **what** it does, see [Change what the session menu does](#change-what-the-session-menu-does).
- **Usage** (`usage`, the owner's). Draw each `parts["provider:" + id]` once. A row says its `state` and whether it is this session's (`current`), not its name or amounts. `actions.refresh()` works when `canRefresh`.
- **Workspaces** (`workspaces`, and `workspace-start` for the folders of one). Draw each `parts["workspace:" + id]` or `parts["folder:" + id]` once. `actions.choose(id)` opens it, or starts a session there. A row never has the name or the path. The search and the buttons under the list stay the app's.
- **More actions** (`composer-more`, what did not fit the message box). Draw each `parts["item:" + id]` once, or call `actions.run(id)`.
- **Image viewer** (`image`). Draw `parts.Image` once. `actions.open()` shows the picture in its own tab. You get no name or address. A press in your view does not close it: the app's bar, Back and the space around do.
- **A message's menu** (`message`), with its form for **Edit and send again** (`model.editing`). Draw each `parts[section.id]` of `model.sections` once, in both forms, also while a new session opens (`busy`). `model.items` has the rows `fork`, `edit`, `again` and `copy` that there are now, with a `label`, a `group` and `usable`. These rows are optional, and the sections are not: draw `parts["item:" + id]`, or your own button that calls `actions.run(id)` on a press, or leave one out. (In `session` each row is required, because other modules add rows there.) An id works only while its row is there and this person can use it. `OtherModel` chooses another model. `Added` has the rows of modules: to add only a row, use [`core:message`](#a-messages-menu). You do not get the message's words or a model's name. The app asks before it discards an edit.
- **Artifact viewer** (`viewer`). Draw `parts.Bar` and `parts.Page` once, in any order or side by side. `Page` is an empty place that takes the room that is left. The app lays the real page over it, and follows it when it moves, scrolls or hides. An element of yours with a `z-index` of 1 or more shows over it. `model.versions` has the versions, oldest first. `actions.show(id)` shows one, and `actions.reload()` loads the page again. The bar is a view of its own, [`core:artifact-viewer`](#artifacts-and-widgets). The page goes on with what a person did in it when your view comes, changes, fails or goes. A new version, or `reload()`, starts it again.
- **People** (`chat`), a sheet on a phone and a panel on a wide screen. Draw `BuiltIn` exactly once, with your own things around it. Give it room: the messages scroll inside it.
- **Sections** (`notifications`, `rename`, `instructions`, `compact`, `reset`, `menu`, `places`, `share`, `worktree`, `models`, `pi-sessions`, `pi-session`, `workspace`, `widget-edit`). `model.sections` lists the sections there are now. Draw each `parts[section.id]` once. They keep their own state, so what a person typed stays when the view changes. `menu` is every page of the menu: its sections are the groups of the page, by title in small letters, such as `this-session`. In `places` they are the places by id, and `Menu`. What the app asks before a loss (a worktree with uncommitted changes) and the Lancet Guard card come after your view: they are not sections.
- **Rearrange Find results.** To change **what** Find finds, see [Change how Find matches](#change-how-find-matches). To draw its results, `screen:core:sheet:find` v1 also gives `model.activeId` (or `null`) and `model.results`. Each result has an opaque `id`, `role` (`user`, `assistant` or `other`) and `position` starting at 1. Draw `BuiltIn` **or** mount `parts["result:" + result.id]` once for every current result, never both. No query or transcript text comes through this contract. The app draws each match, keeps the search field, history, status, keyboard controls and focus, and checks the jump. Call `actions.jump(id)`, `actions.clear()` or `actions.close()` directly on a press in the current view. Never save the ids or actions for later.

[Find by speaker](../examples/find-screen.js) adds a speaker label to each match and a button to jump to the selected match. Copy it with [find-screen.ts](../examples/find-screen.ts) into `extensions/`. Call `apply_customization` with `{ kind: "extension", file: "find-screen.ts", summary: "Label Find matches by speaker" }`. The owner-only drop-in contributes `find-screen` to the real Find sheet. It uses `pocket.ui`, not the DOM. A client must also implement that target.

### Filter by tag and Design

These built-in screens publish [version 1](#publish-a-screen-of-your-own) on the web (experimental since 1.0.0). [Discovery](customize.md#find-the-owner-first) lists the outer screen. Check `pocket.screen?.(target)` for the contract in this tab. It is absent when the module is off. Without `contract: 1` a view still gets only the outer screen and must draw `BuiltIn`.

- **Filter by tag** (`screen:session-tags:sheet:filter`). `model.tags` has the visible choices, each with an opaque `id`, `position`, session `count` and `selected` flag. `model.selected` counts all selected tags, including any outside the search. Draw `parts.Search` and `parts.Empty` when present, each `parts["tag:" + id]` once, and `parts.Summary` and `parts.Footer`. Or draw `BuiltIn` once. On a press, `actions.toggle(id)` changes one visible choice. `actions.clear()` is available while any tag is selected. Neither edits shared tags. The search and labels stay in the sheet. Use [`RowName`](#say-which-row) to say a tag on a button. A [row layer](#beside-each-row) stands beside the real checkbox.
- **Design** (`screen:design:panel:design`). A view must keep `BuiltIn`. `model.device` is the visible preview preset (`mobile`, `tablet`, `desktop`, `slide` or `custom`), not the dimensions, a design name or its contents. Without an active canvas preview it is `none`. On a press, `actions.setDevice("mobile" | "tablet" | "desktop")`, when available, changes the browser's preview size. A deck shows the slide size for desktop.

For example, this layer works beside the built-in tag list or a view that rearranges it:

```js
const filter = "screen:session-tags:sheet:filter";

pocket.layer({
    id: "popular",
    title: "Most used tag in the results",
    screens: [filter],
    contracts: { [filter]: 1 },
    place: "above",
    component({ model, actions, RowName }) {
        const top = [...model.tags].sort((a, b) => b.count - a.count)[0];

        return (
            top &&
            pocket.html`<button
                class="button"
                aria-pressed=${top.selected}
                onClick=${() => actions.toggle(top.id)}
            >
                <${RowName} row=${top.id} /> · ${top.count}
            </button>`
        );
    },
});
```

Choose **Reset view** in the frame to remove that screen's view and layers. The selected tags or preview size stay as you set them.

### Change command destinations

For the owner on the web, one choice can change what several labelled commands open. Give [`CommandBindings`](reference/pocket.md#commandbindings) to the launcher screen, **without a component or callback**. The app uses it for its rows in **Launcher, Menu, Places, Tools and Activity**, even with the built-in launcher view. For example, prefer all artifacts on a phone, and the current session's artifacts on a wide screen:

```ts
pocket.contribute<object, CommandBindings>("screen:core:panel:launcher", {
    id: "libraries",
    title: "All artifacts on my phone, this session on wide screens",
    data: {
        bindings: [
            { from: "core:artifacts", to: "core:all-artifacts", when: { layout: "phone" } },
            {
                from: "core:all-artifacts",
                to: "core:artifacts",
                when: { layout: "wide", context: "session" },
            },
        ],
    },
});
```

A second author can connect **two existing drop-ins**, with no code in either of them for the other. Use the [screen name](#existing-screens) on either side, not the id of a button. For example, the unchanged [Shelf](../examples/versions/shelf.js) registers a page with `id: "shelf"` and a launcher action with `page: "shelf"`. [Reading](../examples/versions/reading.js) registers a panel and its own action. [Reading links](../examples/versions/reading-links.js) changes where these lead:

```js
const notes = "screen:reading:panel:notes";
const shelf = "screen:shelf:page:shelf";
const bindings = [
    { from: "core:find", to: notes, when: { surface: "places" } },
    { from: shelf, to: notes },
    { from: notes, to: shelf, when: { surface: "launcher" } },
];
```

Try them as 3 separate drop-ins, `shelf`, `reading` and `reading-links`. Each needs its own `.ts` file, for example `reading-links.ts`:

```ts
import type { Web } from "pi-pocket";

export default function setup(_host: unknown, web: Web) {
    web.client("reading-links.js", { access: "owner" });
}
```

Use the matching filename for each. Turn on Shelf and Reading. [Apply](customize.md) Reading links or turn it on and choose it in **Appearance → Layout → Command destinations**. In a session, search Launcher for **About Shelf**: the first result opens Reading notes, the next opens the original page. Search **Reading notes** for the reverse. Neither drop-in needs to know about these choices.

- **Which names?** [`OpenCommand`](reference/pocket.md#opencommand) accepts the 6 app destinations (Find in this session, Artifacts, All artifacts, Widgets library, Background and Scheduled messages lists) or `screen:<module>:<kind>:<id>` of a drop-in. Discovery's `command destinations` shows the syntax and conditions, not a list of loaded modules. Check the drop-in's registrations.
- **What makes a screen eligible?** Register the page, sheet or panel and a listed, unconditional `pocket.launcher` that opens it with `page`, `sheet` or `panel`. This is how the app knows that it opens with no arguments and has a reachable original. No new option is needed. The same declarative open on a labelled menu row, rail row in Tools or Activity, place or ordinary panel tile can be a source too. A shortcut or pin is never redirected. A panel needs a session.
- A screen name opens the start page (empty address piece), the sheet without props or the panel. No `run`, private arguments, settings, locked modules, own-frame panels, dynamic availability or toggle actions. Do not perform a write on mount. A browser module is trusted code; the app checks the registrations, not what that code does.
- Give 1 to 32 bindings. The first matching `from` and `when` wins. Conditions must all hold; omit any of them. `layout` follows the app's `phone` or `wide` layout, not the device name. `context` is `home` or a current, synced `session`. `surface` is the host showing the control: `launcher`, `menu` (including All places), `places`, `tools` or `activity`. For example, `{ from: "core:schedules", to: "core:background", when: { surface: "activity" } }` changes only the Scheduled messages row in Activity. A binding to the same command keeps the original. Bindings do not chain.
- The app draws **source → destination**. Search the launcher by its own action's name: the **original** stays alongside a changed row. For a rule just on another surface, use the unchanged launcher action. The changed row stays outside a custom results view. Pins, icon buttons, keyboard shortcuts, slash commands, links, recovery controls and actions a view calls directly are unchanged. No callback learns the query, the context or the choice made on a press.
- When either open is missing, no longer eligible, or a built-in has an installed edit, the original stays. The host checks the current actor, visit, rule, labels and both registrations again on the press. A stale changed row does nothing. Older hosts that know only the 6 app destinations refuse a list with a screen name. Guests, safe mode, boards and extension pages use the originals. An invalid binding rejects the whole list. Choose or reset **Command destinations** separately in **Appearance → Layout**. A different launcher drawing does not change these bindings. **Reset view and command destinations** in Launcher clears that view and its layers, and restores the original commands on all 5 surfaces.

**Open a public view directly** (experimental since 1.0.0). Try [Review desk](../examples/versions/review.js) with its [server file](../examples/versions/review.ts) and the independent [Review links](../examples/versions/review-links.js) with [its own server file](../examples/versions/review-links.ts). Put the 4 files together in the drop-in folder. Turn on Review desk, then apply Review links or choose its command destinations as above. In a session, search Launcher for **Find in this session**. The changed row opens **Needs me**, not the list of all sessions. Back returns to the session. The original still opens Find. Turn off Review desk or reset the choice to get the stock row alone.

```js
// The page author, in review.js. Index checks piece and shows all sessions on an unknown value.
pocket.page({
    id: "index",
    title: "Review desk",
    component: Index,
    address: true,
    commandPieces: ["review/pending"],
});
pocket.launcher({ id: "review", label: "Review desk", page: "index" });

// A different author, in review-links.js. Use this in data.bindings.
const binding = {
    from: "core:find",
    to: { page: "screen:review:page:index", piece: "review/pending" },
    when: { surface: "launcher" },
};
```

- Only `to` takes this form. Declare 1 to 32 distinct fixed names in `commandPieces`. Each takes 1 to 64 lowercase ASCII letters with optional `-` or `/` between words. No URLs, record, person or session ids, queries, tokens or private values. The name shows in the row and stays in browser history.
- The [page address](browser-modules.md#pages-with-an-address) by itself is not a declaration. The app checks the exact name on the currently available page when it draws the row and again on a press. If the page drops this name, the row goes back to stock. Older hosts ignore the new page field and refuse a binding list with an object in `to`.
- The page gets the same untrusted `piece` as on a normal link. Validate it. Never write on arrival. This neither limits ordinary links nor gives an add-on the page's current state.

### Publish a screen of your own

Without a word from you, an add-on can only stand beside or around your page, sheet or panel, and close it. Give the spec a `screen`, and others can draw it in another way, or add to it, without your code and without a change in it for each wish.

```js
const contract = {
    version: 1,
    model: {
        shown: { one: ["all", "open"] },
        tasks: { list: { title: "text", done: "flag" } },
    },
    actions: { add: ["text"], toggle: [{ row: "tasks" }] },
    parts: ["Field", "note:<tasks>"],
    required: ["Field"],
};

function use() {
    const [tasks, setTasks] = useState([]);
    const [text, setText] = useState("");

    return {
        model: { shown: "all", tasks: tasks.map(({ id, title, done }) => ({ id, title, done })) },
        actions: { add: (title) => create(title), toggle: (id) => flip(id) },
        parts: {
            Field: () => html`<input id="new-task" value=${text} onInput=${typed} />`,
            note: (id) => html`<small>${noteOf(id)}</small>`,
        },
    };
}

pocket.page({ id: "tasks", title: "Tasks", screen: { ...contract, use }, component: Tasks });
```

- **`model` is public.** It has what an add-on may read as data. Declare each field: `"text"`, `"flag"`, `"number"`, `{ one: [words] }`, `{ row: "tasks" }` (the id of a row, or null), or `{ list: { … } }`. The app copies them, and adds `position` to each row. Give each row an `id` that stays the same. When you return a field that you did not declare, nothing of the screen goes out, and a notice names the field.
- **A private name is a part, not text.** `parts` are pieces that you draw. An add-on places them and cannot read them through the contract. `"note:<tasks>"` is 1 for each row: `parts["note:" + id]`. Do not put a name in the model only because it shows on the screen.
- **`actions` are yours, done for others.** List what each takes: `[]` for nothing. The app calls yours only on a real press in the add-on, once, with values of those kinds and a row that is still there. Leave an action out while it cannot be used. Check in it again what the person may do, and ask before a loss. Its result and its errors stay with you.
- **`required`** has the parts that a view must draw when it leaves your body out, such as a control that nobody may lose. Write each as it is in `parts`: `"note:<tasks>"` is the note of each row there is now. A part that `use` leaves out is not required then. `[]` lets a view draw all of it. Without `required` a view keeps the whole body.
- **`use` is a hook** that the app runs above the body, with the props of your component. Keep the state here: it stays when a view comes, fails or goes. With a [`draftVersion`](browser-modules.md#keep-an-open-draft), `useDraft` is one of the props: call it here, not in the component. Your component gets all that `use` returned as `screen`, with your parts as you wrote them: `${screen.parts.Field()}`, `${screen.parts.note(task.id)}`. An older Pi Pocket gives no `screen`, so write `const mine = screen ?? use(props)` there. A text field with an `id` keeps the caret when another view draws it.
- **A version does not change.** For a change that breaks add-ons, raise `version`. While what an older version had is all still there, list it in `accepts`.
- The app keeps the frame, Close and **Reset view**. Settings, locked modules and a panel with a frame of its own cannot publish a screen.
- Your `actions` work only in the open screen. To let a person lead one of the app's [commands](#change-command-destinations) to it, add a `pocket.launcher` with only `page`, `sheet` or `panel`: that opens it with no arguments.

An add-on says which version it is for. The person chooses it, as any other view or layer:

```js
pocket.contribute("screen:tasks:page:tasks", {
    id: "next",
    title: "Next task",
    contract: 1,
    component({ model, actions, parts }) {
        const next = model.tasks.find((task) => !task.done);

        return html`<${parts.Field} />
            ${next && html`<button onClick=${() => actions.toggle(next.id)}>Finish ${next.title}</button>`}`;
    },
});
```

A layer gives it for each screen: `contracts: { "screen:tasks:page:tasks": 1 }`. With another version there, the add-on does not draw, a notice names both, and the choice waits. An action that the screen does not offer now is missing. `pocket.screen("screen:tasks:page:tasks")` gives the contract that runs in this tab, or null. In TypeScript, declare the contract `as const`, and take the props from it: [`ScreenOf<typeof contract>`](reference/pocket.md#screenof).

This says what the app hands over. Browser modules share 1 page: it is no sandbox. An add-on sees a screen only in the tab of a person who has both modules.

#### Rows of your own

With `rows`, [layers](#beside-each-row) of others can stand beside each row of 1 list, as in the app's own lists. Name that list, and say in your body where a row is:

```js
const contract = {
    version: 1,
    model: { tasks: { list: { done: "flag" } } },
    actions: { toggle: [{ row: "tasks" }] },
    parts: ["task:<tasks>", "note:<tasks>"],
    required: ["task:<tasks>"],
    rows: "tasks",
};

// In what `use` returns: private, for the app to draw.
const name = (id) => titleOf(id);

const Tasks = ({ screen }) =>
    html`<div>
        ${screen.model.tasks.map(
            ({ id }) => html`<${screen.Row} key=${id} id=${id}>${screen.parts.task(id)}<//>`,
        )}
    </div>`;
```

- **`screen.Row`** goes around 1 row of your own body, with 1 element in it. It adds no element, and is only your row while there is nothing beside it. Without it, your own body takes nothing beside its rows. Give the list an element of its own: with additions it gets 2 columns. When you write `screen ?? use(props)` for an older Pi Pocket, there is no `Row` there: draw the row alone.
- **In a view of another author**, additions stand beside the **first** of `parts` for that list, here `parts["task:" + id]`. So put the part that is the whole row first, and its details, such as `note`, after it. A view that leaves the first one out has no additions there. List it in `required` when no view may do that.
- **`name(id)`** is for a list whose names are not in the model. The app draws the name for the person, as [`RowName`](#say-which-row) of the add-ons, and tells equal names apart by their position. Without `name`, add-ons get no `RowName` here.
- **Only for the contract.** A layer gets your rows with the version in `contracts`. Without that, or with a version that does not fit, `place: "row"` draws nothing here.

### Layers

A view takes the place of a body, so a screen has 1. A **layer** is an addition beside the body or beside each of its rows, and a screen can have many, from different authors. The body stays the app's, or the view that the person chose. Use a layer when your addition must work with whatever else is there.

```js
pocket.layer({
    id: "count",
    title: "Which match",
    screens: ["screen:core:sheet:find", "screen:tasks:page:tasks"],
    place: "above",
    component: ({ model }) => html`<small>${model.results?.length ?? "–"}</small>`,
});
```

- **Every screen of this section takes layers**, also a page, sheet or panel of another module, with no code in it for that. [Discovery](customize.md#find-the-owner-first) lists the places as `layers`. The list is empty for a panel with a frame of its own. Protected screens, module settings and locked modules take none. A name in `screens` that is not there waits, as a contribution does.
- **1 component for many screens.** It gets the `model` and `actions` of the screen that it is on, and `slot`, its name. Read what is there: a list in `model` has rows with an `id` and a `position`, `activeId` is the highlighted one, and an action that a screen does not have is missing. For what [a module publishes](#publish-a-screen-of-your-own) of its screen, give the version in `contracts`. Draw nothing where yours has nothing to do. [quick-pick.js](../examples/quick-pick.js) does this for 5 screens.
- **It has neither the body nor its parts.** The app draws it as a neighbor, in a box of its own, in the order of the modules. It cannot cover the frame or leave out a control. An action works on a press in this layer only.
- **Each is a choice of its own**, for each screen, in this browser. [Applying the drop-in](customize.md) chooses its layers on the screens that are there, and Undo takes back only those. In Appearance → Layout each has a row, to turn 1 off on 1 screen. **Reset view** in the frame takes away all that the person has on that screen.
- **When one fails**, only that one goes, on that screen. The body and the other layers stay as they are, with what the person typed. That goes when the screen closes, and when the session or the person changes.
- **Find**: a layer from the module of the chosen [rule](#change-how-find-matches) would tell it what the rule found. So they exclude each other there, as a view and a rule of 1 module do. During a slow search with a rule, a layer stays as it is on the screen, and `model.results` is empty until the search ends.

#### Beside each row

With `place: "row"`, the app draws the layer once beside each row of the list, and gives it that `row`. The rows, their order and the keys stay as they are, in the built-in body and in a view. This one starts a model at its highest level of thinking, with 1 press on its row:

```js
pocket.layer({
    id: "deep",
    title: "Think hard",
    screens: ["screen:core:sheet:model"],
    place: "row",
    component: ({ row, actions, RowName }) =>
        row.levels.length > 1 &&
        html`<button
            class="button small"
            onClick=${() => actions.choose(row.id, row.levels.at(-1))}
        >
            <${RowName} /> · ${row.levels.at(-1)}
        </button>`,
});
```

- **The screens** are those with `row` in their `layers` ([discovery](customize.md#find-the-owner-first)): Find, the launcher, the pickers of models, branches and folders, Workspaces, New session in a workspace, Usage, Session actions, More actions, and a message's menu. Also a screen that [another module publishes with `rows`](#rows-of-your-own), when you give its version in `contracts`. `rows` names the list in `model`. The launcher's own commands have no row in `model`, so nothing is beside them.
- **It mounts when the person sees the row**, and stays while the row is in the list. So do no work for the other rows, and do not count on each one to run. A state of yours goes with its row, as when a search leaves it out, and when another view draws the list.
- **Keep it small:** a mark, a word, or 1 button. All of them share up to 45% of the width, on a phone too. The app does not move the focus to a button that is pressed there. In a session's menu the arrows reach it, elsewhere Tab does.
- **Off, Undo, Reset view and a failure** work as for each layer. One that fails in 1 row goes from all rows of that screen.

#### Say which row

A public row has no name when its name is private: a model, a branch, a folder. `RowName` says it to the person, and your module never gets it:

```js
component: ({ model, actions, RowName }) =>
    model.activeId &&
    html`<button class="button" onClick=${() => actions.choose(model.activeId)}>
        Use <${RowName} row=${model.activeId} />
    </button>`;
```

- Layers and views get it on each screen with `rows`, except on one of a module that gives no `name`. Give it an `id` of `model`, or nothing beside a row. It shows what the row shows. When 2 rows have the same name, it adds what else the row shows, such as the provider, and then the position. In Find it says who and when, not the words that were found.
- **The words are not yours to read.** They are in no prop, node, callback or notice, and the element has no text. Do not take them from the page. This is a contract, not a sandbox against scripts of the same page. A screen reader says them as part of your button.
- **A button acts on the row that it names.** The app does nothing when the action in such a button gets another id, or when the row is gone. On a screen that a module publishes, this is for each value that is a row of that list. Put the name inside the button for this.

### Change how Find matches

Find shows the entries whose text has what was typed, as it is. Contribute another rule to the same screen, `screen:core:sheet:find`, as `data.match` without a component in that contribution. The same search field, results, keys and jump then use it:

```js
export default function setup({ contribute }) {
    contribute("screen:core:sheet:find", {
        id: "words",
        title: "Every word, in any order",
        data: { match: { every: { text: "part" } } },
    });
}
```

A rule is plain data, [`FindMatch`](reference/pocket.md#findmatch), and the app runs it. Capital letters count only where a rule says so. Each rule is one of these:

| Rule                              | Holds when                                                                                         |
| --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `{ text: how }`                   | the entry's text has what was typed                                                                |
| `{ speaker: how }`                | the name over the result has it: `You`, `Pi`, a person, or what an extension calls its input       |
| `{ role }`                        | the entry is from a `user`, from the `assistant`, or `other`, such as a command or a note          |
| `{ every: rule }`                 | the rule holds for every word typed. `"2 words"` in quotes are one                                 |
| `{ some: rule }`                  | it holds for at least 1 word typed                                                                 |
| `{ all: [rules] }`                | all of these rules hold                                                                            |
| `{ any: [rules] }`                | at least 1 of these rules holds                                                                    |
| `{ not: rule }`                   | the rule does not hold                                                                             |
| `{ prefix: "from:", then, else }` | `then` holds for what comes after the prefix, or `else` when what was typed does not start with it |
| `{ when: "id", then, else }`      | `then` holds while the [switch](#switches-in-find) with that id is on, or `else` while it is off   |

`how` is `"part"` (anywhere), `"start"` (from the start of a word) or `"word"` (whole words). `text` and `speaker` can have `case: "exact"` beside them: `Port` is then not `port`. `"ignore"` is the same as without it. The capitals of a `prefix` never count. The app's own rule is `{ text: "part" }`. A rule with nothing to look for, as after `from:` with no name yet, decides nothing. There are no regular expressions. [Limits](reference/limits.md#browser-modules) has the size of a rule.

- **Nothing comes back.** The rule gets no search text, switch state, result, count or callback. A contribution has a component or `data.match`, never both. The view gets only the usual opaque results, under the chosen rule. The field, switches, status and keys stay outside the view.
- **Two choices.** Apply [find-case.js](../examples/find-case.js) and [find-compact.js](../examples/find-compact.js), each with its own `.ts` file, in either order. Both work in the original sheet. The web example keeps keyboard order and uses two columns when they fit. Change or reset one in Appearance → Layout, or use **Undo** for the last change. **Reset view** in Find returns both to built-in.
- **Different modules.** Selecting a rule and a view from the same module would tell it which results its rule found. Choose one: the latest manual choice wins. Applying that module chooses only its first usable contribution to Find. This is a contract, not a sandbox against scripts that cooperate.
- **A rule that does not fit** is refused, and Find uses the app's own matching with the chosen view. A broken view leaves the rule in use with the app's drawing.
- The app still reads the same entries, with the same limits and access.
- **A slow rule** in a long session does not hold up typing. The host shows the newest matches first, and gives a view the results only when the pass finishes.

#### Switches in Find

A person can choose between rules in the sheet. Put `toggles` around the whole `rule`, and ask for each with `when`:

```js
contribute("screen:core:sheet:find", {
    id: "case",
    title: "Match case, when asked",
    data: {
        match: {
            toggles: [{ id: "case", label: "Match case" }],
            rule: { when: "case", then: { text: "part", case: "exact" }, else: { text: "part" } },
        },
    },
});
```

The app draws up to 3 switches under the search field, in your order. A press leaves the search, the keyboard and the draft where they are, and starts the search again. `default: true` starts one switched on. They stay as the person left them while the tab keeps the last search of that session, and are never saved. Each switch must have a `when`, and each `when` a switch. The module does not hear which are on.

Four to copy, each with its `.ts` file: [find-from.js](../examples/find-from.js) finds `deploy from:pi -staging`, and [find-exact.js](../examples/find-exact.js) finds whole words only. [find-case.js](../examples/find-case.js) adds the switches **Match case** and **Whole words**, and [find-people.js](../examples/find-people.js) adds **Only people** and **Any word order**. Apply one with `apply_customization`, such as `{ kind: "extension", file: "find-from.ts", summary: "Find every word, with from: and -" }`.

### Change what the session menu does

The menu of a session has 2 choices of its own. A `component` says how it **looks**. A `behavior` says what it **does**: which rows there are, in what order, and what follows one. They are 2 contributions to `screen:core:sheet:session`, by 1 author or 2, and changing one leaves the other.

```js
pocket.contribute("screen:core:sheet:session", {
    id: "archive-first",
    title: "Archive first",
    behavior: ({ stock }) => stock.toReversed(),
});
```

`behavior` gets [`SessionMenuInput`](reference/pocket.md#sessionmenuinput) and returns groups of [rows](reference/pocket.md#sessionmenurow) at once, as plain data. `stock` is the app's own menu for this session now. The app draws the rows, checks each press, and does what the `intent` says. No code of yours runs on a press, and none hears what came of it. It can run each time that a control with one of these actions draws, so keep it quick.

- **What follows.** `archive` of the open session takes `after: { open: { sessionId } }`, one of `attentionCandidates`. `fork` and `new-here` take `after: { pin: "end" | "top", open: "created" | "stay" }`. It happens once, when the change worked, and only if the person did not move meanwhile. If the other session needs nothing anymore, Home opens.
- **A row that cannot be used now is left out.** So a plan can name `pin` and `unpin`, or `archive` and `unarchive`, and not check which one fits.
- **The rows of others** (`share`, `select`, `deselect`, `extension:…`) have only an `id`. Put them where you want. The app adds those that you leave out.
- **Your words, and the app's.** With another `label`, or something new that follows, the row also says what it does in the app's words.
- **Only the owner's runs.** Everyone else gets the app's own menu, as in safe mode, with the module off, and when a behavior fails or returns something that does not fit. **Reset view** in the menu gives back both choices.

The installed `pocket-session-menu` uses the same contract, so an [edit of it](customize.md#edit-a-shipped-module) works too. Copy [session-next.js](../examples/session-next.js) with its `.ts` file for Archive that goes on to the next session, and a new session with a pin. Leave out `id` when you apply it: a behavior mounts nothing.

#### Where a changed action counts

A behavior changes the action, not only the menu. These other controls do the same for the **open** session, with no code of yours for them:

| The person uses                                                      | Intent                 |
| -------------------------------------------------------------------- | ---------------------- |
| The title → **More session commands** → **Archive** or **Unarchive** | `archive`, `unarchive` |
| The launcher: **Archive session**, **Fork session**                  | `archive`, `fork`      |
| The launcher: **New session here**                                   | `new-here`             |
| `/new` with no folder                                                | `new-here`             |

On a phone, tap the open session's **title → More session commands → Archive, then next**. The launcher is a tile under **All places**.

- They show your `label`, with the app's words for what the row does, as in the menu. The launcher finds a row by the app's usual name too.
- With 2 rows of an intent, they use the one whose `id` is the intent, else the first. An intent that the plan leaves out stays the app's own there.
- They fall back with the menu: for others than the owner, in safe mode, after **Reset view**, and when the behavior fails.
- A `label` for another intent, such as `rename`, `pin` or `copy-link`, shows in the menu alone: nothing can follow those, so there is nothing to carry.

These are other actions, and stay as they are: **Archive** for selected rows, Session cleanup, and `core:session-list`'s `archive`; **Archive session** under a chat whose folder is gone, which stays in it; **New**, its key and the folder picker, which ask where; `/new <folder>`, a favorite folder, a workspace, and sessions that the app starts for you; a fork from a message; and **New session here** in a subagent's conversation. **Mark unread** in the title and the launcher also leaves the session, so it is not the menu's.

### Choice and Undo

As with other slots, the choice stays on that client. **Undo** restores the previous choice unless a newer one replaced it. A missing required part or a failed drawing gives the body back to the app. Do not call a wrapper a replacement. For a different action with no public service, consider [an edit of the owning module](customize.md#edit-a-shipped-module).

## Navigation menus

Choose a contribution to `core:navigation-menu` in Appearance → Layout → **Navigation menus**, independently of the rail. [Applying a drop-in](customize.md) from a conversation also selects its first available menu. Account keeps its own way to Appearance, Extensions and Sign out even if the replacement leaves them out.

`core:navigation-menu` is a `slot` in the sheet that already handles Back, focus, and arrow keys. `pocket-navigation` contributes the bodies of Activity, Tools and Account here. Its `model` gives `type`, `conversationId`, available `routes`, hidden and pinned ids (`hidden`, `pinned`), whether the workspace or navigation is `custom`, and, for Activity, `working`, `waiting` and `agents` counts. `actions.open(id)` accepts only a route of this menu. `actions.pin(id)` toggles an available shortcut. `actions.prefetch()` can start loading Running now on pointer down.

`model.rows` has the rows that modules give Activity and Tools, in order, as `{ id, title, panelPlace, here }`. They come from [`pocket.rail`](reference/pocket.md#railspec), and with `here: true` from `pocket.menu` with `group: "activity"`. Render `parts[id]` for each. It has its label, its count and its action. In this list are also the app's own: `core:running`, `core:subagents`, `core:widgets`, `core:all-artifacts`, `core:pip` and `core:peeks`.

In Tools, `model.places` has the visible place ids in order. Render `parts["place:" + id]` for them. A menu from before `rows` still works: `model.buttons` has only the rows of installed modules, and the app's own are the `routes` `running`, `subagents`, `background`, `schedules`, `widgets` and `all-artifacts`, and `parts.Pip` and `parts.Peeks`. Account has `parts.SignOut`, never a sign-out action. A menu does not get a sheet payload, a list of people or the app's routing functions.

## Tool cards

To change only how a tool looks, contribute to `pocket-transcript.tool`. Give its exact name, a list of up to 32 names, or `"*"` for a fallback. For example, keep the installed card and put the tool's name above it:

```js
pocket.contribute("pocket-transcript.tool", {
    id: "files",
    title: "File tools",
    key: ["read", "write"],
    component: ({ model, BuiltIn }) => pocket.html`<strong>${model.tool}</strong><${BuiltIn} />`,
});
```

Applying this module in the conversation chooses `files` for `read` and `write` in that browser. It leaves other tools and file viewers alone. An explicit choice for one tool wins over a `"*"` choice. Without either, a matching card from the module that installs the tool wins, then the installed transcript's card, then a plain step. A missing, rejected or failed card is skipped. Appearance → **Layout** has a row with **Reset** for each chosen tool, and **Tool cards: all others** for a chosen `"*"`. A module's card for its own tool needs no choice, so it has no row: turn the module off to remove it. Keeping the contribution's id lets the next edit take its place.

The component gets the resolved `slot` (for example `pocket-transcript.tool/read`), `model`, `actions`, `parts`, `pocket` and `BuiltIn`. Render `BuiltIn` or the required parts, not both. Only the transcript gives those mounts. A contribution does not grant access to tool arguments or results. [Describing your own tool](tool-calls.md) still works independently.

## Message editor

`core:composer-editor` (`slot`, web) replaces the actual session field. See [Replace the editor](views.md#replace-the-editor) for the separate `editor` permission, local choice, editing contract and example. A `composer` layout alone cannot read drafts or submit.

## PiP

PiP's panel and its voice screen are [views](views.md#pip-inside-pips-panel). These points add the controls around them:

- **`core:pip-box`** (`slot`) lays out PiP's message box, in the panel and in the session's place (`model.place` is `"panel"` or `"board"`). `Strips`, `Editor`, and `Send` are required, and so is `Model` where `parts` has it. `Attach` and `Mic` can stay out. The draft, the caret, and dictation go on when another layout takes over.
- **`core:pip-mark`** (`slot`) is the mark in the corner while PiP works or has news. `model` has `state` (`"busy"` or `"news"`), `leaving`, `label`, and `hint`. `actions.open()` opens PiP. The app puts the mark in its place and hears a hold on it.
- **`core:pip-strip`** (`list`) adds a strip over the message box. The component gets `id`, PiP's conversation, and `before()`, which closes the panel before a sheet opens. Draw nothing when there is nothing to say.

- **`core:assistant-setup`** (`slot`) draws the owner's card in Pocket Models. The [model](reference/pocket.md#assistantsetup) gives the state, progress, available speech, keys and ready models. Mount `Setup`, `Steps` and `Issue` once each when supplied, or mount `BuiltIn` alone. `Speech` is optional. The app keeps the download, retry and speech controls. When offered, `actions.change()` goes to the shortcut setting and `actions.try()` opens Assistant, without starting the mic.
- **`core:assistant-home`** (`slot`, action) can accompany the selected `assistant` view. Its `run()` gets no input. It handles the `?assistant=1` route for an owner with Assistant mode enabled. Give `data: { hold: true }` to keep the app's hold shortcut. No key event goes to the action. Without this contribution the shipped action and shortcut remain, if available.
- **`core:passage`** (`list`) adds buttons beside Reply when a person selects a passage. [The model](reference/pocket.md#passageaction) identifies a session and a selection, never the selected words. `actions.dismiss()` clears that selection. When offered, `actions.askPip()` opens PiP with that passage quoted for the owner; it does not send.

The service `core:pip` opens and closes PiP and says how it is: [`PipService`](reference/pocket.md#pipservice). It never sends a module's own text: that is `pocket.pip.ask`.

## Settings rows

Use `pocket.contribute("core:settings", { id, key, title, component })`. This list takes a section name as `key`, not `"*"`. Each [row](reference/pocket.md#settingsrow) gets its `model.section`, not the whole settings object. Rows from different modules can sit together. One that fails leaves its neighbors in place. For a new setting, store its value in your own module. Check for each action or part before drawing its control.

| Key            | Where                    | What the app can offer here                                                                                                                                                                    |
| -------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app`          | App settings             | Assistant mode: `enabled`, `shortcut`, `keyboard`, `dictation`, `speech` (provider label or null); `actions.toggle()` and `actions.setup()`; the real `Shortcut` recorder and `Speech` switch. |
| `window`       | Appearance, Layout       | A module's own window settings.                                                                                                                                                                |
| `placement`    | Appearance, Layout       | PiP's `place`; `actions.place("floating")` or `actions.place("board")`.                                                                                                                        |
| `passages`     | Appearance, Conversation | Ask PiP about a passage: `enabled` and `actions.toggle()`.                                                                                                                                     |
| `shortcuts`    | Keyboard shortcuts       | `parts.Chords` for the current Assistant shortcut. Use a `dt` and a `dd` here.                                                                                                                 |
| `conversation` | Appearance, Conversation | A module's own settings.                                                                                                                                                                       |

Only the owner with PiP gets the PiP and Assistant facts and controls. A retained settings action cannot change a preference after its sheet closes.

## Group members

`core:roster` arranges the selected group's lists in **Workspaces & groups**. Choose a provider in Appearance → Layout. Mount `parts.Members` and `parts.Candidates` once each, or `BuiltIn`. A manager sees only permitted candidates. `model.busy` tells you when a change is pending. The host supplies the names, buttons and checks, including any separately selected [`core:controls`](screen-replacements.md#host-control-trees) layout. The view gets no roster facts or grant callbacks. Removing the provider restores the native list. See [Cast](../examples/roster.js) for both this drawing and an independent live roster page.

## Plans, checks, summaries and lessons

These are `slot`s of the app that the person can choose another view for. Pi Pocket's own are in `pocket-progress`, and for lessons in `memory`. The app keeps what they show, checks each action, and draws a plain version without them.

| Point                  | Draws                                        | Props                                                  | Mount                       |
| ---------------------- | -------------------------------------------- | ------------------------------------------------------ | --------------------------- |
| `core:plan-bar`        | plan mode, over the message box              | [`PlanBar`](reference/pocket.md#planbar)               | `Approve`, when it is there |
| `core:plan-draft`      | the sheet of a plan that Pi wrote            | [`PlanDraft`](reference/pocket.md#plandraft)           | `Text` and `Approve`        |
| `core:goal-bar`        | the check of Done when                       | [`GoalBar`](reference/pocket.md#goalbar)               | nothing                     |
| `core:context-summary` | the summary that stands for earlier messages | [`ContextSummary`](reference/pocket.md#contextsummary) | `Text`, while it is open    |
| `core:memory`          | the sheet of lessons, and what waits in it   | [`MemorySheet`](reference/pocket.md#memorysheet)       | each `lesson:<id>`          |

With `data: { loading: true }`, a view of `core:memory` also draws the time before the first lessons are here (`model.loaded` is false): a wait, or `model.error` with a button for `actions.retry()`. Without it, the app draws those. The app always draws a refusal by the server, who may review the queue, and the note to restart an older server.

With `data: { toolbar: true }`, a view of `core:plan-draft` gets **Copy** as `parts.Copy`, and the header leaves it out.

A view that leaves out one of the parts to mount does not show: the app's plain one does. Their data outlives the feature: a plan, a check or a summary from before still shows with the feature off.

The buttons, menu rows and commands that start this work are not in these views. They belong to the module that does the work, and go when it is off. In safe mode, which loads no browser module, the app has a plain menu row, actions and commands of its own while the feature is on. [What stays without a module](#what-stays-without-a-module) says what else is there. A module of yours that does the work instead adds its own, with the services `core:plan`, `core:goals` and `core:memory`:

```js
const goals = () => pocket.use("core:goals");

pocket.launcher({
    id: "check",
    label: "Check with npm test",
    available: () => goals().available(),
    run: () => goals().set("npm test"),
});
```

### How folded activity shows lessons

The module `memory` adds the row **Lessons in folded activity** to Appearance, in the section `conversation` of `core:settings`. The service `core:memory` has what it reads and changes (`folded`, `setFolded`), so the section itself gives only `model.section`. The row for peek tiles is in the section `window`, and uses `core:peeks`.

A lesson that waits for the owner always shows in the app's own card or badge, with Approve. No contribution can take its place or hide it. What became of a lesson that no longer waits is an extra on its step (`pocket-transcript.step-extra`, `needs: "Lesson"`).

## A message's menu

`core:message` is a `list`: a row for a message's text, before **Copy text**. The component gets `model` ([`MessageRow`](reference/pocket.md#messagerow)). The row shows only for a message with words, once its whole text is here. Draw a `button` with the class `list-item`:

```js
pocket.contribute("core:message", {
    id: "count",
    title: "Count words",
    component: ({ model }) =>
        html`<button
            class="list-item"
            disabled=${model.busy}
            onClick=${() => pocket.notify("info", `${model.text.trim().split(/\s+/).length} words`)}
        >
            <span>Count words</span>
        </button>`,
});
```

## What stays without a module

The buttons for widgets, artifacts, background commands, schedules, the boards, peek tiles and lessons come from the modules `pocket-widget-views`, `pocket-artifact-views`, `pocket-automations`, `pocket-running`, `pocket-peeks` and `memory`. Each module's go when it is off. Another module can add its own with `pocket.rail`, `pocket.place`, `pocket.topbar`, `pocket.menu` and `pocket.launcher`, and the services `core:media`, `core:automations`, `core:boards`, `core:peeks` and `core:memory`.

The app gives a plain button only for what would be out of reach:

- **Running now**, always: what runs is found and stopped there.
- Commands that run, schedules, and subagents that sessions have, while there are some.
- The lists of saved widgets and artifacts, unless the app knows that they are empty. A tool that is on, or was turned off, can have left some.
- Peek tiles, while they are on, to turn them off.

A plain button goes when a module gives one with the same name. It never brings back a feature that was turned off.

These are the app's alone, with no place for a module: every approval and its card, Lancet Guard in the status line, Extensions, Account and Sign out, and the settings of the server.

## Replace the Files actions

Contribute a `run` to either slot or both. [Apply the drop-in](customize.md) in the conversation to choose its first available handler for each. Or choose them separately in Appearance → Layout. A choice is for this person in this browser. Enabling a module alone changes neither choice. Undo keeps any newer choice.

- `core:open-file` (Open a file) gets [`OpenFileInput`](reference/pocket.md#openfileinput) when someone opens a path in a message or tool card. For `src/app.ts:42` it gets `{ path: "src/app.ts", line: 42 }`, not the contents. Get the current session from `pocket.use("core:sessions").get()`. The path is a request, not permission to read. For an [edit step](views.md#individual-steps) with `exact: true`, use `files.view(id, path)` and never try other paths.
- `core:suggest-mentions` (Suggest what @ can mean) gets [`SuggestMentionsInput`](reference/pocket.md#suggestmentionsinput). It gets only the words after `@`, not the draft. Call `show` with results for this query. Stop listening when `signal` aborts. To **add** a source instead, use [`pocket.mention`](mentions.md).

```js
pocket.contribute("core:suggest-mentions", {
    id: "places",
    title: "Places",
    run({ query, show }) {
        if (query !== null) {
            const items = query === "map" ? [{ label: "Map", text: "@map.md" }] : [];
            show({ items });
        }
    },
});
```

Both slots work with `pocket-files` off. Without a selected, loaded handler, the shipped Files action runs if available. With neither, a path tap gives a notice and `@` still offers widgets and other sources.

The app supplies [`core:files`](reference/pocket.md#filesservice) and [`core:diff`](reference/pocket.md#diffservice), even when Files is off. Use `files.find(id, path)` for a path as written, `files.view(id, path)` for an exact path and `files.diff(id, path)` for a change. Give the diff to `pocket.use("core:diff").parse(text, path)`. These services use the same routes and permissions as Files. Check the current session before acting and discard a late answer. Never read a file just to suggest its name.

In a custom review pane, subscribe **once for the visible pane**, not once per file. The web app checks again on session activity and periodically while the tab has focus. This is not a filesystem event. The [Files service](reference/pocket.md#filesservice) shares the check with `changes(id)` called in the listener. An older host can still load the list once.

```js
pocket.useEffect(() => {
    if (!visible || id === null) {
        return;
    }

    const files = pocket.use("core:files");
    let live = true;
    const read = () =>
        files.changes(id).then(
            (list) => live && setList(list),
            (error) => live && error.name !== "AbortError" && setError(error.message),
        );
    const stop = files.onChanges?.(id, read);

    if (!stop) {
        void read();
    }

    return () => {
        live = false;
        stop?.();
    };
}, [visible, id]);
```

## Add to Files

Files is a module of Pi Pocket's own, `pocket-files`. It has 2 points:

- **`pocket-files.viewer`** (`keyed`) shows a type of file. `key` is 1 to 32 extensions with no dot, and `data.reads` is `"text"` or `"bytes"`. The component gets `file`, `bytes()`, and `fallback`, the app's own view. Until the person picks yours over a text file or an image, the app's own shows. [`pocket.fileViewer`](reference/pocket.md) adds to the same point.
- **`pocket-files.action`** (`list`) puts a button over a file: a `run`, or a `component` that draws its own. Each gets `{ file, leave }`, where `leave()` hides the viewer when it covers the message box. `data` can have `extensions`, and an `icon` or `iconPath` for a `run`.

```js
pocket.contribute("pocket-files.action", {
    id: "count",
    title: "Count lines",
    data: { icon: "search", extensions: ["log"] },
    run: ({ file }) => pocket.notify("info", `${file.text.split("\n").length} lines`),
});
```

`file` is frozen: `name`, `path`, `display` (its path from the session's folder), `kind` (`text`, `image`, `binary`, `folder`, or `other`), `size`, `line`, `text`, and `truncated`. Its service, `pocket.use("pocket-files")`, has `open({ path, line })`, `show(tab)`, `hide()`, `toggle(tab)`, and `browse(path)`; a tab is `"files"` or `"changes"`.

## Artifacts and widgets

To open the current session's list, call `pocket.use("core:media").open("artifacts")`. The other destinations are `"all-artifacts"` and `"widgets"`. Check `available(place)` before you draw a button. A list can be available after the owner turned the creation tool off. In the slots below, `model.available` tells you whether that tool runs now. Never infer access from it.

Here is a different list of artifacts. It opens a version by its **row key**, not by an address supplied by the module:

```js
export default function setup(pocket) {
    const { h } = pocket;
    pocket.contribute("core:artifacts", {
        id: "small",
        title: "Short artifact list",
        component({ model, actions, BuiltIn }) {
            if (!model.items.length) {
                return h(BuiltIn);
            }

            return model.items.map(({ key, title, version }) =>
                h("button", { key, onClick: () => actions.open(key) }, title, " · v", version),
            );
        },
    });
}
```

The 6 selectable slots use [MediaViews](reference/pocket.md#mediaviews). The app gives a frozen `model`, `actions`, and `parts` to mount with no props. Use `BuiltIn` **or** individual parts. A failure, including omitting a required part, restores the default. Without the installed module or in safe mode, a plain path still opens saved work.

**Artifact views** (`pocket-artifact-views`):

- `core:artifacts`: `items` contains each version here, or the current version in each visible session when `all` is true. Each row has a key, session, title, type, version, formatted size and age. `actions.open(key)` opens it in its session. `parts.Error` and `parts["delete:" + key]` are optional. The app handles confirmation.
- `core:artifact-viewer`: controls above the page. The model gives its id, title, type, versions, current `version` and whether link publication is available (`shareable`). Call `show(version)` or `reload()`. Optional `design()` and `share()` only open a screen. Use `parts.Tab`, optional `parts.Delete` and **required** `parts.Close`.
- `core:artifact-card`: the controls of an inline page, not the page itself. Read `state` (`loading`, `ready`, `failed` or `deleted`), `code` and `running`. Use `open()` or `showCode(boolean)` when present. Mount `parts.Copy` and `parts.Run` when present. Run is required while it offers Stop.

**Widget views** (`pocket-widget-views`):

- `core:widgets`: library `items` match `query`. Use `search(text)`, `open(id)`, `favorite(id)`, `share(id)` or, for a removable row, `remove(id)` to open its confirmation. Optional `parts.Ask` prepares a draft. Mount `parts["preview:" + id]`, `parts["short:" + id]` and `parts.Error` as needed. If the owner can turn on the tool, `parts.Enable` is required. With `data: { toolbar: true }`, **New widget** is `parts.New` for a person who can make one, and the header leaves it out.
- `core:widget-card`: show the name and whether Pi is making or changed it. Mount the inert `parts.Preview` when present. A saved widget offers `open()`.
- `core:widget-panel`: use `model.part`. A `pill` draws inside a button, with `parts.Title` and `parts.Short`. A `bar` gets `tabs`, actions `tab(id)`, `fold()` and `key(event)`, per-tab `title:` and optional `short:` parts, and **required** `parts.More`. Give the active tab `data-tab` with its id and `aria-current="true"` for Alt+W. Without tabs, Alt+W focuses More. A `menu` can offer `move(place)`, `pin(version)` (null follows latest), `favorite()`, `share()`, `edit()`, `change()` and `reload()`. Mount `parts.Close` and any `parts.Alerts` and `parts.Live` it has. Both the bar and menu can have `parts.Window`.

The app keeps the running frames beside these slots. A change of view does not restart them. The models do not carry HTML, bridge messages, shared state, access tokens or publication links. The app owns access checks and changes, the editor, approval and send, not the controls that open them.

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

For that session's artifacts, use [`core:artifacts`](reference/pocket.md#artifactsservice). Read its frozen list on each change. Stop the subscription when the module goes:

```js
const artifacts = pocket.use("core:artifacts");
const refresh = () => showList(artifacts.get(pocket.conversationId()) ?? []);
pocket.onDispose(artifacts.subscribe(refresh));
refresh();
```

Render an HTML version with `pocket.h(artifacts.Frame, { conversationId, id, version })`. Use `mode: "interactive"` and `onReady` for inspection or slide controls. The app keeps the sandbox, checks the current session and handles saved state and follow-ups itself. The controls stop working when the frame goes. A share action only opens the app's sheet for review.

It also offers `core:home`, for a home screen of your own: facts, how a session's row looks, and what the buttons open. Each action checks the person's role again. See [`HomeService`](reference/pocket.md#homeservice).

`core:plan`, `core:goals` and `core:memory` start and stop plan mode, set a check, and save lessons: see [Plans, checks, summaries and lessons](#plans-checks-summaries-and-lessons).

For a session list of your own, it offers `core:session-list`: each session's facts, and what the list does with sessions, such as archive or pin. The app draws a call that waits, and answers it: `Ask` is a place for that. Put `Ask` **beside**, not inside, the row button. Give their wrapper `position: relative` so the app's **Review** pill stays on this row. Leave space on the button's right for the pill. See [`SessionListService`](reference/pocket.md#sessionlistservice).

### Versioned browser services

**Experimental, since 1.0.0.** Use these when a browser module must keep an old reader working while it changes its methods. They are separate from `provide`, `use`, `onService` and the app's own services. A tab only resolves modules it already loads for this person. This is not a grant or an isolation boundary. Never pass secrets, drafts, authority or private app objects.

In the provider, export a [`pocketService`](reference/pocket.md#pocketservice) alongside the usual default function. Type it with `BrowserService<Contracts, Current>`. Keep all top-level code to declarations. Use plain objects with own, enumerable data fields. Versions are positive safe integers. Method names start with a letter, then letters, digits or underscores; not `then`. Methods must take `pocket` first, then the arguments. For each older contract supply all its mappings in `accepts`, or explicitly put `null` to withdraw it. Each mapping names a current method in `to`, returns its argument list from `args` and, if needed, converts its response with `result`. Calls and conversions are synchronous. Exchange only data: strings, numbers, booleans, null, undefined, dense arrays and plain records. The app copies it. A promise, callback or getter is not data.

In a reader, check `typeof pocket.resolveService === "function"` first on older hosts. For example:

```js
/** @typedef {{ pin(id: number): boolean }} Shelf */
/** @type {typeof pocket.resolveService<"shelf", 1, Shelf>} */
const resolve = pocket.resolveService;
const found = resolve("shelf", 1, { pin: true });
```

Draw an explanation for `unavailable` or `incompatible` instead of calling a missing method. When `ready`, use `found.service` now. For a later confirmation, keep the selected stable id and `found.refresh`, **not a method**. Ask again with `refresh()` on confirmation. This can find a compatible replacement, but not follow a changed reader, account or session. The app does not know what a number means. Check that the current target still matches uniquely, immediately before dispatch. Check again in the provider, and use the app's normal access checks. Refuse visibly if the target changed. Do not retry an exception: a method can already have acted when its result fails.

The browser checks the declaration after import, before retiring a running drop-in. A missing mapping keeps the previous browser version running in that tab. That does not undo a server edit or make the old version available in a new tab. To change the server part with it, [stage both](customize.md#change-several-files-as-one): the tab that asked makes the same check first, and a missing mapping then changes neither part, in any tab. An old version cannot use the new address's SDK routes. The contract check covers structure, not the meaning of a mapping or its return value. Staged Apply also tries setup in the asking tab, not drawing. Top-level code runs on import. Do not change an existing version's contract. Give a breaking change a new number.

Try the [Shelf examples](../examples/versions/shelf.js) in a test profile. Use three ordinary browser drop-ins named `shelf`, `reading` and `numbers` with `web.client("name.js", { access: "steer" })`, substituting each name. Open [Reading notes](../examples/versions/reading.js) and [Numbered notes](../examples/versions/numbers.js) from the launcher in two tabs. Pick a session in Reading. Replace `shelf.js` with [the numbered provider](../examples/versions/numbered.js). Confirm in Reading: the old id still means the same session, even if its number is different. Rename a session to reorder the numbers after choosing in Numbered notes. A changed number must lead to a new choice.

## The session list's points

The app's session list is a module, `pocket-sessions`. These are its points:

| Point                    | Mode   | Draws                                            | Props              |
| ------------------------ | ------ | ------------------------------------------------ | ------------------ |
| `pocket-sessions.header` | `slot` | the list's name, and New                         | `model`, `actions` |
| `pocket-sessions.search` | `slot` | the search, and modules' filters                 | `model`, `actions` |
| `pocket-sessions.tabs`   | `slot` | the tabs                                         | `model`, `actions` |
| `pocket-sessions.rows`   | `slot` | the groups, the rows, and the bar of a selection | `model`, `actions` |
| `pocket-sessions.row`    | `list` | something on each row, beside its title          | `session`          |

`model` and `actions` are those of the [view `sessions`](views.md#sessions-the-session-list), and `session` is a [`SessionFacts`](reference/pocket.md#sessionfacts). A row is a button, so put nothing to press in `pocket-sessions.row`:

```js
pocket.contribute("pocket-sessions.row", {
    id: "branch",
    title: "Branch",
    component: ({ session }) => session.branch && html`<small>${session.branch}</small>`,
});
```

To take the place of the whole list, contribute to `sessions`. To draw the index of sessions too, contribute to the app's point `core:session-index` from the same module: a `slot` with the same two props, which goes with the list that the person chose. Without it, the app's own index stays. There, `model.scope` is `"all"`, `"work"`, `"attention"`, or the id of the session whose family shows. To leave sessions out of it, use [`pocket.sessionFilter`](reference/pocket.md#sessionfilter). While the module is off, or cannot load, the app draws a plain list.

## Background commands, schedules and watches

`pocket-automations` draws 6 independent `slot` points. A module can contribute to any one of them. Use `AutomationViews["core:schedules"]` from `types/pocket.d.ts` for that component's props, and likewise for the other slots. Selecting the module changes the drawings, not the engines, data or access. A failed drawing falls back to the shipped one. Undo restores the previous choices.

```js
export default function setup({ contribute, html }) {
    contribute("core:background-status", {
        id: "jobs",
        title: "Short job count",
        component: ({ model, actions }) =>
            html`<button aria-label=${model.title} onClick=${actions.open}>
                ${model.count} jobs
            </button>`,
    });
}
```

- `core:background-status` and `core:schedules-status` receive a count, accessible title and `actions.open`. The schedules pill also gets the messages and timing for its preview. The status layout keeps the names `core:background` and `core:schedules`.
- `core:background` receives `actions.list()`, `jobs(after?)`, `output(id, from?)`, `stop(id)` and `openRun(id, report?)`. A Running now log is restricted to that job; it has no Stop. A person who can see a session can read its output, even when starting commands is off. Only a person who can steer can stop a command.
- `core:schedules` gets a snapshot of saved messages, their authors, editing rights and timing constraints. Use `schedule(when)`, `addSchedule(draft)`, `updateSchedule(id, draft)`, `pauseSchedule(id, paused)` or `cancelSchedule(id)` on `actions`. Send the original version on an edit. The server checks the turn and the active provider. `actions.running()` opens the board.
- `core:watch-bar` gets the current PR watch and `actions.stop()` to stop it or dismiss its final state.
- `core:webhooks` gets the authorized person's `actions.list()` and commands for the listed rows only. Addresses and signing secrets never occur in its data. Render `parts["copy:" + id]` for the app's credential controls and, when present, `parts["address:" + id]` for newly issued credentials. Creating a hook targets only `"here"` or `"pip"`. A PR watch provider does not grant access to webhooks.

The sheets call `actions.close()` when dismissed. Async results belong to the current view, person and session. A retired read returns `undefined`. Do not keep a result or an action across sessions. The app's existing routes check every request. A saved count is not permission to create more work.

Outside the views, `pocket.use("core:automations").get()` gives live facts for launchers, menu items and slash commands. Pass `pocket.conversationId()` to `open(id, sheet)`, `schedule(id, when)` or `watch(id, pr?)`. The service has no transport or log reader. Its `ui` offers the app's sheet and confirmation controls, time formatters, server clock offset and second timer. See the shipped module for complete examples.

## The Browser screen

`pocket.use("browser")?.open(url)` shows the Browser panel in this session and opens an address. Omit `url` to watch the existing page. The service goes away when the Browser module stops. Its `browser.start` slot draws the start page, with a boolean `steer` prop: whether this person can drive it now.

A different screen can use the same transport, `pocket.use("core:browser")`. Pass the current `pocket.conversationId()` as `id`. A stale session cannot send a new request. The server checks access to each request as it does for the native app: people who can see the session can watch, only the driver can control the page, and only the owner can open local files or list local servers.

- `get(id)` reads a frozen snapshot or `null` until the session's first update. Read it as the component draws. It includes `available`, `open`, `url`, `title`, `loading`, `viewport` (width and height), `preset`, `canGoBack`, `canGoForward`, `errors`, `logs`, and `problem`. `sizes` gives the dimensions of the `desktop`, `mobile` and `tablet` presets.
- `frame(id, after, signal?)` waits for a frame newer than sequence number `after` (start at `0`). It resolves to `{blob, seq, width, height}` or `{closed}` when there is no frame. Abort the request when the screen goes away.
- `console(id)` and `servers(id)` return promises for console entries and local servers.
- `control(id, action, body?)` sends a panel control and returns a promise for the response. Use `open` with an optional `{viewport}`, `navigate` with `{url}`, `viewport` with `{viewport}`, `input` with `{events}`, or `back`, `forward`, `reload`, `stop`, `clear`. It cannot run the agent's browser tool.

## When one fails

What you get from `usePoint` is guarded. When a contribution throws, the app says so in a notice, and only that one is left out:

- A person's choice in a `slot` falls back to the default, and that to the `fallback` prop that you give the component.
- A component in a `list` or a `keyed` point draws its `fallback` prop, or nothing.
- A `run` that throws says so in a notice.

`usePoint` gives `null` when no module defines the point. In [safe mode](browser-modules.md#safe-mode), no browser module loads.

Browser modules are not isolated from one another. The guards keep a mistake in one place. They are no protection from code that you do not trust.

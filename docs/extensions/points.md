# Points and services

A browser module can let other modules extend it. It defines a **point**: a place with a name. Any module can contribute to it. A module can also offer a **service**: an object that other modules call. Pi Pocket's own modules use the same functions as yours. All of this is experimental since 0.38.0 ([API versions](reference/api-versions.md)).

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

When the owner [asks Pi to apply a drop-in](customize.md), `apply_customization` chooses its first available non-default view for each module's `slot` it contributes to, such as `pocket-home.welcome`. This also applies to `core:` slots marked selectable and to each [tool card](#tool-cards) key the module offers. The 2 [Files actions](#replace-the-files-actions) opt in separately. It does not choose other actions, companion-only slots, lists or other keyed points. Undo restores only the choices that changed and have not changed again.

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

Applying this module in the conversation chooses `files` for `read` and `write` in that browser. It leaves other tools and file viewers alone. An explicit choice for one tool wins over a `"*"` choice. Without either, a matching card from the module that installs the tool wins, then the installed transcript's card, then a plain step. A missing, rejected or failed card is skipped. Keeping the contribution's id lets the next edit take its place.

The component gets the resolved `slot` (for example `pocket-transcript.tool/read`), `model`, `actions`, `parts`, `pocket` and `BuiltIn`. Render `BuiltIn` or the required parts, not both. Only the transcript gives those mounts. A contribution does not grant access to tool arguments or results. [Describing your own tool](tool-calls.md) still works independently.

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

## Plans, checks, summaries and lessons

These are `slot`s of the app that the person can choose another view for. Pi Pocket's own are in `pocket-progress`, and for lessons in `memory`. The app keeps what they show, checks each action, and draws a plain version without them.

| Point                  | Draws                                        | Props                                                  | Mount                       |
| ---------------------- | -------------------------------------------- | ------------------------------------------------------ | --------------------------- |
| `core:plan-bar`        | plan mode, over the message box              | [`PlanBar`](reference/pocket.md#planbar)               | `Approve`, when it is there |
| `core:plan-draft`      | the sheet of a plan that Pi wrote            | [`PlanDraft`](reference/pocket.md#plandraft)           | `Text` and `Approve`        |
| `core:goal-bar`        | the check of Done when                       | [`GoalBar`](reference/pocket.md#goalbar)               | nothing                     |
| `core:context-summary` | the summary that stands for earlier messages | [`ContextSummary`](reference/pocket.md#contextsummary) | `Text`, while it is open    |
| `core:memory`          | the sheet of lessons, and what waits in it   | [`MemorySheet`](reference/pocket.md#memorysheet)       | each `lesson:<id>`          |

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

- `core:open-file` (Open a file) gets [`OpenFileInput`](reference/pocket.md#openfileinput) when someone opens a path in a message or tool card. For `src/app.ts:42` it gets `{ path: "src/app.ts", line: 42 }`, not the contents. Get the current session from `pocket.use("core:sessions").get()`. The path is a request, not permission to read.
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

- `core:widgets`: library `items` match `query`. Use `search(text)`, `open(id)`, `favorite(id)`, `share(id)` or, for a removable row, `remove(id)` to open its confirmation. Optional `parts.Ask` prepares a draft. Mount `parts["preview:" + id]`, `parts["short:" + id]` and `parts.Error` as needed. If the owner can turn on the tool, `parts.Enable` is required.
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

For a session list of your own, it offers `core:session-list`: each session's facts, and what the list does with sessions, such as archive or pin. The app draws a call that waits, and answers it: `Ask` is a place for that. See [`SessionListService`](reference/pocket.md#sessionlistservice).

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

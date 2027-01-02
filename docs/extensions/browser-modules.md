# Browser modules

A browser module is JavaScript that the app loads in the tabs of the people that it is for. It adds rail buttons, pages, sheets, panels, status-line items, menu rows, launcher actions, and chips, filters, and actions in the session list to the app. It gets `pocket`, the app's API for extensions. The members of `pocket` are in [the pocket reference](reference/pocket.md).

## Add a browser module

On the server, `web.client(entry, { access })` gives the module a browser module. `access` says who loads it ([Who may use it](routes.md#who-may-use-it)).

`entry` is the name of a file or a folder beside the module, not a link. The name has letters, digits, `.`, `_`, and `-`, and starts with a letter, a digit, or `_`.

- **A `.js` or `.mjs` file.** Pi Pocket serves this file alone.
- **A folder.** Its `index.js` loads first, and can import the other files of the folder. A stylesheet, or any other file, needs a folder.

## The default export

The app imports the browser module, and calls its default export with `pocket`. When the default export returns a function, that function runs when the module goes, as `pocket.onDispose` does.

```javascript
export const pocketApi = 1;

export default function setup(pocket) {
    const { html, useEffect, useState } = pocket;

    function Usage() {
        const [usage, setUsage] = useState(null);
        const [error, setError] = useState(null);

        useEffect(() => {
            const stop = new AbortController();

            pocket.api("usage", undefined, { signal: stop.signal }).then(setUsage, (failure) => {
                if (!stop.signal.aborted) {
                    setError(failure.message);
                }
            });

            return () => stop.abort();
        }, []);

        if (error) {
            return html`<div class="error-box">${error}</div>`;
        }

        return usage ? html`<p>${usage.total} tokens today</p>` : html`<${pocket.Loader} />`;
    }

    pocket.page({ id: "usage", title: "Usage", component: Usage });
    pocket.rail({ id: "usage", title: "Usage", icon: "pulse", page: "usage" });
}
```

Keep the top level of the module to declarations, and do its work in the default export: the app checks `pocketApi` after it imports the module ([API versions](reference/api-versions.md)). This module uses nothing that changed in version 2 of the extension API (a tool's `output`), so it keeps `pocketApi = 1` and still loads on Pi Pocket 0.18.

## Browser imports

Use relative imports within the module's folder. The app also supplies `preact`, `preact/hooks`, `htm`, `marked`, `dompurify`, `pele` and `katex` by name. No package install or CDN is needed. Do not import app files or internal vendor paths. Load a renderer only when the person needs it:

```js
const { render } = await import("pele");
const { svg } = render(source, {
    links: false,
    images: false,
    limit: 50_000,
    outputLimit: 1_000_000,
    maxEdges: 2_000,
});
```

Renderer output is not safe markup. Bound the input and output. Sanitize SVG with `DOMPurify.sanitize` (the default export of `dompurify` is `DOMPurify`), forbid active elements and strip external URLs, including CSS URLs, as Diagrams does. For math, use `(await import("katex")).renderToString(source, { trust: false, maxExpand: 1000, maxSize: 5 })` and sanitize the result too. Load the math fonts with `pocket.style("math.css")` when needed; put `@import url("/vendor/katex.css");` in that file. For ordinary Markdown, prefer `pocket.Markdown`, which already cleans its output.

## What the folder serves

- A folder serves its `.js`, `.mjs`, `.css`, and `.json` files, its images, and its fonts.
- It never serves `.ts` files, hidden files, `node_modules`, or a file through a link. A link could lead to such a file, or out of the folder.
- It serves files up to a size [limit](reference/limits.md#browser-modules).
- All the people that the browser module is for can read each file of those types in the folder. Keep no secret there. Keep the module's own data, such as a cache or settings, in another place: beside the module, or in a folder of its own in the data folder.
- When the file or the folder goes, or becomes a link, Pi Pocket tells the owner. Tabs cannot load the browser module until it is back.

## New versions

When you save a file that the folder serves, the browser module gets a new address, and the tabs load it again. This also applies to a folder that you make in it later. It also gets a new address each time that the module's server part loads. While a change of the server part waits to load, or did not load, a change of the browser module waits too ([Loading it again](modules.md#loading-it-again)).

- Only the types that the folder serves count. A `.log` or `.txt` file does not count, so a write to one loads nothing again. A `.json` file or an image counts.
- A restart of the server with the same files mostly keeps the address, so an open page stays as it is. Do not count on it: keep unsaved text with `useDraft`.
- Each version serves the files as they were when it went live, not as they are on disk. Only the address of the version that runs works. An older one gives a 404, so do not keep an address: make it from `import.meta.url`.
- Pi Pocket keeps these files in memory, up to a [limit](reference/limits.md#browser-modules). Past it, it serves a file from disk, and only while the file is unchanged. A changed file gives a 404 until its version goes live.
- Only a [limited number](reference/limits.md#browser-modules) of files and folders count. An edit past those gives no new address, so open tabs keep their version until the page loads again. Files past those are served as they are on disk.
- Pi Pocket watches a [limited number](reference/limits.md#browser-modules) of folders. It sees an edit in a deeper folder at its next look: when something that it watches changes, or when the module loads again.

## Rail buttons, menu rows, and launcher actions

- **`rail({ id, title, icon or iconPath, badge, … })`** adds a labeled button under **Tools** in the navigation rail or phone's bottom bar. Tools scrolls to reach all the contributed buttons ([limits](reference/limits.md#browser-modules)).
    - `icon` is the name of one of the app's icons: `pulse`, `grid`, `globe`, `key`, `chat`, `folder`, `search`, and more. An unknown name shows `grid`. `iconPath` is a 24×24 stroked SVG path of your own.
    - `badge` is a short count or word on the button. `0`, `NaN`, `-Infinity`, `""`, `"0"`, `null`, and `false` show no badge, as the app's own counts hide at 0. A large count, and `Infinity`, show as a capped count. Other numbers, negative or with decimals, show as they are. Long text is cut, with "…", in the button's label too, without cutting a character in two. The [limits](reference/limits.md#browser-modules) give the sizes.
- **`menu({ id, label, hint, group, … })`** adds a row to the menu's App group by default. Set `group: "session"` to show it only in a session. This field is experimental since 0.21.0; older apps ignore it and use the App group. Since 1.0.0, `"agent"` and `"automation"` are the groups of the session menu's Context page.
- **`launcher({ id, label, detail, icon or iconPath, keywords, … })`** adds an action to the launcher (Ctrl+K or ⌘+K).

Each of these does one thing when a person uses it:

- `page: "id"` opens a page that the module adds. A rail button that opens a page shows that the page is open, and closes it on a second tap.
- `sheet: "id"` opens a sheet that the module adds.
- `panel: "id"` opens a panel that the module adds, and closes it on a second tap of a rail button.
- `run: () => …` runs a function.

The buttons, rows, and actions of modules show in the order that the server lists the modules. An edit keeps a module's place.

App menu rows show in the menu without a session. Session menu rows show only in a session, in its menu. Both groups use the same row action and update rules.

## Pages and sheets

To change the body of an existing page, sheet or panel, check [its screen target](points.md#existing-screens) first. The calls below add screens of your own.

**`page({ id, title, component, escape, swipe })`** shows in the place of the conversation, as the subagents board does, with its title and a close button. On a phone, it fills the screen.

- Esc and back close it. Esc never closes it while an input method composes a character.
- `escape: false` keeps Esc for the page. Esc still closes a sheet, the launcher, or PiP over it, and the close button and back still close the page.
- On a narrow touch screen ([limits](reference/limits.md#browser-modules)), a swipe to the right on the page goes back. A swipe in a field or in a sideways scroller does not. In an app on an iPhone's or iPad's home screen, a swipe in from the left edge also goes back.
- `swipe: false` starts no back swipe on the page, at the edge too. A `data-no-swipe` attribute on an element starts no swipe on it or in it: use it on a slider, or a canvas that people draw on.

**`sheet({ id, title, component, wide, size })`** adds a sheet like the app's own.

The components of pages and sheets get `pocket` and `close`. A sheet's component also gets the `props` that it was opened with (`pocket.openSheet(id, props)`).

- `close` closes only that page or sheet, of that version, while it shows. When you keep it for later, it closes nothing else. `pocket.closePage()` closes the module's page that shows, and [`pocket.openHome()`](reference/pocket.md#openhome) goes home.
- A page or sheet with an `id` that the module never added says that the module no longer has it.

Use [`pocket.Confirm`](reference/pocket.md#confirm) for a destructive action in the sheet. It focuses Keep it, handles Escape and Back, and restores focus. It only calls your handlers: it cannot approve a tool or grant access.

### Keep an open draft

An edit replaces the component, not the opening. So does another arrangement of the window around it. To keep unsaved work, opt in with `draftVersion` on `pocket.page`, `pocket.sheet` or `pocket.panel` (experimental since 1.0.0). For each piece that should survive the change, use the same name in both versions:

```js
function Name({ useDraft = (_, initial) => pocket.useState(initial) }) {
    const field = pocket.useRef(null);
    const [name, change, resumed] = useDraft("name", "", field);

    return pocket.html`<input
        ref=${field}
        aria-label="Project name"
        value=${name}
        onInput=${(event) => change(event.currentTarget.value)}
    />`;
}

pocket.sheet({ id: "name", title: "Name a project", draftVersion: "1", component: Name });
```

- `useDraft` is like `useState`. Use each name once, in your component or its own children. A detail editor should include the item id in the name and mount with that key. Keep only small, cloneable data here. Never put secrets, callbacks, requests, or an instruction to save or send in it. There is no storage or sync. The next version of **this module** can read what you kept. A wrapper gets none of it.
- For 1 text that several people type in at the same time, a new drop-in can copy the optional [live-text helper](../../contrib/live-text/README.md). It is for text that is shared on purpose, not for a private draft.
- `resumed` is true for a value carried across a change, including Undo. Skip any initial focus in that case. On the web, pass a ref to a plain text field, textarea or scrolling region mounted with the hook. The host can keep its scroll position. For a field it can also keep focus and selection if the person did not move away. Without a ref the data still works.
- Give `change` the value of each `input` event, also while an input method composes a word (`event.isComposing`). An edit waits for the end of that word. Another arrangement of the window ends it: the words that you reported stay, and the person goes on after them.
- With `frame: "own"`, draw one `data-dock` root. Only refs inside that root can keep position. A separate overlay, sibling or a screen wrapper's controls are not part of the dock.
- The draft ends when the page, sheet or panel closes, the person, role or session changes, or the shape changes. Another piece of the same [page with an address](#pages-with-an-address) keeps it: a draft for one item needs that item's id in its name. Give `draftVersion` a new id when you change what the data means. Settings and locked modules do not get the hook. Other clients may not have it either.

#### A draft in a step

A [`pocket-transcript.step-extra`](views.md#individual-steps) can opt in the same way (experimental, since 1.0.0). Put `draftVersion` beside its `component`, which then gets `useDraft`:

```js
function Note({ useDraft = (_, initial) => pocket.useState(initial) }) {
    const field = pocket.useRef(null);
    const [note, change] = useDraft("note", "", field);

    return pocket.html`<input
        ref=${field}
        aria-label="Note"
        value=${note}
        onInput=${(event) => change(event.currentTarget.value)}
    />`;
}

pocket.contribute("pocket-transcript.step-extra", {
    id: "note",
    title: "Note",
    key: "read",
    draftVersion: "1",
    component: Note,
});
```

- Each step on the screen has its own draft. The name `"note"` is enough: do not add the id of the call.
- It goes on through a new version of this module, also an Undo, while the step stays on the screen. Opening or closing the detail of that step does not end it.
- It ends when the step goes from the screen: its group folds, or the person opens another session. It also ends when the person or role changes, the shape changes, the module goes off, or the component or a new setup fails. Nothing brings it back. Save what must last with [your own route](routes.md) when the person asks for it.
- A setup that takes time leaves nothing to draw. The words come back with the new version, but a word of an input method ends there.
- Only what you give to `useDraft` stays. `useState`, a request on its way and what you fetched start again, so show that they load.
- Other list points, and a component that another module draws through `pocket.usePoint`, do not get the hook.

#### A draft in a view or layer

A [view](views.md) and a [layer](points.md#layers) that the app draws can opt in too (experimental, since 1.0.0). Put `draftVersion` in the spec of `pocket.contribute`, `pocket.view` or `pocket.layer`. The component gets the same `useDraft`:

```js
pocket.layer({
    id: "mark",
    title: "Marks",
    screens: ["screen:queue:sheet:queue"],
    contracts: { "screen:queue:sheet:queue": 1 },
    place: "row",
    draftVersion: "1",
    component: Note,
});
```

- Each place has its own draft: a view in its part of the app, or a layer on 1 screen. With `place: "row"`, each row has 1. It goes with its row when the order changes, so the name `"note"` is enough. A module that draws its own rows gives `screen.Row` a `key` with the id. Without it, the draft ends when the order changes.
- It goes on through a new version of your module. A new version of the screen's own module, or of another author's view there, does not end the draft of a layer.
- It is for the person and the session that show. A `workspace` view stays when the person opens another session, but its draft starts empty there, and is not back later.
- When 1 view of yours draws inside another, such as `conversation` in `workspace`, give both a `draftVersion`. A new version of the outer one mounts the inner one again, and only a place that keeps a draft hands over the drafts inside it.
- It ends when the place goes: the row, the sheet or page, or the part of the app. It also ends with Reset view, when the module goes off, when the shape changes, and when the component or a new setup fails.
- While a setup takes time, the app's own drawing shows in the place of a view, and nothing in that of a layer. The words come back after it, if the place is still there: the same row, on the same open screen.
- A view gets an empty `<template>` before and after what it draws. A layer gets no other element.
- What a module draws itself (`pocket.usePoint`), and what Pi Pocket ships, do not get the hook.

### Pages with an address

On the web, a page can opt into links, reload, Back and Forward (experimental since 1.0.0). Its address belongs to Home or to the session already open, for example `/s/12#x/inbox/list/unread`. This is not a public link. A person must already have access to the session and module. If either is unavailable, only the underlying app shows. An ordinary page remains a temporary layer.

```js
pocket.page({
    id: "list",
    title: "Inbox",
    address: true,
    component({ piece }) {
        const filter = piece === "unread" ? "unread" : "all";

        return pocket.html`<a href=${pocket.pageHref("list", "unread")}>Unread</a>
            <button onClick=${() => pocket.openPage("list")}>All</button>
            <${List} filter=${filter} />`;
    },
});
```

Use `pocket.openPage("list", { piece: "unread" })` for a step, and `replace: true` in the same options for a correction. `pageHref` takes only a page registered by your module. It returns a relative link, not authority to open another session. Check `typeof pocket.pageHref === "function"` on older clients.

**Only public, non-sensitive UI state.** Addresses stay in history, bookmarks and copies. Use fixed tab names or public item keys, never tokens, secrets, names, session contents or prose. A piece is at most 256 UTF-16 code units, with no control characters. Treat every piece as untrusted: choose from known values, otherwise show the start. Never perform a write because of an address. The host encodes the piece for you.

### Desktop dialogs

On a desktop (960 px and wider, with a mouse or trackpad), a sheet with a `size` is a dialog of that width: `small`, `form`, `list`, or `wide` ([`SheetSpec`](reference/pocket.md#sheetspec)). Its head stays at the top, and its body scrolls. Phones and tablets show the same sheet as before. These classes give a desktop layout and change nothing on a phone:

- `dialog-bar`: the action bar. Put it last in the sheet. It stays at the foot of the dialog, with its buttons at the right in their natural widths. Put the primary button last.
- `dialog-setting`: a setting on one line. Its first child (the label, with a hint in it) is at the left. The control after it is at the right, 280 px wide. A `p` after the control is a hint under the label. A `Switch`, and an `input` with `inputmode="numeric"`, keep their own width.
- `dialog-row`: a row of a list on one line. Its children are columns: the second one takes the free room. A `row-reveal` control in it shows on hover or focus.

## Panels and the status line

These, and slots, came in 0.19.0, and are experimental: they can change in a minor release ([API versions](reference/api-versions.md)). Check that they are there (`typeof pocket.panel === "function"`) to work with an older app too.

**`panel({ id, title, component, icon or iconPath, badge, wide })`** shows beside the conversation, in the place where the Browser and Files panels dock.

- One panel shows at a time. A panel that opens closes the Browser, Files, or People panel, and each of them closes it.
- The top bar gets a button that opens and closes it, where there is room. The places (the menu's tiles, and the places button by the message box on a phone) get one too.
- On a screen narrower than 1100 px, it covers the conversation, as the Files panel does. Back closes it.
- It shows only in a session. The tab keeps it open across a reload. It closes when its module goes.
- `pocket.openPanel(id)` and `pocket.closePanel()` open and close it. Its component gets `pocket` and `close`, as a page's does.

**`status({ id, text, short, title, tone, … })`** adds an item to the status line under the message box, before the spend.

- `short` is what the item says on a narrow line. A line that does not fit on one row takes the items' short forms before the guard loses its word.
- `title` is its tooltip. On a touch screen, a tap on the line says it.
- `tone` is `"warn"`, `"error"`, or `"muted"`: greyed, for a service that is out of reach.
- With `page`, `sheet`, `panel`, or `run`, the item is a button. Without them, it only shows.
- Update it from a timer or an event: `const item = pocket.status({ … }); item.update({ text })`.

**`topbar({ id, title, icon or iconPath, badge, … })`** adds a button to the top bar, after the app's own buttons for the session's places and before the menu. It does one thing, as a rail button does.

**`composerButton({ id, title, icon or iconPath, … })`** adds a button on the left of the message box's row; in a box up to 480 px wide (a phone's) it is in the row's **⋯** sheet instead, listed by its title. **`insertText(text)`** puts text into the message box for the person to send: a prompt template, a snippet, a screenshot's description. It never sends.

**`pip.ask(text, { send })`** gives the person's PiP, their assistant, a message of the module's: the findings of an analyser, a question about what the module shows. By default it opens PiP and puts the text in its message box, for the person to read, edit, and send. With `send: true` it sends at once, but only just after the person tapped or pressed a key anywhere in the app (so send only from their own action, such as a button's `run`); elsewhere the answer is `{ ok: false, reason }`. It never throws for a person who has no PiP, and resolves with `{ ok: false, reason: "PiP is not available" }`. The text starts with a line that names the module, and PiP reads it as the person's own message, so fence what the module did not write (a session's title, a web page) as untrusted data. It came in 0.26.0, and is experimental. Check for it first: `pocket.pip?.ask`.

**`composerKey({ id, keys, label, run(box) })`** adds a key in the message boxes, the session's and PiP's: Ctrl+W to delete a word, Alt+Backspace, keys of an editor you are used to. It comes before the box's own keys. `run` gets the box's `text`, its selection (`start`, `end`), and `set(text, caret)`, which edits the box as typing does. It came in 0.20.0, and is experimental. A browser tab never gets some keys, such as Ctrl+W, which closes the tab: they reach the page only in an installed app's window, if at all.

**`dictation({ id, label, recognition })`** gives the mic in the message boxes a recognizer of the module's, in place of the browser's own speech recognition: a speech engine on the server, say. `recognition()` makes one object for each dictation, with the part of the Web Speech API's `SpeechRecognition` that the app uses (`start`, `stop`, `abort`, `onresult`, `onerror`, `onend`); the app does the rest, as with the browser's. The mic then shows in browsers that have no speech recognition, such as Firefox. It came in 0.32.0, and is experimental. The built-in Hush module (`src/server/extensions/hush.ts`) uses it.

**`speech({ id, label, speak, prepare })`** gives Assistant mode a speech output provider when the person turns on **Spoken replies** in App settings. `speak(text, { signal, onlevel })` returns a promise that resolves when playback finishes, stops at once when `signal` aborts, and may report live playback levels (`0`–`1`) through `onlevel`. An optional `prepare(text)` hint runs once as PiP's answer starts streaming so a local engine can warm up before `speak`. The built-in Pippen voice module (`src/server/extensions/pippen-voice.ts`) uses it.

**`onConversation(listener)`**, **`messages({ before, limit, signal })`**, and **`reveal(id)`** let a module follow the session the tab shows, read its people's messages a page at a time, and scroll the transcript to one: an outline of a long session, a list of its questions. The app loads earlier history for `reveal`, and the server checks access for each page. They came in 0.20.0, and are experimental.

**`replyAction({ id, label, run(reply) or sheet })`** adds an action under Pi's answers, before More: "Send to Linear", "Read aloud". `run` gets the answer as `{ id, text, conversationId }`, and a sheet gets it as the prop `reply`.

## The session list

These came in 0.20.0, and are experimental. Check that they are there (`typeof pocket.sessionChips === "function"`) to work with an older app too. Session tags, a built-in module (`src/server/extensions/session-tags.ts`), uses all four.

- **`sessionChips({ id, chips(session) })`** puts chips under the titles of rows: `chips` gives `[{ label, title, run }]` for a session. A chip with `run` is a button. The chips wrap, and the row grows to show them all (since 0.33.0); the space beside them opens the session. Appearance's **Session details** hides only Session tags' chips.
- **`sessionSearch({ id, words(session) })`** gives words that the session list's search and the launcher match, after the title and the folder. A row that only a word matches shows the word.
- **`sessionFilter({ id, title, icon or iconPath, badge, match, … })`** adds a button in the search field, which does one thing, as a rail button does. The first 3 show. While `match` is a function, the button is lit, and the list shows only the sessions that every filter that is on keeps. `update({ match: null })` turns it off. Its `started(id)` runs when a person starts a session with New in the list's head while it is on.
- **`sessionAction({ id, label, run(ids) or sheet, access })`** adds an action on sessions: in the sheet that a finger held on a row opens, in the menu that a right-click on a row opens, and in the bar while sessions are selected. `run` gets the session ids; a sheet gets them as the prop `sessions`. Only people who can steer see it, unless `access` is `"view"`. With `row: true` (since 0.32.0, experimental), it also shows as a small button with its `icon` or `iconPath` at the right end of each row, while a mouse is over the row or the keyboard's focus is in it; its `run` gets that row's id, `[id]`. Without `row`, `icon` and `iconPath` show nothing on rows.

`chips`, `words`, and `match` get a [`SessionInfo`](reference/pocket.md#sessioninfo), `{ id, title, cwd, archived, updatedAt }`. They must answer at once, not with a promise: one that returns a promise stops its module in that browser, as a throw does, and a filter that failed hides no session. The list can reuse their results: unchanged rows can skip `chips`, and unchanged session data and list settings can skip `words` and `match`. Keep them fast, read the module's own state in them, and do not call `pocket` in them. When that state changes, give `update` a new function: the same function draws nothing again ([Redraws](#redraws)). One that throws stops its module in that browser.

On the server, `request.sessions()` in a route gives the sessions that the person can see ([Routes](routes.md#the-request)). Check ids against it before you change data about them.

### Buttons on rows

A row draws none of the app's own buttons on hover since 0.31.0. A module can put its own there: `sessionAction` with `row: true`. This came in 0.32.0, and is experimental. An older app ignores `row`, and shows the action only in the menus.

- The button is a 26 px square with the action's icon, in the place of the row's right side, left of a family's count. The title ends before it. Its tooltip and its accessible name are the `label`.
- It shows while a mouse is over the row, and while the keyboard's focus is in the row: Tab from the row goes to it, and Enter or Space runs it. It does not show while Ctrl/⌘ drags a selection, or on a row in Priority's Needs you, which has Review or Dismiss there.
- A touch screen has no hover, and a button that is not seen would take taps. There the row draws no button: a long press opens the row's sheet, which has the action.
- A row shows at most 2 such buttons, the first in the server's order of modules. The others stay in the menus.
- The app calls nothing of the module while it draws a row. A `run` that throws or rejects says so in a notice, and a slow one holds nothing.

A button that opens the session and starts dictation in its message box:

```javascript
pocket.sessionAction({
    id: "dictate",
    label: "Open and dictate",
    icon: "mic",
    row: true,
    run: ([id]) => pocket.openConversation(id, { dictate: true }),
});
```

From the selection bar, `run` gets all the selected ids: this one opens the first. `dictate` is in [`openConversation`](reference/pocket.md#openconversation).

## Slots and layout

The top bar's buttons, the status line's items, the places' tiles, the message box's buttons on its left, the actions under Pi's answers, and the navigation rail's items (since 1.0.0) are **slots**: lists of named items, the app's own (`core:files`, `core:spend`) and modules' (`ext:<module>:<id>`). The same rules place them all, so a module, or a person, can change how they show.

- **Where a module's item goes:** give a status item, a top bar button, a message box button, or an action under answers `before` or `after` an id: `pocket.status({ id: "watts", text, after: "core:context" })`.
- **Arranging a slot:** `pocket.arrange("topbar", { hide: ["core:artifacts"], order: ["core:files", "core:browser"] })` hides and reorders items, the app's own too, in the tabs that load the module. This is for an owner who wants their own layout in a drop-in.
- **A person's own choice wins.** Appearance → Layout lists the parts of the app. Each part opens to its items, with a switch to show or hide each one and arrows to move it. An item that a module hid says so there, and the person can show it again. Reset goes back to the defaults and what modules arranged.
- **Fixed items** always show, in their places: the menu, More under an answer, the connection's warning, and Lancet Guard. Send, Stop, the mic, and Steer, Queue and Interrupt are not in a slot.

[The pocket reference](reference/pocket.md#slots) lists the ids of each slot.

To replace one of these places, or arrange the whole window, use a [view](views.md).

To show data from a service on your network, read it in a route on the server ([Other sites](#other-sites)), and send it to the tabs with `web.send`, or let the browser module poll the route. One reading on the server can serve every tab.

## Ids and updates

- Each thing that a module adds has an `id` of its own: letters, digits, `.`, `_`, `:`, and `-`, that starts with a letter or a digit, up to a [length](reference/limits.md#names).
- To add a thing with the same `id` again replaces it.
- Each `rail`, `menu`, `launcher`, `page`, `sheet`, `panel`, `status`, `topbar`, `composerButton`, `replyAction`, `sessionChips`, `sessionAction`, `sessionFilter`, and `sessionSearch` returns `{ update(patch), remove() }`. `update` takes an object.

## Redraws

The app draws what a module changed at the next frame, one time for all its changes. So a module costs the app one redraw in each frame at most, at any refresh rate, as an animation does. A hidden tab draws no frames, so it draws by a short timer ([limits](reference/limits.md#browser-modules)), which the browser can slow.

- Adding the same thing again, or an update that changes nothing, draws nothing.
- Values are the same only when they are the very same value. A new array or function is a change, each time.
- Many changes at the same time draw one time.

Change what the module added from an event, a timer, or an effect, not while a component draws. Give each effect its dependencies. A module that changes what it added each time it draws, or each time an effect of its drawing runs, redraws the app in each frame until the owner turns it off. Pi Pocket does not stop it.

Pi Pocket stops a module in that browser, as one that failed ("was stopped in this browser: it redraws without end"), until the page loads again or the module changes, when:

- One task makes too many calls to `pocket`, over more than one second ([limits](reference/limits.md#browser-modules)). All of `pocket` counts, but not `h`, `html`, `Fragment`, the hooks, the components, and the time formatters. This stops a loop of microtasks, which holds the page, and also a long batch with heavy work between its calls. Then its calls throw until the next task, `pocket.api` too, so an `await` loop rejects and a `.then` chain stops.
- It opens and closes its pages or sheets too many times in one second, or again and again with no task between ([limits](reference/limits.md#browser-modules)).

Nothing outside a module can stop a loop that never yields and calls nothing of `pocket`. This is also true for a loop that catches the error that the calls of a stopped module throw. Such a loop holds the tab.

## Look like the app

- The pieces take what the app's own pieces take: `Icon({ name or path, size })`, `Loader({ label })`, `Spinner({ label })`, `Markdown({ text })`, and `Switch({ on, label, onChange, disabled })`.
- Say times as the app does: `formatAgo(at)` ("5 minutes ago") and `formatDuration(ms)` ("2m 04s").
- Use the app's colors, which follow the theme: `var(--text)`, `var(--muted)`, `var(--accent)`, `var(--bg)`, `var(--card)`, `var(--line)`, `var(--err)`, `var(--warn)`, and `var(--ok)`.
- Use these classes: `button` (with `primary`), `error-box`, `muted`, `small`, `mono`, `setting` (a row with a label and a control), and in a sheet the [desktop dialog](#desktop-dialogs) classes.

Pi Pocket keeps these names. They are part of [the theme surface](reference/theme-surface.md#extensions-css-names), and a module can use its other tokens too. The rest of its CSS can change.

To load a stylesheet of your own, put it in the module's folder, and call `pocket.style(path)`. The stylesheet goes in the app's own cascade layer: it wins and loses against the app's rules by specificity and order, and a theme's rules win over both. Do not add a `<link>` of your own: it would be outside the layers, and win over the app and the theme alike.

## Portable components

To draw a view that both clients support, use `pocket.ui` (experimental since 1.0.0). It gives you components for the same `h` or `html` call, not another registration API. For example, a heading and a button:

```js
const { h, ui } = pocket;

function Heading({ label, open }) {
    return h(
        ui.Row,
        { style: { gap: "8px" } },
        h(ui.Text, {}, label),
        h(ui.Spacer),
        h(ui.Button, { "aria-label": "Open", onClick: open }, h(ui.Icon, { name: "folder" })),
    );
}
```

Use `pocket.host?.runtime === "web"` for a part that needs the browser. `"desktop"` means native Desktop. Neither means that every extension point exists in that client. Check for the feature you need. Common props, icon names and the other components are in [`PortableUI`](reference/pocket.md#portableui).

## When it fails

A browser module fails alone, and the rest of the app continues.

- A module that throws while it loads or sets up says so in a notice, and in Menu → Extensions ("In this browser: …"). What it added goes. What it tries later, such as a timer that it left, adds and opens nothing, and its `onDispose` runs at once.
- When the component of a page or sheet throws, or a component in it, its place shows "… failed:" and the reason. This stays until the page or sheet closes, or until the module replaces the component (adds it again, or calls `update({ component })`). An error with no value shows "it gave no reason". Always throw an `Error`.
- Some throws can escape this: from a class's constructor, from a method that is a getter, and from an effect's cleanup when the component goes. From a lifecycle method that is a class field, such as `componentWillMount = () => …`, the box shows Preact's own words when the component first draws.
- A `run` that throws or rejects says so in a notice.
- Only the browser's console catches what an event handler in a component throws. Catch it in the handler, and show what went wrong.

An edit loads the module again. A module that did not import for another reason, such as the network, loads again when the page loads again. When the owner turns a module off, its page and sheet close, and back does not open its sheets again.

## Safe mode

A browser module that hangs or breaks the tab can keep you from the Extensions sheet, where you turn it off. Safe mode loads no browser modules in one tab.

1. Open the app with `?noext=1` at the end of its address, for example `https://…/?noext=1`. On a sign-in link, put it in the page to go to next: `/login?token=…&next=/?noext=1`.
2. A notice says that the tab is in safe mode. In the Extensions sheet, each module that the tab would load says "off in this tab".
3. Turn off the module that breaks the app. Its server part still runs until you turn it off.
4. To leave safe mode, use the button in the Extensions sheet, or open the app with `?noext=0` (or `false`, `off`, or `no`).

The tab keeps safe mode when it loads again (in its session storage, `pocket.noext`). Other tabs do not. An app on a home screen has no address bar: open the address in the browser.

## Other sites

The page allows nothing from another site. The app's content security policy allows scripts and requests only to the app itself. To show data from another service, get it in a route on the server, where its key stays.

## See also

- [Points and services](points.md): modules that extend one another.
- [File viewers](file-viewers.md): `pocket.fileViewer`.
- [Sources for `@`](mentions.md): `pocket.mention`.
- [How tool calls show](tool-calls.md): `pocket.toolCall`.
- [Events](events.md): live updates from the server.
- [examples/server-status.js](../examples/server-status.js): a page on the rail, with a route and events.

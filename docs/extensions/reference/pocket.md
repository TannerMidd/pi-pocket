# pocket

`pocket` is the app's API for a browser module: the argument of the browser module's default export. With it, a browser module adds rail buttons, menu rows, launcher actions, pages, sheets, panels, and status-line items, and sets how the calls of its tools show. It also calls its module's routes and gets its module's events. [Browser modules](../browser-modules.md) tells you how to write one, and what happens when it fails.

The types are `Pocket` and the types that it uses, in [types/pocket.d.ts](../../../types/pocket.d.ts). A browser module is JavaScript: [Types for your editor](types.md) tells you how to use the types in JSDoc.

## The browser module

### `default`

```ts
default(pocket: Pocket): void | (() => void) | Promise<void | (() => void)>;
```

Since 0.14.0 · Stable

The browser module's default export. The app imports the module and calls this function with `pocket`. When the function returns a function, that function runs when this version goes, as with `pocket.onDispose`.

### `pocketApi`

```ts
pocketApi?: number;
```

Since 0.14.0 · Stable

The version of the extension API that the browser module needs. An app with an older version does not set it up. The app reads it after it imports the module, so keep the module's top level to declarations. [API versions](api-versions.md) tells you more.

### `pocketService`

```ts
pocketService?: object;
```

Since 1.0.0 · Experimental

An optional named export, typed with [`BrowserService`](#browserservice). It belongs to this browser module. A reader asks for a specific version with [`resolveService`](#resolveservice). It does not register a service with `provide`.

## About the module

### `version`

```ts
readonly version: number;
```

Since 0.14.0 · Stable

The version of the extension API. It is the same number as `web.api` on the server.

### `pocketVersion`

```ts
readonly pocketVersion: string | undefined;
```

Since 0.16.0 · Stable

The connected server's package version, from its server metadata. It can be `undefined` when a new browser connects to a server older than 0.16.0. It is not `pocket.version`, which remains the extension API level. This read-only value does not check for updates.

### `module`

```ts
readonly module: string;
```

Since 0.14.0 · Stable

The module's name: the name of its file without `.ts`.

### `title`

```ts
readonly title: string;
```

Since 0.14.0 · Stable

The module's title, as the Extensions sheet shows it.

### `host`

```ts
readonly host: { readonly runtime: "web" | "desktop" };
```

Since 1.0.0 · Experimental

Which client draws this module. The browser and an installed web app give `"web"`. The native Desktop runtime gives `"desktop"`. Check `pocket.host?.runtime` before using a host-specific feature. This is not the server's `Host` and grants no permissions.

## Drawing

These are the app's own Preact and htm. Use them, and not a copy of your own, so that your components draw as the app's components do.

### `h`

```ts
readonly h: typeof h;
```

Since 0.14.0 · Stable

Preact's `h`.

### `html`

```ts
html(strings: TemplateStringsArray, ...values: unknown[]): VNode | VNode[];
```

Since 0.14.0 · Stable

htm, bound to the app's Preact: write components as tagged templates, such as `` html`<p>${text}</p>` ``.

### `Fragment`

```ts
readonly Fragment: typeof Fragment;
```

Since 0.14.0 · Stable

Preact's `Fragment`.

### `useState`

```ts
readonly useState: typeof useState;
```

Since 0.14.0 · Stable

Preact's `useState` hook.

### `useEffect`

```ts
readonly useEffect: typeof useEffect;
```

Since 0.14.0 · Stable

Preact's `useEffect` hook.

### `useLayoutEffect`

```ts
readonly useLayoutEffect: typeof useLayoutEffect;
```

Since 0.14.0 · Stable

Preact's `useLayoutEffect` hook.

### `useRef`

```ts
readonly useRef: typeof useRef;
```

Since 0.14.0 · Stable

Preact's `useRef` hook.

### `useMemo`

```ts
readonly useMemo: typeof useMemo;
```

Since 0.14.0 · Stable

Preact's `useMemo` hook.

### `useCallback`

```ts
readonly useCallback: typeof useCallback;
```

Since 0.14.0 · Stable

Preact's `useCallback` hook.

### `useReducer`

```ts
readonly useReducer: typeof useReducer;
```

Since 0.14.0 · Stable

Preact's `useReducer` hook.

## Pieces

The app's own components, so that a module looks like the rest of the app.

### `ui`

```ts
readonly ui: PortableUI;
```

Since 1.0.0 · Experimental

Shared components for `pocket.h` and `pocket.html`. Use [a portable component](../browser-modules.md#portable-components) where both hosts can draw your view. Check for `pocket.ui` on older clients. See [`PortableUI`](#portableui).

### `Icon`

```ts
readonly Icon: FunctionComponent<IconProps>;
```

Since 0.14.0 · Stable

One of the app's icons by `name`, or an icon of your own by `path`. See [`IconProps`](#iconprops).

### `Spinner`

```ts
readonly Spinner: FunctionComponent<LoaderProps>;
```

Since 0.14.0 · Stable

The app's spinner. Screen readers read its `label`. See [`LoaderProps`](#loaderprops).

### `Loader`

```ts
readonly Loader: FunctionComponent<LoaderProps>;
```

Since 0.14.0 · Stable

The app's spinner with its `label` beside it, for a page or sheet that loads. See [`LoaderProps`](#loaderprops).

### `Markdown`

```ts
readonly Markdown: FunctionComponent<MarkdownProps>;
```

Since 0.14.0 · Stable

Shows Markdown. It cleans the HTML that it makes, as the app does for Pi's replies. See [`MarkdownProps`](#markdownprops).

### `Switch`

```ts
readonly Switch: FunctionComponent<SwitchProps>;
```

Since 0.14.0 · Stable

The app's on and off switch. See [`SwitchProps`](#switchprops).

### `Confirm`

```ts
readonly Confirm: FunctionComponent<ConfirmProps>;
```

Since 1.0.0 · Experimental

An inline question with Keep it and an action of the module’s own. It grants no permission and cannot answer an approval. See [`ConfirmProps`](#confirmprops).

### `HtmlPreview`

```ts
readonly HtmlPreview: FunctionComponent<{ source: string; title?: string }>;
```

Since 1.0.0 · Experimental

HTML drawn as a page, with its scripts off.

### `Marked`

```ts
readonly Marked: FunctionComponent<{ text: string; hits?: readonly number[] }>;
```

Since 1.0.0 · Experimental

Text with the letters at `hits` (indexes) marked.

### `PlaceTile`

```ts
readonly PlaceTile: FunctionComponent<PlaceTileProps>;
```

Since 1.0.0 · Experimental

A tile of the app's places: an icon with a count or a dot, and a label.

### `Slide`

```ts
readonly Slide: FunctionComponent<{
    box: { at: number; size: number; instant: boolean } | null;
    axis?: "x" | "y";
}>;
```

Since 1.0.0 · Experimental

The bar that a `useSlide` box draws.

### `useBack`

```ts
useBack(open: boolean, close: () => void): void;
```

Since 1.0.0 · Experimental

A hook: while `open` is true, back calls `close`, which must make `open` false.

### `usePresence`

```ts
usePresence<T>(value: T | null | undefined, ms?: number): [T | null, boolean];
```

Since 1.0.0 · Experimental

A hook: keeps a value for `ms` after it goes, so that it can animate out. Gives the value, and whether it leaves.

### `useScrollMore`

```ts
useScrollMore(): (element: HTMLElement | null) => void;
```

Since 1.0.0 · Experimental

A hook: a ref for a vertical scroller. Its `data-more` says `up`, `down` or `both` until it all fits. The ref watches scrolling, size and content changes and stops when the element goes.

### `useSlide`

```ts
useSlide(
    ref: { readonly current: Element | null },
    selector: string,
    axis?: "x" | "y",
    key?: unknown,
): { at: number; size: number; instant: boolean } | null;
```

Since 1.0.0 · Experimental

A hook: where the element that matches `selector` stands in `ref`, for `Slide`. Measured again when `key` changes.

### `dragWidth`

```ts
dragWidth(
    event: PointerEvent,
    options: {
        element: HTMLElement;
        property: string;
        widthAt(event: PointerEvent): number;
        done(width: number): void;
    },
): void;
```

Since 1.0.0 · Experimental

Drags an element's width from a `pointerdown`. `done` gets the width when the pointer lets go.

### `panelsBeside`

```ts
panelsBeside(): boolean;
```

Since 1.0.0 · Experimental

Whether panels stand beside the conversation now. In a narrower window they cover it.

### `highlight`

```ts
highlight(lines: readonly string[], lang: string): VNode[];
```

Since 1.0.0 · Experimental

Lines of code in the app's colors, one node for each line.

## Times

The app's words for times, so that a module says them as the rest of the app does.

### `formatAgo`

```ts
formatAgo(at: number): string;
```

Since 0.32.0 · Experimental

How long ago `at` was, in milliseconds since the epoch, in words, rounded to the nearest unit: "just now" under 30 seconds, then "5 minutes ago", "3 hours ago" until the hours round to 48, and "2 days ago". A time in the future is "just now".

### `formatDuration`

```ts
formatDuration(ms: number): string;
```

Since 0.32.0 · Experimental

A span of `ms` milliseconds, short, as the app shows how long work takes: "18s" under a minute, "2m 04s" under an hour, then "1h 02m". It rounds to the second, and a span below 0 is "0s".

## Who and where

### `me`

```ts
me(): Person | null;
```

Since 0.14.0 · Stable

The person who uses this tab, as `{ id, name, role }`, or `null` before sign-in.

### `conversationId`

```ts
conversationId(): number | null;
```

Since 0.14.0 · Stable

The id of the session that this tab shows, a number as in its address (`/s/12`), or `null` when it shows none.

### `openConversation`

```ts
openConversation(
    id: number | string,
    options?: { artifact?: string; version?: number; dictate?: boolean },
): void;
```

Since 0.16.0 · Stable

Open a positive integer conversation id through normal app navigation. This closes the extension page and keeps normal Back behavior. Sheets close when changing conversations; call `pocket.closeSheet()` first to close your own sheet even when that conversation is already open. The server still checks access; an id grants no access. Invalid ids throw. Use a bound start's `session` or a human list item's `conversationId`, not a private app URL.

`options.artifact` (since 0.29.0 · experimental) opens the app's artifact viewer on that artifact of the conversation, after the conversation opens. `options.version` is a positive integer; without it the viewer shows the latest version. It returns nothing. The server still checks access when the conversation loads, so a missing artifact or no access fails quietly, as in the Artifacts sheet. A `artifact` that is not a string, or a `version` that is not a positive integer, is ignored. Older apps ignore `options` and only open the conversation.

`options.dictate` (since 0.32.0 · experimental): `true` starts dictation in the session's message box once it shows, as the mic does, with the module's recognizer (`pocket.dictation`) or the browser's. It never sends. When this browser cannot dictate, or the box does not show within 10 seconds (a viewer has none), a notice says so. Use it only for a person's own action, such as a row button's `run` ([`SessionActionSpec`](#sessionactionspec)): the mic must never start by itself. Older apps ignore it and only open the conversation.

```js
// A page lists artifacts that agents made in other sessions: a tap opens one in the viewer.
html`<button
    onClick=${() => pocket.openConversation(ask.session, { artifact: "intake-502-check", version: 2 })}
>
    Read the plan
</button>`;
```

### `openHome`

```ts
openHome(): void;
```

Since 1.0.0 · Experimental

Goes home as the app's own Home does, from a session, a page of any module, or a board. The page closes, an unsent draft stays with its session, and Back works as usual. On a phone, home is the session list, or the `home` view that the person chose. Use it only for a person's own action. A sheet can stay open over home when home is already under it: call `pocket.closeSheet()` first to close your own. A version of the module that is gone goes nowhere.

```js
if (pocket.openHome) {
    pocket.rail({ id: "studio", title: "Studio", icon: "home", run: () => pocket.openHome() });
}
```

### `onConversation`

```ts
onConversation(listener: (conversationId: number | null) => void): () => void;
```

Since 0.20.0 · Experimental

Calls `listener` with the id of the session the tab shows, or null, at once, and again each time it changes: another session opens, the person goes to the list, or they lose access to it. Returns how to stop. It also stops when this version of the module goes. A listener that throws is logged, and the others go on.

### `messages`

```ts
messages(options?: MessagesOptions): Promise<MessagePage>;
```

Since 0.20.0 · Experimental

Reads a page of the people's messages in the session the tab shows, oldest first: Pi's answers, tool calls, and notes are not in it. Neither is an input a module stored as its own kind, even while it shows as a message ([`web.presentEntry`](web.md#presententry)). A user message that a module's `userPrefix` presents stays in: it is a message to Pi, as it was before. With no `before`, it is the newest `limit` messages (50 by default, up to 200). The page's `before` is the cursor for the page before it, and null at the start. Read pages until `before` is null to have them all. The messages are those of the transcript: after a New context, the earlier ones are not in it.

The server checks the person's access to the session for each page. A page is from the session that the tab showed when it was asked for (`conversationId`): compare it with the one shown now before you use it. It rejects with an error whose `status` is 409 when its cursor is stale, as after a compaction: read again from the newest. Abort it with `signal`. With no session open, or from a version of the module that is gone, the page is empty. See [`MessagesOptions`](#messagesoptions), [`MessagePage`](#messagepage), and [`MessageInfo`](#messageinfo).

The text is what people wrote, and can hold anything they pasted. Keep it in memory only for as long as you show it, and show it as text, not HTML.

### `reveal`

```ts
reveal(id: string): Promise<boolean>;
```

Since 0.20.0 · Experimental

Scrolls the transcript of the session the tab shows to a message, and highlights it, as Find does. It loads earlier entries first when the transcript does not have them yet. A sheet that shows closes, so the transcript shows; the focus stays where it is, and with reduced motion on, it does not scroll smoothly. It resolves true once the message shows, and false when it cannot: it is not in this session's transcript, the session changed while it loaded, or a newer reveal (or a jump in the app) came first. Use the `id` of a [`MessageInfo`](#messageinfo). An id that is not a positive whole number throws.

```js
// An outline of the session's messages, in a sheet: each one jumps to its message.
pocket.sheet({
    id: "outline",
    title: "Outline",
    component() {
        const [messages, setMessages] = pocket.useState(null);

        pocket.useEffect(() => {
            const stop = new AbortController();

            pocket.messages({ limit: 200, signal: stop.signal }).then(
                (page) => setMessages(page.messages),
                () => setMessages([]),
            );

            return () => stop.abort();
        }, []);

        return messages === null
            ? pocket.html`<${pocket.Loader} />`
            : messages.map(
                  (message) =>
                      pocket.html`<button class="list-item" onClick=${() => pocket.reveal(message.id)}>
                          ${message.text.split("\n")[0]}
                      </button>`,
              );
    },
});
```

### `entryPresentation`

```ts
entryPresentation(kind: string, mode: "open" | "folded" | "hidden"): void;
entryPresentation(kind: string): "open" | "folded" | "hidden" | undefined;
```

Since 0.28.0 · Experimental

How this browser shows one of this module's inputs (`web.presentEntry` on the server). `kind` is `x.<module>.<name>`. `open` shows the message. `folded` shows one line, which opens to the text: that is also how it shows when this browser has no choice. `hidden` keeps the turn and shows nothing until Find jumps to it. The model still reads the message in full.

With a mode, it sets this browser's choice; the same mode again changes nothing. With the kind alone, it returns the choice, or undefined when there is none yet. A person can choose too: the message sheet of any of these rows has Show, Fold, and Hide for every input of its kind. So set a mode only when there is none, or from a command the person runs, and a person's choice stays theirs. The choice stays in this browser, and its other tabs follow it.

A kind that is not this module's throws, and so does a mode that is not one of those three. This browser remembers a limited number of kinds; past it, the one chosen longest ago is forgotten ([limits](limits.md#presentations)). Where the browser cannot store it, the choice lasts until the tab reloads. On an older app, check for it first.

```js
if (typeof pocket.entryPresentation === "function" && !pocket.entryPresentation("x.notes.note")) {
    pocket.entryPresentation("x.notes.note", "hidden");
}
```

## Routes and events

### `api`

```ts
api<T = unknown>(
    path: string,
    body?: object,
    options?: { method?: WebMethod; signal?: AbortSignal },
): Promise<T>;
```

Since 0.14.0 · Stable

Calls one of the module's own routes, and gives the JSON that it returns.

- Without `body`, it sends a GET. With `body`, it sends a POST with `body` as JSON. `method` sets another method: `api("items/3", undefined, { method: "DELETE" })`.
- A query string in `path` goes to the handler's `query`: `api("usage?days=7")`.
- `signal` stops the call.
- When the server answers with an error, the promise rejects with an error that has the server's words and its `status`.
- It rejects at once for a path out of the module's routes: a path with a `.` or `..` part, a leading `//`, or a scheme such as `https:`.
- A version that has gone cannot start a call against its replacement. This does not cancel a call already sent.
- When another version went live [as one change](../customize.md#change-several-files-as-one), a page that still has the one before gets an error with `status` 409, and its call reaches no route. The page changes a moment later.

### `on`

```ts
on<T = unknown>(event: string, run: (data: T) => void): () => void;
```

Since 0.14.0 · Stable

Calls `run` with the data of each `event` that the module sends with `web.send`. It returns a function: call it to stop. The app keeps no events for a page that is closed. Thus a page that opens must first get the data that is current, and then listen. [Events](../events.md) tells you more.

### `shareRecord`

```ts
shareRecord(target: {
    collection: string;
    row?: string;
    label?: string;
    conversationId?: number;
}): boolean;
```

Since 1.0.0 · Experimental

Opens the host's sharing sheet for one row of a [`web.records`](web.md#records) collection with `grants: true` declared by this module. Pass the row's `id` only for the owner. Omit `row` for the [sharing tree](../records.md#sharing-trees), including the controls for a scoped manager. Give `conversationId` for a conversation collection and omit it for an app collection.

```js
pocket.shareRecord({ collection: "tasks", row: task.id, label: task.fields.title, conversationId });
```

The optional `label` helps the owner recognize the row. The sheet shows it as plain text (up to 100 characters) alongside the module and collection. It stays in this tab and never selects a row or grants access.

Returns `false` if the browser cannot open the sheet. Opening it grants nothing. The host checks access, lists eligible people and saves the owner's choice of read, edit or no access. If the list changed, review the current access before trying again. If a link blocks the change, the sheet names the collection to check first. For example, share a project before its tasks and revoke access to the tasks before the project. [Share button example](../records.md#share-individual-rows).

### `useRecordQuery`

```ts
useRecordQuery<T = unknown>(path: string, targets: readonly Parameters<Pocket["onRecords"]>[0][]): {
    loading: boolean; data?: T; error?: Error; refresh(): void;
};
```

Since 1.0.0 · Experimental

Subscribe to 1–64 [`onRecords`](#onrecords) targets, then GET this module's own route. Call as a hook in a component. List **every** collection the route depends on, including the target of a join. Visible changes, a provider switch and reconnect cause a fresh read. The hook aborts superseded requests, clears stale results, and stops listening on unmount. It does not grant access. [Live dashboard](../records.md#query-a-table).

### `onSharing`

```ts
onSharing(listener: (online: boolean) => void): () => void;
```

Since 1.0.0 · Experimental

Calls `listener` initially, when sharing changes for this account and when the event connection changes. It gives only the connection status, never a roster, names, ids or a target. Clear stale data and cancel any older read. If `online`, read again through your module's authorized route. Return the stop function from the effect. Removing the module stops its listeners. For row changes, use `onRecords` too. See the [Cast example](../records.md#sharing-trees).

### `onRecords`

```ts
onRecords(
    target: { module?: string; collection: string; conversationId?: number },
    listener: () => void,
): () => void;
```

Since 1.0.0 · Experimental

Tells a view to refresh when its visible records change, including a grant or revocation. The callback gets no data. Read through your own route, including on first display, and clear the view when access fails. Return the stop function from the effect that opens the view. The host also stops listening when this version of the module goes away.

Omit `module` to watch your own collection. For another module, give its name or the same `cap:` name you use with [`web.use`](web.md#use). The selected provider must allow the caller through the collection's `services` policy. A change of provider also invalidates the chart. Give `conversationId` only for conversation scope. For a collection without `grants: true`, only the owner can listen. This does not watch an adoption bridge. [Live chart example](../records.md#keep-a-chart-live).

### `watchQuery`

```ts
watchQuery?<F = RecordValues>(
    target: {
        module?: string;
        collection: string;
        conversationId?: number;
        query: RecordQueryV2<F>;
    },
    onChange: (current: RecordQueryResultV2<F> | undefined, error?: Error) => void,
): PocketQueryWatchHandle<F>;
```

Since 1.0.0 · Experimental

Keeps a record query live. `onChange` gets the first result, then each change: the host sends only the rows that entered, changed, or left the query's window. A gap or a reset reads the query again in full. When access ends, `onChange` gets `undefined` and an error with status 403. The handle gives `watchId`, the `current` result, and `stop()`. The host also stops the query when this version of the module goes away. A tab watches up to 32 queries. `target` is as for [`onRecords`](#onrecords). The host runs the query, not your route: when it reads a collection without `grants: true`, also as a join target, only the owner can watch it. Feature `recordsV2`: check that it is there.

### `data`

```ts
readonly data: PocketData;
```

Unreleased · Experimental

Reads of this module's tables that its manifest's `browser.reads` declares, as this tab's person: `get`, `query` and `watch`. A table with no row grants is read only in the owner's own tabs. Until the release that lands it, each read rejects, and `watch` throws, with `feature_unavailable`.

### `settings`

```ts
settings(): Promise<{ fields: SettingField[]; values: Record<string, SettingValue | null>; set: string[] }>;
```

Since 0.22.0 · Experimental

The module's settings ([`web.settings`](web.md#settings)) as the person in this tab may read them: the fields, each value (the owner's or the default), and which ones the owner set. A secret field's value is left out of `values`; `set` says whether it is set. It rejects with a 404 when the module declares no settings, or is off.

### `onSettings`

```ts
onSettings(run: () => void): () => void;
```

Since 0.22.0 · Experimental

Calls `run` after the owner changes the module's settings: read them again with `settings()`. It returns a function: call it to stop.

## Adding to the app

Each thing that a module adds has an `id` of its own. To add one with the same `id` again replaces it. [Names](names.md#what-a-browser-module-adds) gives the rules for ids.

What a module adds draws at the next frame, one time for all its changes since the last frame. Change what you added from an event, a timer, or an effect, and not while a component draws. A module that changes what it added each time that it draws is stopped in that browser. [Browser modules](../browser-modules.md) tells you about these rules.

### `rail`

```ts
rail(spec: RailSpec): Added<RailSpec>;
```

Since 0.14.0 · Stable

Adds a button under **Tools** in the navigation rail or phone's bottom bar. A person can pin it to the rail. Since 1.0.0, `group` can put it in **Activity**, or in the navigation itself. See [`RailSpec`](#railspec).

### `place`

```ts
place(spec: PlaceSpec): Added<PlaceSpec>;
```

Since 1.0.0 · Experimental

Adds a tile among the session's places: in the menu, and in the sheet beside the message box. A [panel](#panel) has a tile without it. A person can hide and move it in Appearance → Layout. See [`PlaceSpec`](#placespec).

### `menu`

```ts
menu(spec: MenuSpec): Added<MenuSpec>;
```

Since 0.14.0 · Stable

Adds a row in the menu's App group by default. `group: "session"` puts it in the Session group, shown only when a session is open. The `group` field is experimental since 0.21.0. See [`MenuSpec`](#menuspec).

### `launcher`

```ts
launcher(spec: LauncherSpec): Added<LauncherSpec>;
```

Since 0.14.0 · Stable

Adds an action in the launcher (Ctrl+K, or ⌘+K). See [`LauncherSpec`](#launcherspec).

### `page`

```ts
page(spec: PageSpec): Added<PageSpec>;
```

Since 0.14.0 · Stable

Adds a page. A page shows in the place of the session, as the subagents board does. See [`PageSpec`](#pagespec).

### `sheet`

```ts
sheet<P extends object = object>(spec: SheetSpec<P>): Added<SheetSpec<P>>;
```

Since 0.14.0 · Stable

Adds a sheet, as the app's own sheets. See [`SheetSpec`](#sheetspec).

### `panel`

```ts
panel(spec: PanelSpec): Added<PanelSpec>;
```

Since 0.19.0 · Experimental

Adds a panel beside the conversation, in the place where the Browser and Files panels dock. One panel shows at a time: a panel that opens closes the Browser, Files, or People panel, and they close it. On a narrow screen it covers the conversation, and back closes it. The top bar (where there is room) and the places get a button that opens it. See [`PanelSpec`](#panelspec).

### `status`

```ts
status(spec: StatusSpec): Added<StatusSpec>;
```

Since 0.19.0 · Experimental

Adds an item in the status line under the message box, before the spend. With an action, the item is a button. On a line too narrow for one row, the item shows its `short` text, before the guard loses its word. See [`StatusSpec`](#statusspec).

### `topbar`

```ts
topbar(spec: TopbarSpec): Added<TopbarSpec>;
```

Since 0.19.0 · Experimental

Adds a button in the top bar, after `core:files` and before `core:people` and the menu. On a phone, and without room in the pane, it goes from the top bar, and the menu gets a row for it. See [`TopbarSpec`](#topbarspec).

### `composerButton`

```ts
composerButton(spec: ComposerButtonSpec): Added<ComposerButtonSpec>;
```

Since 0.19.0 · Experimental

Adds a button on the left of the message box's row, after the app's own (Attach, the model, Plan). Send, Stop, the mic, and Steer, Queue and Interrupt stay on the right. The row is always one row. In a message box up to 480 px wide (a phone's), these buttons are not in the row: they are in one **⋯** button after the model, which opens a sheet that lists them by icon and title, in the order of the row, with a dot on ⋯ and the badge's count in the sheet when a button has one. A choice runs what the button runs. So give each button a clear `title`, which names it in the sheet, and keep its `icon` simple. Above 480 px they are in the row as before. See [`ComposerButtonSpec`](#composerbuttonspec).

### `replyAction`

```ts
replyAction(spec: ReplyActionSpec): Added<ReplyActionSpec>;
```

Since 0.19.0 · Experimental

Adds an action under Pi's answers, before More. Its `run` gets the answer, or its sheet gets it as the prop `reply`. See [`ReplyActionSpec`](#replyactionspec) and [`Reply`](#reply). The actions show under each finished answer, as the app's own (Discuss, Pin, Copy) do.

### `sessionChips`

```ts
sessionChips(spec: SessionChipsSpec): Added<SessionChipsSpec>;
```

Since 0.20.0 · Experimental

Adds chips under the titles of rows in the session list. They always show, except Session tags' chips, which need Appearance's **Session details**. Each row calls `chips` when it draws. Unchanged rows can skip a draw. See [`SessionChipsSpec`](#sessionchipsspec) and [`SessionChip`](#sessionchip). A row with chips is taller: since 0.33.0 they wrap onto as many lines as they need, and the row grows to show them all. The space beside them opens the session, as the row does.

### `sessionAction`

```ts
sessionAction(spec: SessionActionSpec): Added<SessionActionSpec>;
```

Since 0.20.0 · Experimental

Adds an action on sessions. It shows in the sheet that a finger held on a row opens, in the menu that a right-click on a row opens, and in the bar under the list while sessions are selected (Ctrl/⌘+click, or Select). Its `run` gets the ids of the sessions, or its sheet gets them as the prop `sessions`. With `row: true` (since 0.32.0), it is also a button on each row, which shows on hover or keyboard focus. See [`SessionActionSpec`](#sessionactionspec).

### `sessionFilter`

```ts
sessionFilter(spec: SessionFilterSpec): Added<SessionFilterSpec>;
```

Since 0.20.0 · Experimental

Adds a filter button in the session list's search field. The field keeps its room: the first 3 filters show, in the order that the server lists the modules, and only those filter the list. A tap does what the button does, such as open a sheet where a person chooses. A sheet opens over the drawer, which stays. While `match` is a function, the filter is on: the button is lit (`data-state="on"`), a line over the list says **Filtered by** and the filter's `title` (a tap there does what the button does, so let it change or clear the filter), and the list shows only the sessions that `match` keeps, with every other filter that is on and the search. `update({ match: null })` turns it off. See [`SessionFilterSpec`](#sessionfilterspec).

### `sessionSearch`

```ts
sessionSearch(spec: SessionSearchSpec): Added<SessionSearchSpec>;
```

Since 0.20.0 · Experimental

Adds words that find sessions: the session list's search and the launcher match them after the title and the folder. A row that only a word matches shows the word after its title, and the launcher shows it in the result's details. See [`SessionSearchSpec`](#sessionsearchspec).

### `composerKey`

```ts
composerKey(spec: ComposerKeySpec): Added<ComposerKeySpec>;
```

Since 0.20.0 · Experimental

Adds a key in the message boxes: the session's and PiP's. It comes before the box's own keys, so it can take any of them, Enter too. While an input method composes text, keys go to it, not to modules. When two modules give the same key, the one earlier in the server's order of modules gets it. The Keyboard shortcuts sheet lists it with its `label`. Some keys never reach a page: in a browser tab, the browser keeps keys such as Ctrl+W, Ctrl+T, and Ctrl+N for itself. See [`ComposerKeySpec`](#composerkeyspec) and [`ComposerBox`](#composerbox).

```js
// Ctrl+W deletes the word before the caret, or the selection, as in a terminal.
pocket.composerKey({
    id: "delete-word",
    keys: "Ctrl+W",
    label: "Delete the word before the caret",
    run(box) {
        const start =
            box.start === box.end
                ? box.text.slice(0, box.start).replace(/\S+\s*$|\s+$/, "").length
                : box.start;

        box.set(box.text.slice(0, start) + box.text.slice(box.end), start);
    },
});
```

### `dictation`

```ts
dictation(spec: DictationSpec): Added<DictationSpec>;
```

Since 0.32.0 · Experimental

Gives the mic in the message boxes, the session's and PiP's, a recognizer of the module's: a speech engine on the server, say, in place of the browser's own speech recognition (which Chrome runs on Google's servers). While one is added, the mic, Alt+V, and the **⋯** sheet's Dictate use it, and the mic shows in browsers with no speech recognition of their own, such as Firefox; its tooltip says "Dictate with" and the `label`. Assistant mode also listens exclusively through a module's recognizer. When two modules give one, the first in the server's order of modules is used. `remove` gives the mic back to the browser's recognition; a dictation already listening goes on until it stops. The app does the rest as it does with the browser's: words at the caret, the draft, the notices. See [`DictationSpec`](#dictationspec) and [`DictationRecognition`](#dictationrecognition).

### `speech`

```ts
speech(spec: SpeechSpec): Added<SpeechSpec>;
```

Since 0.32.0 · Experimental

Registers a speech provider for spoken replies in Assistant mode. When a person enables **Spoken replies** in App settings and PiP answers in Assistant mode, the app calls `prepare(text)` once when PiP's answer first starts streaming (with the plain text so far, so a server-backed speech engine can warm up), and when the answer completes converts the finished answer to plain text (Markdown stripped, fenced code blocks replaced by "a code block" and code spans with symbols by "some code", links replaced by their text, technical words such as file paths, URLs, commit hashes, flags, and identifiers said as words, emoji dropped, capped at about 2,000 characters) and calls `speak(text, { signal, onlevel })`. Assistant mode stays in its speaking state until the returned Promise settles, and aborts `signal` immediately when the person clicks Stop, presses Escape, closes the overlay, or starts a follow-up. A provider may call `onlevel` with a `0`–`1` level about 30 times a second so the waveform follows the voice; without it, the strands move in a gentle synthetic rhythm. When several modules register a speech provider, the first in the server's order of modules is used. See [`SpeechSpec`](#speechspec) and [`SpeechOptions`](#speechoptions).

### `fence`

```ts
fence(spec: FenceSpec): Added<FenceSpec>;
```

Since 0.28.0 · Experimental

Registers a component for one or more fenced-code languages. The app renders it with exactly `{ source, lang, streaming }`: the code text, the language label from the fence, and whether the Markdown is still streaming. The component uses the app's Preact and can use the Preact functions in `pocket`. Language matching ignores case. When registrations match the same language, the first one in server module order, then registration order, wins, except that migrated shipped defaults (`pocket-diff-fences` for `diff` and `patch`) yield to ordinary registrations. See [`FenceSpec`](#fencespec), [`FenceProps`](#fenceprops), and [`Added`](#added).

### `surfaceComponent`

```ts
surfaceComponent(spec: SurfaceRenderSpec): Added<SurfaceRenderSpec>;
```

Since 0.31.0 · Experimental

Draws a surface component that the module registered on the server with [`web.surfaceComponent`](web.md#surfacecomponent). The app renders it with `{ props, value, set, act, disabled }` ([`SurfaceRenderProps`](#surfacerenderprops)), in a Preact component of the module's own. The renderer is the owner's installed code, never the card's. A surface component in a browser without this module shows its text. See [`SurfaceRenderSpec`](#surfacerenderspec) and [`Added`](#added).

### `mathInline`

```ts
mathInline(spec: MathInlineSpec): Added<MathInlineSpec>;
```

Since 0.28.0 · Experimental

Registers the renderer for inline `$…$` and display `$$…$$` math. The app calls `mount(element, source, display)` for each math element: `element` is the code element, `source` is the formula without delimiters, and `display` is true for display math. Math parsing is on only while a registration is active. When multiple registrations exist, the first one in server module order, then registration order, wins. See [`MathInlineSpec`](#mathinlinespec) and [`Added`](#added).

### `fileViewer`

```ts
fileViewer(spec: FileViewerSpec): Added<FileViewerSpec>;
```

Since 1.0.0 · Experimental

Offers another way to show files of some types, wherever a file opens: a path in a reply, a step, or the Files panel. The app's own view of text, Markdown, pages, and images comes first, and the person can choose the viewer there. For a binary file, which the app does not show, the first viewer shows at once. See [`FileViewerSpec`](#fileviewerspec) and [`Added`](#added).

### `mention`

```ts
mention(spec: MentionSpec): Added<MentionSpec>;
```

Since 1.0.0 · Experimental

Adds a source to the list that `@` opens in the message box, below widgets and files. The module gets only the words after `@`, never the draft. A choice puts its text in the box, and sends nothing. See [`MentionSpec`](#mentionspec) and [`Added`](#added).

### `insertText`

```ts
insertText(text: string, options?: { inline?: boolean; mention?: boolean }): void;
```

Since 0.19.0 · Experimental

Puts text into the message box of the session that the tab shows, after what is there: on a new paragraph, or with `inline: true`, after a space. With `mention: true` (experimental since 1.0.0), it is a file mention, as the Files panel puts one. The person sends it, or not: it never sends. A sheet that shows closes, so the box shows. With no session open, it does nothing. Text past 100,000 characters throws.

### `pip`

```ts
readonly pip: PipApi;
```

Since 0.26.0 · Experimental

The part of `pocket` that talks to the person's PiP, their assistant. It has one method, `pip.ask`. See [`PipApi`](#pipapi).

### `arrange`

```ts
arrange(slot: SlotName, arrangement: Arrangement): { remove(): void };
```

Since 0.19.0 · Experimental

Hides or reorders the items of a slot, the app's own too, in the tabs that load the module. A second call for the same slot replaces the first. `remove` takes it back. When two modules arrange one slot, the one later in the server's order of modules wins. What a person chooses in Appearance → Layout wins over all modules: there, an item that a module hid says so, and the person can show it again. Fixed items always show, in their own places. See [Slots](#slots), [`SlotName`](#slotname), and [`Arrangement`](#arrangement).

### `definePoint`

```ts
definePoint<P extends object = object, D = unknown>(
    id: string,
    spec: PointSpec<P, D>,
): Added<PointSpec<P, D>> & {
    readonly id: string;
    readonly Component: FunctionComponent<P & { fallback?: ComponentChildren; forKey?: string }>;
};
```

Since 1.0.0 · Experimental

Defines a place that other modules contribute to. Its full name is `<module>.<id>`. See [Points and services](../points.md).

### `contribute`

```ts
contribute(
    point: "screen:core:sheet:session",
    spec: SessionMenuBehavior,
): Added<SessionMenuBehavior>;
contribute<Name extends keyof PointMap>(point: Name, spec: PointMap[Name]): Added<PointMap[Name]>;
contribute<P extends object = object, D = unknown, I = unknown>(
    point: string,
    spec: ContributionSpec<P, D, I>,
): Added<ContributionSpec<P, D, I>>;
```

Since 1.0.0 · Experimental

Contributes to a point: another module's (`<module>.<id>`), one of the app's own views (`home`), or an [existing screen](../points.md#existing-screens) (`screen:<module>:<kind>:<id>`). It waits for a point that is not there yet. See [Points and services](../points.md).

### `layer`

```ts
layer<S = ScreenBody>(spec: LayerSpec<S>): Added<LayerSpec<S>>;
```

Since 1.0.0 · Experimental

Adds something beside the body, or beside each row, of each [existing screen](../points.md#existing-screens) that it names, whoever draws them. Layers of other modules stay. It shows on a screen where the person chose it: [apply the drop-in](../customize.md). See [Layers](../points.md#layers) and [`LayerSpec`](#layerspec).

### `screen`

```ts
screen(target: string): ScreenContract | null;
```

Since 1.0.0 · Experimental

The [contract](#screencontract) of a screen that a module in this tab publishes now, such as `screen:tasks:page:tasks`, or null. It has no live data. On an older Pi Pocket, `pocket.screen` is missing.

### `usePoint`

```ts
usePoint<T = unknown>(point: string): T | null;
```

Since 1.0.0 · Experimental

A hook: what a point holds now. A component for a `slot`, an array for a `list`, a `KeyedPoint` for a `keyed` one, and null when no module defines it. Give the shape you expect as the type. See [Points and services](../points.md).

### `provide`

```ts
provide(service: object): void;
```

Since 1.0.0 · Experimental

Offers other modules a service, one for each module. It counts from when the module is set up. See [Points and services](../points.md).

### `use`

```ts
use(service: "core:sessions"): SessionsService;
use(service: "core:files"): FilesService;
use(service: "core:diff"): DiffService;
use(service: "core:artifacts"): ArtifactsService;
use(service: "core:home"): HomeService;
use(service: "core:session-list"): SessionListService;
use(service: "core:automations"): AutomationService;
use(service: "core:media"): MediaService;
use(service: "core:boards"): BoardsService;
use(service: "core:peeks"): PeeksService;
use(service: "core:pip"): PipService;
use(service: "core:plan"): PlanService;
use(service: "core:goals"): GoalsService;
use(service: "core:memory"): MemoryService;
use<T extends object = object>(service: string): T | undefined;
```

Since 1.0.0 · Experimental

What a module offers now, or the app through a `core:` service. Undefined when it does not run. Do not keep it. See [Points and services](../points.md).

### `onService`

```ts
onService(service: string, run: () => void): () => void;
```

Since 1.0.0 · Experimental

Calls `run` when a service comes, changes, or goes. Returns how to stop. See [Points and services](../points.md).

### `resolveService`

```ts
resolveService<Name extends string, Version extends number, Methods>(
    module: Name,
    version: Version,
    methods: { [M in keyof Methods]-?: true },
): ServiceResolution<Methods>;
```

Since 1.0.0 · Experimental

Name a browser module (not a `core:` service), a positive integer version and every method the reader needs. `Methods` must contain only methods. Look up a fresh result when drawing. See [Versioned browser services](../points.md#versioned-browser-services) and [`ServiceResolution`](#serviceresolution).

### `view`

```ts
view<S extends ViewSlot>(
    spec: ViewSpec<S>,
): Added<Pick<ViewSpec<S>, "title" | "component">>;
```

Since 1.0.0 · Experimental

Offers the module's own version of a part of the app, such as the session list or the whole window. It shows only for a person who chooses it in Appearance → Layout. When it throws, is off, or still loads, the built-in part shows. The `id` must be the only one of the module's views, in all slots. [Views](../views.md) has the rules, and what each slot gives. See [`ViewSpec`](#viewspec) and [`ViewMap`](#viewmap).

### `preferences`

```ts
preferences(change?: Record<string, SettingValue | null>): Promise<{
    fields: SettingField[];
    values: Record<string, SettingValue | null>;
    set: string[];
}>;
```

Since 1.0.0 · Experimental

The preferences that the module declared with [`web.preferences`](web.md#preferences), as this person has them. They are the person's own, on all their devices. Without `change`, it reads them. With `change`, it saves those fields first, and the answer has the new values. `null` puts a field back to its default.

- `values`: each field's value: the person's, or the default.
- `set`: the names of the fields that the person changed.

It rejects when a value does not fit its field. The app also draws the fields in the Extensions sheet, so a module needs no settings screen. For the owner's settings, see [`settings`](#settings).

```js
const { values } = await pocket.preferences();

await pocket.preferences({ compact: !values.compact });
```

### `onPreferences`

```ts
onPreferences(run: () => void): () => void;
```

Since 1.0.0 · Experimental

Calls `run` when this person's preferences of the module change, in this tab or another one. Read them again with [`preferences`](#preferences). It returns how to stop, and stops when this version goes.

### `toolCall`

```ts
toolCall<A = Record<string, unknown>>(spec: ToolCallSpec<A>): { remove(): void };
```

Since 0.14.0 · Stable

Sets how the calls of one of the module's own tools show in transcripts and peek tiles. Without it, a call shows as the tool's name, with its arguments as JSON. It goes with the version that added it. See [`ToolCallSpec`](#toolcallspec). [How tool calls show](../tool-calls.md) tells you more.

## Opening and closing

A module opens and closes only its own pages and sheets. A version that is gone, or that failed, opens and closes nothing.

### `openPage`

```ts
openPage(id: string, options?: { piece?: string; replace?: boolean }): void;
```

Since 0.14.0 · Stable

Opens the module's page with this `id`. A sheet or the launcher over the page closes. For `address: true` (experimental since 1.0.0), `piece` defaults to `""`. `replace: true` corrects the current entry rather than adding a step. Use only public, non-sensitive values, as for `pageHref`.

### `pageHref`

```ts
pageHref(id: string, piece?: string): string;
```

Since 1.0.0 · Experimental

A same-site link to a [page with an address](../browser-modules.md#pages-with-an-address) on Home or the current session. Throws for an invalid piece or a page not registered by this module with `address: true`. A link confers no access.

### `closePage`

```ts
closePage(): void;
```

Since 0.14.0 · Stable

Closes the module's page that shows, whichever page it is.

### `openSheet`

```ts
openSheet(id: string, props?: object): void;
```

Since 0.14.0 · Stable

Opens the module's sheet with this `id`. Its component gets the fields of `props`.

### `closeSheet`

```ts
closeSheet(): void;
```

Since 0.14.0 · Stable

Closes the module's sheet that shows.

### `openPanel`

```ts
openPanel(id: string): void;
```

Since 0.19.0 · Experimental

Opens the module's panel with this `id`. It takes the place of the panel that shows. A page, or a sheet or the launcher, closes so that the panel shows. With no session open, the panel shows when a session opens.

### `closePanel`

```ts
closePanel(): void;
```

Since 0.19.0 · Experimental

Closes the module's panel that shows, whichever panel it is.

### `isPanelOpen`

```ts
isPanelOpen(id: string): boolean;
```

Since 1.0.0 · Experimental

Whether this module's panel is selected. A stale handle returns `false`.

### `keyHint`

```ts
keyHint(id: string): string;
```

Since 1.0.0 · Experimental

A tooltip suffix for this module's launcher action, such as ` (Alt+J)`. Give its local id. Without a key the suffix is empty.

### `reservedKey`

```ts
reservedKey(event: KeyboardEvent): boolean;
```

Since 1.0.0 · Experimental

Whether to leave the key to the app instead of forwarding it to a remote page. This includes the launcher, session numbers and global shortcuts.

## Notices, styles, and cleanups

### `notify`

```ts
notify(level: NoticeLevel, message: string): void;
```

Since 0.14.0 · Stable

Shows a notice, as the app's own notices: `"info"`, `"warning"`, or `"error"`. A module can show only a few notices in a short time, for all its versions together. Its actions that fail and its stylesheets that do not load count too. The app drops the rest. [Limits](limits.md#browser-modules) gives the numbers. A version that is gone, or that failed, shows none.

### `style`

```ts
style(path: string): Promise<boolean>;
```

Since 0.14.0 · Stable

Loads a stylesheet from the browser module's folder, such as `pocket.style("look.css")`, into the app's own cascade layer (a theme's rules win over it). The stylesheet goes with this version. A path out of the folder throws. When the stylesheet does not load, a notice says so. A browser module that is one file has no folder, so it cannot load a stylesheet.

The promise is experimental since 1.0.0. It gives `true` once the stylesheet applies, and `false` when it does not load, or when this version of the module goes first. It never rejects, so you can ignore it. Wait for it only before you show something that would look broken without its styles. It has no time limit. An `await` in the default export holds back all that the module adds, so do that only when nothing of it should show without its styles. An older Pi Pocket gives `undefined`, so there `await` goes on at once.

### `onDispose`

```ts
onDispose(dispose: () => void): void;
```

Since 0.14.0 · Stable

Runs `dispose` when this version goes: an edit replaces it, or the owner turns the module off. When the version is already gone, or failed, it runs `dispose` at once. The app does not wait for a browser cleanup: do at once what must be done.

## The objects you give

### `Action`

```ts
type Action =
    | { page: string; sheet?: never; panel?: never; run?: never }
    | { sheet: string; page?: never; panel?: never; run?: never }
    | { panel: string; page?: never; sheet?: never; run?: never }
    | { run: () => unknown; page?: never; sheet?: never; panel?: never };
```

Since 0.14.0 · Stable

What a rail button, a menu row, a launcher action, or a status item does when a person uses it. Give exactly one of these fields:

- `page`: the id of a page that the module adds. The button, row, or action opens it.
- `sheet`: the id of a sheet that the module adds. It opens it.
- `panel` (since 0.19.0, experimental): the id of a panel that the module adds. It opens it.
- `run`: a function that it calls. When the function throws, or its promise rejects, a notice says so.

A rail button or status item that opens a page or a panel shows when it is open. A second tap closes it.

Buttons, rows, and actions of modules show in the order in which the server lists the modules. An edit keeps the module's place.

### `RailSpec`

```ts
type RailSpec = (Action | { pins: () => readonly RailPin[] }) & {
    id: string;
    title: string;
    icon?: string;
    iconPath?: string;
    badge?: number | string | null | false;
    label?: string;
    group?: "tools" | "activity" | "navigation";
    available?: () => boolean;
    shows?: (where: { location: "bar" | "rail"; touchWide: boolean }) => boolean;
    getTitle?: () => string;
    getHint?: () => string;
    getBadge?: () => number | string;
    pressed?: () => boolean;
    current?: () => boolean;
    lit?: () => boolean;
    news?: () => boolean;
    alert?: () => boolean;
    press?: (event: PointerEvent, leave: () => void) => void;
    keepMenu?: boolean;
};
```

Since 0.14.0 · Stable

A button on the rail.

- `id`: the button's id in the module.
- `title`: the button's label.
- `icon`: the name of one of the app's icons, such as `pulse`, `grid`, `globe`, `key`, `chat`, `folder`, or `search`. An unknown name shows `grid`.
- `iconPath`: an icon of your own, as the `d` of a stroked SVG path in a 24 × 24 box.
- `badge`: a short count or word on the button. `0`, `NaN`, `-Infinity`, `""`, `"0"`, `null`, and `false` show no badge, as the app's own counts do at 0. A count that is too large shows a maximum with `+`. Long text is cut, also in the button's label, without cutting a character in two. [Limits](limits.md#browser-modules) gives the numbers.

The rest is since 1.0.0 and experimental. A function that throws, or returns another type, counts as not there.

- `group`: `"tools"` (the default) or `"activity"` for a row in that menu, which the person can pin to the rail. `"navigation"` gives the button a place of its own in the rail and in a phone's bar, with no row and no pin. The person can hide it in Layout.
- `shows`: for `"navigation"`, whether it shows in the rail or in the bar. `touchWide` is a large touch screen.
- `available`: whether the button is there now. Use it for a feature that can be off.
- `label`: the words under its pin, when `title` is too long. `getTitle`: the pin's tooltip now.
- `getHint`: short words in the row, instead of the badge. `getBadge`: the badge now.
- `pressed`: whether it is on now, for a `run` that turns something on and off. `current`: whether the sheet that `run` opens shows now.
- `lit`, `news`, `alert`: something works, something is new, or something needs attention.
- `press`: runs as the pointer goes down, before `run`. `leave()` closes the sheet or drawer that the button is in.
- `keepMenu`: with `true`, `run` leaves the menu open, as in [`MenuSpec`](#menuspec).
- `pins`: instead of an action, a list that changes, such as favorites. See [`RailPin`](#railpin). The person hides or shows them all together in Layout.

A module can leave a row out of Tools and Activity with `pocket.arrange("rail", { hide: ["core:peeks"] })`. A person who pinned that button keeps the pin. Running now (`core:running`) stays: what runs is found and stopped there.

The Tools drawer scrolls to show all the buttons.

### `RailPin`

```ts
interface RailPin {
    id?: string;
    title: string;
    label?: string;
    icon?: string;
    iconPath?: string;
    badge?: number | string | null | false;
    open?: boolean;
    toggles?: boolean;
    alert?: boolean;
    widget?: string;
    run(): unknown;
}
```

Since 1.0.0 · Experimental

One of the pins that a rail item with `pins` gives, 40 at most. `open` shows it as on, and `toggles` says that a press turns it on or off. `widget` is the id of the widget that it opens: while that widget says something short, those words show in the icon's place.

### `PlaceSpec`

```ts
type PlaceSpec = Action & {
    id: string;
    title: string;
    icon?: string;
    iconPath?: string;
    badge?: number | string | null | false;
    available?: () => boolean;
    getBadge?: () => number | string;
    pressed?: () => boolean;
    news?: () => boolean;
    newsLabel?: string;
    keepMenu?: boolean;
};
```

Since 1.0.0 · Experimental

A tile among the session's places. The fields are as in [`RailSpec`](#railspec). `newsLabel` says in words what the dot of `news` means. A top bar button with the same id in the module gets no second row in the menu.

### `MenuSpec`

```ts
type MenuSpec = Action & {
    available?: () => boolean;
    getHint?: () => string;
    icon?: string;
    iconPath?: string;
    id: string;
    label: string;
    hint?: string;
    group?: "app" | "session" | "agent" | "automation" | "activity";
    keepMenu?: boolean;
};
```

Since 0.14.0 · Stable

A row in the menu. It goes in the App group by default.

- `available`, `getHint` (since 1.0.0 · experimental): whether to show this row now, and its current hint instead of a fixed hint.
- `icon`, `iconPath`: the row's icon, as for a rail button.

- `id`: the row's id in the module.
- `label`: the row's words.
- `hint`: short words on the right of the row.
- `group` (since 0.21.0 · experimental): `"app"` (the default) shows the row in the App group, including without a session. `"session"` shows it in the Session group only when a session is open. Since 1.0.0, `"agent"` and `"automation"` show it in those groups of the session menu's Context page, and `"activity"` shows it under **This session** in Activity. Older apps ignore the field and use the App group.
- `keepMenu` (since 1.0.0 · experimental): with `true`, `run` leaves the menu open. Use it for a `run` that opens one of the app's sheets, so that back from the sheet is the menu again. A row with `sheet` does this already.

### `LauncherSpec`

```ts
type LauncherSpec = Action & {
    available?: () => boolean;
    getLabel?: () => string;
    getHint?: () => string;
    keyLabel?: string;
    runKey?: () => void;
    overPage?: boolean;
    listed?: boolean;
    slash?: {
        name: string;
        description: string;
        args?: string;
        run(arg: string): void | Promise<void>;
    };
    id: string;
    label: string;
    detail?: string;
    icon?: string;
    iconPath?: string;
    keywords?: string[];
    keys?: string;
};
```

Since 0.14.0 · Stable

An action in the launcher.

- `available`, `getLabel` (since 1.0.0 · experimental): whether to offer the action now, and its current label.
- `getHint` (since 1.0.0 · experimental): a key hint to show when there is no assigned key. It does not bind a key.
- `keyLabel`, `runKey`, `overPage` (since 1.0.0 · experimental): the label in Keyboard shortcuts, a different keyboard action and whether the key stays with the app over a remote page.
- `listed` (since 1.0.0 · experimental): with `false`, the launcher shows no row for it. Its `slash` command and its key work.
- `slash` (since 1.0.0 · experimental): a local command, without a leading slash. It cannot replace app commands, server commands or prompt templates. Removing the action removes its command.
- `id`: the action's id in the module.
- `label`: the action's words.
- `detail`: a line under the label. The default is the module's title.
- `icon`, `iconPath`: the action's icon, as for a rail button.
- `keywords`: more words that find the action when a person types them.
- `keys` (since 1.0.0 · experimental): a key that runs the action, such as `"Alt+Shift+D"` or `"Mod+Shift+L"` (`Mod` is ⌘ on Apple's systems, and Ctrl elsewhere). It needs Ctrl, Alt, or Cmd, or is a function key. The keys that open sessions (Alt+1 to Alt+9), the launcher's, and those that copy, paste, and undo are refused. The person's own keys and the app's come first. Older apps ignore the field. See [Action keys](../action-keys.md).

### `PageSpec`

```ts
interface PageSpec {
    id: string;
    title: string;
    component: ComponentType<PageProps & { screen?: ScreenHere }>;
    draftVersion?: string;
    screen?: ScreenSpec<PageProps>;
    address?: boolean;
    commandPieces?: readonly string[];
    escape?: boolean;
    swipe?: boolean;
}
```

Since 0.14.0 · Stable

A page in the place of the session. It has its title and a close button. On a phone, it fills the screen.

- `id`: the page's id in the module.
- `title`: the page's title.
- `component`: what the page shows. It gets [`PageProps`](#pageprops).
- `draftVersion` (since 1.0.0 · experimental): a stable id for the shape of the page's unsaved work. Gives the component `useDraft` on this client. Change it when older drafts no longer fit. Not for protected modules.
- `screen` (since 1.0.0 · experimental): what this page publishes for add-ons, a [`ScreenSpec`](#screenspec). Without it, nothing. The component then also gets `screen`, a [`ScreenHere`](#screenhere). See [Publish a screen of your own](../points.md#publish-a-screen-of-your-own).
- `address`: opt in to links, reload, Back and Forward on the web (experimental since 1.0.0). Back returns to the previous address, which can be another view of this page.
- `commandPieces` (since 1.0.0 · experimental): for an addressable page only, [declare](../points.md#change-command-destinations) 1 to 32 distinct public views an owner can choose as command destinations. Use fixed, non-sensitive names, never identifiers or queries. This does not limit ordinary links.
- `escape`: with `false`, the page keeps Esc for itself. Esc still closes a sheet, the launcher, or PiP over the page. The close button and back still close the page.
- `swipe`: with `false`, no swipe on the page goes back, also at the screen's edge.

Esc and back close a page. Esc does not close it while an input method composes a character. On a narrow touch screen, a swipe to the right on the page goes back. This is not so in a field, or in an area that scrolls sideways. In an app added to the home screen of an iPhone or iPad, a swipe in from the left edge also goes back. A `data-no-swipe` attribute on an element stops the swipe on it and in it, for example on a slider. [Limits](limits.md#browser-modules) gives the width.

### `SheetSpec`

```ts
interface SheetSpec<P extends object = object> {
    id: string;
    title: string;
    component: ComponentType<SheetProps<P> & { screen?: ScreenHere }>;
    draftVersion?: string;
    screen?: ScreenSpec<SheetProps<P>>;
    wide?: boolean;
    size?: "small" | "form" | "list" | "wide";
    settings?: boolean;
}
```

Since 0.14.0 · Stable

A sheet, as the app's own sheets.

- `id`: the sheet's id in the module.
- `title`: the sheet's title.
- `component`: what the sheet shows. It gets [`SheetProps`](#sheetprops).
- `draftVersion` (since 1.0.0 · experimental): a stable id for the shape of the sheet's unsaved work. Gives the component `useDraft` on this client. Change it when older drafts no longer fit. Not for settings or protected modules.
- `screen` (since 1.0.0 · experimental): what this sheet publishes for add-ons, a [`ScreenSpec`](#screenspec). Not with `settings`. Without it, nothing. The component then also gets `screen`, a [`ScreenHere`](#screenhere). See [Publish a screen of your own](../points.md#publish-a-screen-of-your-own).
- `wide`: with `true`, the sheet is wider.
- `size` (since 0.35.0 · experimental): its width on a desktop (960 px and wider, with a mouse or trackpad), for what it holds. `small` is 520 px: a confirm, or 1 or 2 fields. `form` is 680 px: settings and forms. `list` is 880 px: a list or a manager of items. `wide` is 1080 px: a list at the left and a detail at the right, for many items (about 8 or more) or a detail that fills the pane. A dialog is never mostly empty. Another value is `form`. On a desktop it takes the place of `wide`. The dialog is as tall as its content, up to 80% of the screen; `list` and `wide` have a minimum height. Phones and tablets show the sheet as before. [Desktop dialogs](../browser-modules.md#desktop-dialogs) has the classes for its rows and actions.
- `settings` (since 0.34.0 · experimental): with `true`, this sheet is the module's own settings view, so the Extensions inspector links to it instead of rendering a duplicate generic settings form. Safe mode and unloaded modules still fall back to the generic form.

A page or sheet can open with an id that the module never added. Then it says that the module no longer has it.

### `PanelSpec`

```ts
interface PanelSpec extends DockControls {
    frame?: "own";
    id: string;
    title: string;
    component: ComponentType<PanelProps & { screen?: ScreenHere }>;
    draftVersion?: string;
    screen?: ScreenSpec<PanelProps>;
    icon?: string;
    iconPath?: string;
    badge?: number | string | null | false;
    wide?: boolean;
}
```

Since 0.19.0 · Experimental

A panel beside the conversation.

- `id`: the panel's id in the module.
- `title`: the panel's title, and the label of its buttons.
- `component`: what the panel shows. It gets [`PanelProps`](#panelprops). The panel's body scrolls unless it supplies its own frame.
- `draftVersion` (since 1.0.0 · experimental): a stable id for [a local draft](../browser-modules.md#keep-an-open-draft). For an owned frame, keep the named refs inside one `data-dock` root. Each session starts fresh.
- `screen` (since 1.0.0 · experimental): what this panel publishes for add-ons, a [`ScreenSpec`](#screenspec). Not with a `frame` of its own. Without it, nothing. The component then also gets `screen`, a [`ScreenHere`](#screenhere). See [Publish a screen of your own](../points.md#publish-a-screen-of-your-own).
- `frame` (since 1.0.0 · experimental): `"own"` draws the whole panel. Give the root `data-dock`, `tabindex="-1"` and a close button. When it covers the session, give it `role="dialog"`, `aria-modal="true"` and an accessible name. Call `pocket.useBack(!beside && !leaving, close)`. During exit set `inert` and the `leaving` class. The host supplies a way to close a failed frame.
- See [DockControls](#dockcontrols) for custom controls.
- `icon`, `iconPath`: the icon of its buttons, as for a rail button.
- `badge`: a short count or word on its buttons, as for a rail button.
- `wide`: with `true`, the panel takes more of the width beside the conversation.

The panel shows only in a session. The app keeps it open in the tab across a reload, and closes it when its module goes.

### `PanelProps`

```ts
interface PanelProps extends PageProps {
    beside: boolean;
    leaving: boolean;
}
```

Since 1.0.0 · Experimental

In addition to `pocket` and `close`, a panel gets `beside` (beside the session, not covering it) and `leaving` (closing, no longer interactive).

### `DockControlProps`

```ts
interface DockControlProps extends PageProps {
    active: boolean;
    open(): void;
}
```

Since 1.0.0 · Experimental

A custom button or tile gets `pocket`, `open` to activate its target, `active` while the target is selected, and `close` to close its own page or panel.

### `DockControls`

```ts
interface DockControls {
    available?: () => boolean;
    button?: ComponentType<DockControlProps>;
    place?: ComponentType<DockControlProps>;
    news?: () => boolean;
}
```

Since 1.0.0 · Experimental

A panel or a top bar action can supply a top bar `button` and a `place` tile. Both use the existing layout and visibility settings. `available` controls whether the item is available now. `news` shows a dot on the phone's Places button.

### `StatusSpec`

```ts
type StatusSpec = (Action | { page?: never; sheet?: never; panel?: never; run?: never }) & {
    id: string;
    text: string;
    short?: string;
    title?: string;
    tone?: "warn" | "error" | "muted";
    label?: string;
} & Placement;
```

Since 0.19.0 · Experimental

An item in the status line. Give one [`Action`](#action), or none for an item that only shows.

- `id`: the item's id in the module.
- `text`: what the item says, such as `"46W · 74° · 95%"`. Long text is cut, with "…". [Limits](limits.md#browser-modules) gives the length.
- `short`: what it says on a narrow line, such as `"46W"`. Without it, the item keeps `text`.
- `title`: its tooltip. On a touch screen, a tap on the line says it.
- `tone`: its color: `"warn"`, `"error"`, or `"muted"`, greyed, for a service that is out of reach.
- `label`: its name in Appearance → Layout. The default is the module's title.
- `before`, `after`: where it goes. See [`Placement`](#placement).

The items of modules show in the order in which the server lists the modules. Update an item from a timer or an event, not as a component draws.

### `Placement`

```ts
type Placement = { before?: string; after?: never } | { after?: string; before?: never };
```

Since 0.19.0 · Experimental

Where a status item, a top bar button, a message box button, or an action under answers goes in its slot: just before or just after the item with this id, such as `"core:spend"`. When that item is not there, or without either field, it goes in the place that the slot keeps for extensions. A person's order wins. [Slots](#slots) lists the ids.

### `TopbarSpec`

```ts
type TopbarSpec = Action &
    DockControls &
    Placement & {
        id: string;
        title: string;
        icon?: string;
        iconPath?: string;
        badge?: number | string | null | false;
    };
```

Since 0.19.0 · Experimental

A button in the top bar. `title`, `icon`, `iconPath`, and `badge` are as for a rail button. A button that opens a page or a panel shows when it is open, and a second tap closes it.

### `ComposerEditor`

Since 1.0.0 · Experimental

The active session's [editor](../views.md#replace-the-editor) at `core:composer-editor` (web only). A module needs the `editor` grant in `web.client` and the person's own choice in Layout. Its field can edit the draft and separate quotes, move the selection, focus and use the file picker. It gets queue modes and ownership, not message bodies. Real presses can select a send mode, submit or request Stop. An existing editor keeps local edits during reconnect; new mounts and network actions require a fresh session view. It cannot choose a destination, run a separate delivery, answer approvals or read upload paths. See [the exact type](../../../types/pocket.d.ts).

### `ComposerFrame`

Since 1.0.0 · Experimental

The full [message box](../views.md#composer-the-message-box), as opposed to a layout inside it. Pass this type as the first type argument of `pocket.contribute` with `"composer"` and `data: { frame: true }`. It adds display facts, the visible toolbar ids and their parts, suggestion and hint mounts, the individual delivery controls and actions to manage overflow. The draft, suggestion text and file data stay in the actual controls. See [the exact type](../../../types/pocket.d.ts).

### `ComposerButtonSpec`

```ts
type ComposerButtonSpec = Action &
    Omit<TopbarSpec, "place" | "news" | "available" | "button" | keyof Action> & {
        available?: () => boolean;
        button?: ComponentType<DockControlProps>;
        pressed?: () => boolean;
    };
```

Since 0.19.0 · Experimental

A button in the message box's row, with the same fields as a top bar button except its dock controls, and these, all since 1.0.0:

- `available`: whether the button is in the row now. A failed check hides it. Layout still lists it.
- `button`: draws the button, for example with words. `open` runs the action. In a box up to 480 px wide, the row's **⋯** sheet lists the button by its `title` and icon instead. When your component fails, the app draws its own button.
- `pressed`: whether the button is on now, for one that turns something on and off.

### `Reply`

```ts
interface Reply {
    readonly id: string;
    readonly text: string;
    readonly conversationId: number;
}
```

Since 0.19.0 · Experimental

One of Pi's answers: its id in its session, its words as Markdown, and its session.

### `ReplyActionSpec`

```ts
type ReplyActionSpec = (
    { run: (reply: Reply) => unknown; sheet?: never } | { sheet: string; run?: never }
) &
    Placement & {
        id: string;
        label: string;
        icon?: string;
        iconPath?: string;
    };
```

Since 0.19.0 · Experimental

An action under Pi's answers: its `label`, an icon before it when you give one, and `run` or `sheet`. `run` gets the answer. The sheet gets it as the prop `reply`. When `run` throws or rejects, a notice says so.

### `ViewSlot`

```ts
type ViewSlot = keyof ViewMap;
```

Since 1.0.0 · Experimental

A part of the app that a view can draw: `"workspace"`, `"sessions"`, `"navigation"`, `"topbar"`, `"home"`, `"conversation"`, `"message"`, `"turn"`, `"activity"`, `"composer"`, `"work"`, `"links"`, `"running"`, `"subagents"`, or `"peeks"`.

### `BrowserService`

Since 1.0.0 · Experimental

`BrowserService<Contracts, Current>` types the `pocketService` export. `Contracts` maps version numbers to method signatures. `version` is the current number. `contracts` lists method names for each version as `name: true`. `methods` implements the current methods, taking `pocket` first. `accepts` maps each older number to a complete set of `{ to, args, result? }` mappings, or `null` to withdraw that version. See [Versioned browser services](../points.md#versioned-browser-services).

### `ServiceResolution`

Since 1.0.0 · Experimental

`ServiceResolution<Methods>` has a `status`. `unavailable` means no such versioned provider is running here, or the reader's visit ended. `incompatible` means a provider runs but does not offer this version and all requested methods. Only `ready` has `service` (a frozen object with the requested methods) and `refresh()` (a new resolution for the same request and visit). Stale methods throw with `code: "SERVICE_UNAVAILABLE"` before dispatch. Do not retry failures automatically.

### `ViewSpec`

```ts
interface ViewSpec<S extends ViewSlot = ViewSlot> {
    id: string;
    slot: S;
    title: string;
    component: ComponentType<ViewProps<S>>;
    draftVersion?: string;
}
```

Since 1.0.0 · Experimental

- `id`: the view's id in the module. The module's views share one set of ids, also in different slots.
- `slot`: the part of the app. It does not change later.
- `title`: its name in Appearance → Layout.
- `component`: what draws the part. It gets [`ViewProps`](#viewprops).
- `draftVersion` (since 1.0.0): a stable id for [the shape of its unsaved work](../browser-modules.md#a-draft-in-a-view-or-layer). Gives it `useDraft`. Change it when older drafts no longer fit.

### `ViewProps`

```ts
type ViewProps<S extends ViewSlot = ViewSlot> = {
    [K in S]: ViewMap[K] & {
        readonly pocket: Pocket;
        readonly slot: K;
        readonly BuiltIn: FunctionComponent;
        readonly useDraft?: PageProps["useDraft"];
    };
}[S];
```

Since 1.0.0 · Experimental

What a view's component gets: the `model`, `actions`, and `parts` of its slot, and:

- `BuiltIn`: the whole built-in part. Render it, or `parts`, not both.
- `slot`, `pocket`: the slot's name, and the `pocket` of this version.
- `useDraft` (since 1.0.0): with `draftVersion`, the same hook as [a page gets](#pageprops). It keeps [unsaved work in this place](../browser-modules.md#a-draft-in-a-view-or-layer).

### `PointMode`

```ts
type PointMode = "slot" | "list" | "keyed";
```

Since 1.0.0 · Experimental

How a point holds what modules contribute: `slot` draws one, `list` all in order, `keyed` one for each key.

### `PointMap`

Since 1.0.0 · Experimental

The [types file](../../../types/pocket.d.ts) maps point names to the `ContributionSpec` they take. A literal name such as `"pocket-home.welcome"` gives the component its props. An independent module can [publish a type-only contract](../points.md#share-a-contract). This neither registers a point nor loads another module. An unknown name still accepts an explicit `ContributionSpec`.

### `PointSpec`

```ts
interface PointSpec<P extends object = object, D = unknown> {
    mode: PointMode;
    title: string;
    default?: ComponentType<PointProps<P>> | string;
    validate?(candidate: PointCandidate<D>): string | boolean | void;
}
```

Since 1.0.0 · Experimental

A place that other modules can contribute to.

- `title`: what the point is, for people.
- `default`: for a `slot`: what draws when the person chose nothing. A component, or a contribution (`ext:<module>:<id>`).
- `validate`: refuses a contribution: return why, or throw. Return nothing, or true, to take it. Not a promise.

### `PointCandidate`

```ts
interface PointCandidate<D = unknown> {
    readonly id: string;
    readonly module: string;
    readonly title: string;
    readonly keys: readonly string[];
    readonly data: D;
    readonly draws: boolean;
    readonly runs: boolean;
}
```

Since 1.0.0 · Experimental

What `validate` gets of a contribution: its plain data, and whether it draws and runs.

- `id`: `ext:<module>:<id>`.
- `draws`: it has a component.
- `runs`: it has a `run`.

### `ContributionSpec`

```ts
interface ContributionSpec<P extends object = object, D = unknown, I = unknown> {
    id: string;
    title: string;
    key?: string | string[];
    before?: string;
    after?: string;
    component?: ComponentType<PointProps<P>>;
    contract?: number;
    draftVersion?: string;
    run?(input: I): unknown;
    data?: D;
}
```

Since 1.0.0 · Experimental

What a module contributes to a point.

- `contract` (since 1.0.0): with a `component` for the screen of another module, the version of its [`ScreenContract`](#screencontract) that this view is for. Without it, the view gets the plain model and draws `BuiltIn` once.

- `draftVersion` (since 1.0.0): for a `component` that the app draws, as [a view](../browser-modules.md#a-draft-in-a-view-or-layer) or [in a step](../browser-modules.md#a-draft-in-a-step), a stable id for the shape of its unsaved work. Gives it `useDraft`. Change it when older drafts no longer fit. Other lists do not use it yet.
- `key`: one key or up to 32. For [tool cards](../points.md#tool-cards) and step extras, `*` matches any tool.
- `before`: Its place in a `list`: before this contribution (`ext:<module>:<id>`).
- `after`: Its place in a `list`: after this contribution.
- `data`: plain data for the point's owner, who gets a copy.

### `PointProps`

```ts
type PointProps<P extends object = object> = P & {
    readonly pocket: Pocket;
    readonly slot: string;
    readonly BuiltIn: FunctionComponent;
    readonly useDraft?: PageProps["useDraft"];
};
```

Since 1.0.0 · Experimental

The props of a contribution's component: what the point's owner gives it, and these.

- `pocket`: the `pocket` of the module that contributed it.
- `slot`: the point's full name. On a transcript tool card this includes `/<tool>`, even for a `*` card.
- `BuiltIn`: what would draw without this one.
- `useDraft` (since 1.0.0): with `draftVersion`, in [a view](../browser-modules.md#a-draft-in-a-view-or-layer) or [a step extra](../browser-modules.md#a-draft-in-a-step) that the app draws, the same hook as [a page gets](#pageprops). Not there anywhere else: check for it.

### `PointEntry`

```ts
interface PointEntry<P extends object = object, D = unknown, I = unknown> {
    readonly id: string;
    readonly module: string;
    readonly title: string;
    readonly data: D;
    readonly Component?: FunctionComponent<P & { fallback?: ComponentChildren }>;
    readonly run?: (input: I) => void;
}
```

Since 1.0.0 · Experimental

A contribution as `usePoint` gives it. `Component` and `run` are safe: a failure stays with the module that has it.

- `id`: `ext:<module>:<id>`.
- `Component`: draws `fallback` when it fails.

### `KeyedPoint`

```ts
interface KeyedPoint<P extends object = object, D = unknown, I = unknown> {
    get(key: string): FunctionComponent<P & { fallback?: ComponentChildren }> | null;
    all(key: string): readonly PointEntry<P, D, I>[];
    choose?(key: string, id: string | null): void;
}
```

Since 1.0.0 · Experimental

What `usePoint` gives for a `keyed` point.

- `get`: what the person chose for `key`, else what the point's own module contributes, else null. [Tool cards](../points.md#tool-cards) also check `*` and the tool owner. The caller supplies its own props, not the contents of a live step.
- `all`: all contributions for `key`.
- `choose`: saves this person's choice, or forgets it with null. Only the point's own module has it.

### `MediaService`

```ts
interface MediaService {
    offered(place: "artifacts" | "all-artifacts" | "widgets"): boolean;
    available(place: "artifacts" | "all-artifacts" | "widgets"): boolean;
    shown(): "artifacts" | "all-artifacts" | "widgets" | null;
    open(place: "artifacts" | "all-artifacts" | "widgets"): void;
    nextWidget(): boolean;
    widgets(): readonly Readonly<{
        id: string;
        name: string;
        short: string;
        icon: string;
        open: boolean;
        folds: boolean;
        alert: boolean;
    }>[];
    openWidget(id: string): void;
}
```

Since 1.0.0 · Experimental

The app's service `core:media`. `available` asks if the **destination** is available, not whether Pi can create more. `offered` is the same for a button that Layout names while no session is open. `shown` is the list that shows now. `open` checks again and opens that list. `nextWidget` steps through open widgets or returns false when there are none. See [Artifacts and widgets](../points.md#artifacts-and-widgets).

`widgets` gives the favorites, 6 at most, then the open widgets that only the rail shows, on a large touch screen. `short` is the name for a narrow rail. `folds`: a press folds the widget or shows it again. `openWidget` opens one of them.

### `BoardsService`

```ts
interface BoardsService {
    get(): Readonly<{
        board: string | null;
        running: Readonly<{ sessions: number; working: number; waiting: number }>;
        subagents: Readonly<{
            available: boolean;
            working: number;
            waiting: number;
            failed: number;
        }>;
        here: Readonly<{ active: number; waiting: number }>;
    }>;
    toggle(board: "running" | "subagents"): void;
    prefetch(): void;
    showHere(): void;
}
```

Since 1.0.0 · Experimental

The boards of what runs: the app's service `core:boards`. The counts are of the sessions this person can see.

- `get`: the `board` that shows, the sessions that work or wait (`running`), their subagents, and the open session's subagents (`here`). `failed` leaves out those that somebody dealt with.
- `toggle`: opens a board, or closes it when it shows. `prefetch` loads Running now ahead of a press.
- `showHere`: unfolds the open session's subagents over its message box.

### `PeeksService`

```ts
interface PeeksService {
    get(): Readonly<{ available: boolean; on: boolean; waiting: boolean }>;
    toggle(): void;
}
```

Since 1.0.0 · Experimental

Peek tiles, other sessions beside the open one: the app's service `core:peeks`. `waiting`: another session waits for a person.

### `MessageRow`

```ts
interface MessageRow {
    readonly model: Readonly<{
        conversationId: number;
        id: string;
        from: "person" | "pi";
        text: string;
        busy: boolean;
    }>;
}
```

Since 1.0.0 · Experimental

What the point [`core:message`](../points.md#a-messages-menu) gives a row in a message's menu. `busy`: a fork of the message opens now, so do not start anything else.

### `MediaViews`

```ts
pocket.contribute<MediaViews["core:widgets"]>("core:widgets", spec);
```

Since 1.0.0 · Experimental

The props of the 6 [media slots](../points.md#artifacts-and-widgets), by point id. Each has a read-only `model`, `actions` for that place and `parts` to mount without props. As with any other contribution, the component also gets [PointProps](#pointprops).

### `ShownSession`

```ts
interface ShownSession {
    readonly id: number | null;
    readonly ready: boolean;
    readonly cwd: string | null;
    readonly folder: string | null;
    readonly remote: boolean;
    readonly branch: string | null;
    readonly busy: boolean;
    readonly latest: string | null;
    readonly canSteer: boolean;
    readonly drives: boolean;
    readonly owner: boolean;
    readonly missing: boolean;
    readonly released: boolean;
}
```

Since 1.0.0 · Experimental

What `core:sessions` says of the session that this tab shows. Frozen, and the same object until a fact changes.

- `id`: as in its address, or null at home.
- `ready`: the app has the session's facts. The rest says nothing before that.
- `folder`: `cwd`, short: `~` stands for the home folder.
- `remote`: the folder is on another machine, whose files the server cannot read.
- `branch`: the branch, or null.
- `latest`: the id of the newest entry, or null.
- `drives`: `canSteer`, and it is this person's turn when the session takes turns.
- `missing`: the session is gone, or not this person's to see.
- `released`: Its worktree was cleaned up.

### `SessionsService`

```ts
interface SessionsService {
    get(): ShownSession;
    subscribe(run: () => void): () => void;
    short(path: string): string;
}
```

Since 1.0.0 · Experimental

The app's service `core:sessions`.

- `subscribe`: calls `run` when a fact changes. Returns how to stop.
- `short`: a path as the app shows it.

### `ArtifactFacts`

```ts
interface ArtifactFacts {
    readonly conversationId: number;
    readonly id: string;
    readonly title: string;
    readonly type: "html" | "markdown" | "svg";
    readonly shareable: boolean;
    readonly versions: readonly {
        readonly version: number;
        readonly createdAt: number;
        readonly size: number;
    }[];
}
```

Since 1.0.0 · Experimental

An entry in the current session's frozen list. `versions` runs from oldest to newest. `createdAt` is a Unix time in milliseconds and `size` counts bytes. `shareable` means this person can open sharing. No content, saved state, asset names or share tokens.

### `ArtifactTarget`

```ts
interface ArtifactTarget {
    pid?: string;
    selector: string;
    tag: string;
    text: string;
    html: string;
    rect: { x: number; y: number; width: number; height: number };
    styles: Record<string, string>;
}
```

Since 1.0.0 · Experimental

One inspected element. Treat all strings as untrusted data, including `html`: show them as text, never as markup.

### `ArtifactControls`

```ts
interface ArtifactControls {
    inspect(on: boolean): boolean;
    editText(on: boolean): boolean;
    tweak(values: Record<string, string | number | boolean | null>): boolean;
    highlight(
        targets: readonly {
            selector: string;
            pid?: string;
            label?: string | number;
            reveal?: boolean;
        }[],
    ): boolean;
    goto(slide: number): boolean;
}
```

Since 1.0.0 · Experimental

A control returns false when this frame is gone, its session changed, the input is invalid or the action is not allowed. `inspect(true)`, `editText(true)` and `tweak` need steering rights. Tweaks change this frame only; null removes a CSS property. Send at most 100 values or pins at once. `goto` takes the slide index, from 0.

### `ArtifactFrameProps`

```ts
interface ArtifactFrameProps {
    conversationId: number;
    id: string;
    version: number;
    mode?: "preview" | "thumbnail" | "interactive";
    class?: string;
    title?: string;
    colorScheme?: "light" | "dark";
    onLoad?(): void;
    onReady?(controls: ArtifactControls): void;
    onPick?(target: ArtifactTarget): void;
    onEdit?(target: ArtifactTarget, before: string, after: string): void;
    onSize?(height: number): void;
    onPin?(label: string, rect: ArtifactTarget["rect"] | null): void;
    onDeck?(slides: number, current: number): void;
    onTweaks?(
        knobs: readonly {
            name: string;
            label?: string;
            type: "range" | "color" | "select" | "toggle" | "text";
            value: string | number | boolean;
            min?: number;
            max?: number;
            step?: number;
            unit?: string;
            options?: string[];
        }[],
    ): void;
}
```

Since 1.0.0 · Experimental

The app supplies the URL, sandbox and permissions. `preview` (the default) has no inspector. `thumbnail` also loads lazily and ignores focus and pointer input. Only `interactive` calls `onReady` with controls for that frame. The other inspector callbacks give checked but untrusted page data, never a message port. `onPin` gives a rectangle to reveal, or null for a tap. `onDeck` counts `current` from 0. `onSize` gives 0 for an unmeasurable page.

### `ArtifactsService`

```ts
interface ArtifactsService {
    get(conversationId: number | null): readonly ArtifactFacts[] | null;
    subscribe(run: () => void): () => void;
    readonly Frame: FunctionComponent<ArtifactFrameProps>;
    url(conversationId: number, id: string, version: number): string | null;
    share(conversationId: number, id: string, version: number): boolean;
}
```

Since 1.0.0 · Experimental

`pocket.use("core:artifacts")` gives this service. `get` returns null until this tab shows the requested session and can read its list. `subscribe` calls `run` on a list or person change and returns how to stop. `Frame`, `url` and `share` take an existing version of an HTML artifact only. Otherwise they render nothing, return null or return false, respectively. `share` opens the app's review sheet; it never publishes a link. See [Points and services](../points.md).

### `PlanService`

```ts
interface PlanService {
    get(): Readonly<{ on: boolean; available: boolean }>;
    set(on: boolean): Promise<void>;
}
```

Since 1.0.0 · Experimental

Plan mode in the session that this tab shows: the app's service `core:plan`.

- `get`: `available`: this person can turn it on or off here.

### `GoalsService`

```ts
interface GoalsService {
    available(): boolean;
    set(command: string): Promise<void>;
}
```

Since 1.0.0 · Experimental

Done when, in the session that this tab shows: the app's service `core:goals`. It says what is on now, also when another module than Pi Pocket's own does the work.

- `available`: this person can set a check here.
- `set`: Pi keeps going until `command` passes.

### `MemoryService`

```ts
interface MemoryService {
    available(): boolean;
    hint(): string;
    open(draft?: string): void;
    canRemember(): boolean;
    queue(id?: number): Readonly<{ count: number; restart: boolean }> | null;
    review(id?: number): void;
    remember(text: string): Promise<{ pending: boolean }>;
    folded(): "card" | "badge";
    setFolded(as: "card" | "badge"): void;
}
```

Since 1.0.0 · Experimental

The lessons that Pi keeps: the app's service `core:memory`.

- `available`: memory is on, and a session is open.
- `hint`: how many lessons apply here, in words. "" until they are known.
- `open`: opens the sheet of lessons, which the point `core:memory` draws. `draft` is the start of a new lesson, cut to a lesson's length.
- `canRemember`: this person can save a lesson here. It may have to wait for the owner.
- `queue`: what waits for the owner, across every project and session. `restart`: the server must restart to list it. Null for everyone else, and until it is known. `id`: PiP's conversation, else what this tab shows. The server answers only for the owner's own PiP.
- `review`: opens the sheet of what waits for the owner.
- `remember`: saves a lesson for this project. `pending`: it waits for the owner.
- `folded`, `setFolded`: how this browser shows a lesson that waits, in activity that is folded: its card, or a badge.

### `PlanBar`

```ts
type PlanBar = ViewData<
    {
        conversationId: number;
        on: boolean;
        subagent: boolean;
        blocked: boolean;
        proposed: boolean;
        draft: number | null;
        canTurnOff: boolean;
    },
    {
        off(): void;
        review(): void;
    },
    never
> & { readonly parts: { readonly Approve?: FunctionComponent } };
```

Since 1.0.0 · Experimental

What the point `core:plan-bar` gives, over the message box: `pocket.contribute<PlanBar>("core:plan-bar", …)`. It also shows with plan mode off, for a plan that Pi wrote before. Mount `Approve` when `parts` has it.

- `subagent`: a subagent follows its session's plan mode.
- `blocked`: it is someone else's turn.
- `proposed`: Pi has answered since plan mode went on.
- `draft`: the number of the plan that Pi wrote, or null.
- `review`: opens the plan that Pi wrote.

### `PlanDraft`

```ts
type PlanDraft = ViewData<
    {
        conversationId: number;
        rev: number;
        message: string | null;
        canEdit: boolean;
        saving: boolean;
    },
    {
        request(): void;
    },
    never
> & {
    readonly parts: {
        readonly Text?: FunctionComponent;
        readonly Approve?: FunctionComponent;
        readonly Copy?: FunctionComponent;
    };
};
```

Since 1.0.0 · Experimental

What the point `core:plan-draft` gives, in the sheet of a plan that Pi wrote. Mount `Text` and `Approve` when `parts` has them: a person approves what they read. With `data: { toolbar: true }`, `Copy` leaves the header and is yours to place.

- `message`: why there is no plan to read (yet), or null.
- `request`: puts words that ask for a change in the message box.

### `GoalBar`

```ts
type GoalBar = ViewData<
    {
        conversationId: number;
        command: string;
        status: "working" | "met" | "gave-up";
        tries: number;
        max: number;
        paused: boolean;
        canClear: boolean;
    },
    { clear(): void },
    never
>;
```

Since 1.0.0 · Experimental

What the point `core:goal-bar` gives, over the message box, while a session has a check.

- `tries`: the checks so far, of `max`.

### `ContextSummary`

```ts
type ContextSummary = ViewData<
    {
        conversationId: number;
        id: string;
        open: boolean;
        sources: readonly Readonly<{ id: number; clipped: boolean }>[];
    },
    {
        toggle(): void;
        jump(id: number): void;
    },
    never
> & { readonly parts: { readonly Text?: FunctionComponent } };
```

Since 1.0.0 · Experimental

What the point `core:context-summary` gives, for the summary that stands for earlier messages. Mount `Text` while it is open.

- `id`: the entry's id.
- `sources`: the messages that it cites.
- `jump`: goes to a message that it cites.

### `MemorySheetLesson`

```ts
interface MemorySheetLesson {
    readonly id: string;
    readonly text: string;
    readonly by: string;
    readonly forWhom: string | null;
    readonly from: Readonly<{ id: number; title: string }> | null;
    readonly when: string;
    readonly reach: string;
    readonly waiting: boolean;
    readonly proposal: Readonly<{ says: string; text: string | null }> | null;
    readonly canEdit: boolean;
    readonly canForget: boolean;
    readonly canWithdraw: boolean;
}
```

Since 1.0.0 · Experimental

A lesson, with what this person may do with it.

- `by`: "Pi", "you", or a name.
- `forWhom`: whom Pi saved it for, when that is someone else.
- `from`: the session it came from.
- `when`: how long ago, in words.
- `reach`: where it applies, in words.
- `waiting`: it is new, or a change to it waits for the owner.

### `MemorySheet`

```ts
type MemorySheet = ViewData<
    {
        conversationId: number;
        pendingOnly: boolean;
        loaded: boolean;
        project: string | null;
        scope: "project" | "everywhere" | "session" | null;
        scopes: readonly Readonly<{
            id: "project" | "everywhere" | "session";
            label: string;
            short: string;
            count: number;
            waiting: number;
        }>[];
        waiting: readonly MemorySheetLesson[];
        lessons: readonly MemorySheetLesson[];
        kept: number;
        room: number | null;
        full: boolean;
        maxLength: number;
        canAdd: boolean;
        draft: string;
        saving: boolean;
        saved: number;
        error: string | null;
    },
    {
        choose(scope: "project" | "everywhere" | "session"): void;
        retry(): void;
        add(text: string): void;
        edit(id: string, text: string): void;
        forget(id: string): void;
        withdraw(id: string): void;
        open(id: string): void;
    },
    `lesson:${string}`
>;
```

Since 1.0.0 · Experimental

What the point `core:memory` gives, in the sheet of lessons. For the owner, `parts` has `lesson:<id>` for each lesson in `waiting`, with its words, Approve and Discard: mount them all.

- `pendingOnly`: it is the queue of what waits, across every project and session.
- `loaded`: false before the first lessons are here. Only a view with `data: { loading: true }` gets that state, to draw the wait and, with `error`, the failure. The lists are empty then, and only `retry` does something.
- `scope`: the scope that shows. Null in the queue.
- `kept`: the lessons in this scope, of `room`.
- `draft`: words to begin a new lesson with.
- `saved`: goes up each time something was saved. A refusal leaves it.
- `withdraw`: takes back this person's own proposal.
- `open`: opens the session that a lesson came from.

### `HomeFacts`

```ts
interface HomeFacts {
    readonly beside: boolean;
    readonly canStart: boolean;
    readonly start: { readonly path: string; readonly name: string } | null;
    readonly grouped: boolean;
    readonly workspace: {
        readonly name: string;
        readonly letter: string | null;
        readonly color: string;
        readonly folders: number;
    } | null;
    readonly models: number;
    readonly guard: "on" | "off" | "failed" | null;
    readonly look: string;
    readonly tiled: boolean;
    readonly folded: boolean;
    readonly menuOpen: boolean;
}
```

Since 1.0.0 · Experimental

What Home shows of the app, besides its model. Frozen, and the same object until a fact changes.

- `beside`: the session list stands beside Home, so Home does not have to draw it.
- `canStart`: this person can start a session.
- `start`: the folder where a new session starts, as the app shows it. Null for who cannot start one.
- `grouped`: the person groups sessions by workspace.
- `workspace`: the workspace that shows, or null for all sessions. `letter` is null for one that is only a folder.
- `models`: how many models there are.
- `guard`: Lancet Guard, or null when this server has none.
- `look`: the theme's name.
- `folded`: the sidebar is folded.
- `menuOpen`: the menu is open.

### `HomeRow`

```ts
interface HomeRow {
    readonly mark: string;
    readonly color: string;
    readonly status: { readonly text: string; readonly alert: boolean } | null;
    readonly age: string;
    readonly folder: string;
    readonly source: string | null;
    readonly path: string | null;
}
```

Since 1.0.0 · Experimental

How the app's own rows show a session.

- `mark`: the classes of its square: `waiting`, `limited`, `working`, `failed`, `failed seen`, `fresh`, or `seen`.
- `color`: its folder's color.
- `age`: its age, short: "5m".
- `source`: the folder that its worktree was made from. For the owner only, else null.
- `path`: its whole path. For the owner only, else null.

### `HomeService`

```ts
interface HomeService {
    get(): HomeFacts;
    subscribe(run: () => void): () => void;
    order(): readonly number[];
    work(
        id: number,
    ): { readonly state: "working" | "waiting" | null; readonly active: boolean } | null;
    row(id: number): HomeRow | null;
    readonly Draft: FunctionComponent<{ id: number; labelId: string }>;
    keysFree(): boolean;
    start(): void;
    menu(): void;
    appearance(): void;
    providers(): void;
    index(scope: "all" | "work" | "attention", from?: Element): void;
}
```

Since 1.0.0 · Experimental

The app's service `core:home`.

- `subscribe`: calls `run` when a fact changes. Returns how to stop.
- `order`: the sessions that Alt+1 to Alt+9 open, in that order, then the rest. Ids.
- `work`: what goes on in a session. `active`: it, its subagents, or its commands. Null for one that is not listed.
- `row`: how its row looks. Null for one that is not listed.
- `Draft`: "Draft" beside a title, for a session with an unsent message here. It never gives the text to the module.
- `keysFree`: no sheet or launcher is over Home, so a plain key can be Home's.
- `start`, `menu`, `appearance`, `providers`: open what the app's own buttons open: a new session, the menu, Appearance, and the sign-in to a provider. Each one checks the person's role.
- `index`: an index of all sessions. Back gives the focus to `from`.

### `SessionFacts`

```ts
interface SessionFacts extends ViewSession {
    readonly kids: number | null;
    readonly trouble: number;
    readonly untitled: boolean;
    readonly folder: string;
    readonly root: string;
    readonly workspace: string | null;
    readonly color: string;
    readonly branch: string | null;
    readonly released: boolean;
    readonly model: string | null;
    readonly mark: Readonly<{ shape: string; label: string }>;
    readonly status: Readonly<{
        text: string;
        label: string;
        alert: boolean;
        indicated: boolean;
        showsUnread: boolean;
    }> | null;
    readonly at: number;
    readonly endedAt: number | null;
    readonly limitedUntil: number | null;
    readonly active: boolean;
    readonly failed: boolean;
    readonly marked: boolean;
    readonly finished: boolean;
    readonly chat: boolean;
    readonly moving: boolean;
    readonly waits: Readonly<{ since: number; calls: number; card: boolean }> | null;
    readonly answered: boolean;
    readonly why: string | null;
    readonly dismissible: boolean;
    readonly agents: Readonly<{ working: number; waiting: number; failed: number }>;
    readonly background: number;
    readonly person: boolean;
}
```

Since 1.0.0 · Experimental

A session as `core:session-list` gives it: a [`ViewSession`](#viewsession), and what a row shows of it. Frozen, and the same object until a fact of it changes.

- `kids`: how many linked sessions are under it, at any distance. Null for none.
- `trouble`: how many of those wait or failed.
- `untitled`: it has no title of its own yet.
- `root`: the folder that it counts in: its project, or its own.
- `workspace`: the id of its workspace, while the person groups by workspace.
- `branch`: the branch of its worktree.
- `released`: its worktree was released: read-only.
- `mark`: its square: `waiting`, `limited`, `working`, `failed`, `fresh`, or `seen`, and what that says.
- `status`: what the row says in place of its age.
- `at`: what its age counts from, on this device's clock.
- `active`: it, its subagents, or its commands work.
- `marked`: the person marked it unread.
- `finished`: it finished, and the person has not seen that.
- `chat`: it has unread messages between people.
- `moving`: it is on its way to or from the archive.
- `waits`: since when it waits, on how many calls, and whether a card waits. `Ask` has what the calls say.
- `answered`: its only call was answered here, and the server has not said so yet.
- `why`: why it needs the person, in words, when it does not wait on a call.
- `dismissible`: this person can dismiss what failed.
- `background`: how many commands run.
- `person`: someone else is in it: `Person` draws them.

### `SessionWorkspace`

```ts
interface SessionWorkspace {
    readonly id: string;
    readonly name: string;
    readonly letter: string | null;
    readonly color: string;
    readonly folders: readonly string[];
}
```

Since 1.0.0 · Experimental

A workspace of the session list. `letter` is null for one that is only a folder.

### `SessionListFacts`

```ts
interface SessionListFacts {
    readonly loaded: boolean;
    readonly sessions: readonly SessionFacts[];
    readonly pinned: readonly number[];
    readonly openId: number | null;
    readonly grouped: boolean;
    readonly workspace: SessionWorkspace | null;
    readonly workspaces: readonly SessionWorkspace[];
    readonly group: "recent" | "folder" | "priority";
    readonly details: boolean;
    readonly canSteer: boolean;
    readonly indexOpen: boolean;
    readonly startHint: string;
}
```

Since 1.0.0 · Experimental

What a session list shows. Frozen, and the same object until a fact changes.

- `openId`: the session that the tab marks open.
- `grouped`: the person groups sessions by workspace.
- `workspace`: the workspace that shows, or null for all sessions.
- `group`: how the person groups the list.
- `details`: the person wants folders and tags on rows.
- `indexOpen`: the index of sessions is open over the list.
- `startHint`: the keys for a new session, to put after a button's title.

### `SessionListAdd`

```ts
interface SessionListAdd {
    readonly key: string;
    readonly title: string;
    readonly label?: string;
    readonly iconPath?: string | null;
    readonly badge?: string;
    readonly row?: boolean;
    readonly on?: boolean;
    readonly tag?: string;
    readonly run?: (ids?: readonly number[]) => void;
}
```

Since 1.0.0 · Experimental

What a module added to the session list: a chip, an action (`run(ids)`), or a filter (`run()`).

- `row`: an action that is a button on each row too.
- `on`: a filter that narrows the list now.

### `SessionSelection`

```ts
interface SessionSelection {
    select(id: number): void;
    clear(): void;
    count(): number;
}
```

Since 1.0.0 · Experimental

The list's own selection, for the Select of a session's menu. `select` adds a session to it, and `count` says how many it has.

### `PipService`

```ts
interface PipService {
    get(): Readonly<{
        available: boolean;
        open: boolean;
        board: boolean;
        busy: boolean;
        news: boolean;
        assistant: boolean;
        shortcut: string;
        dictation: boolean;
    }>;
    subscribe(run: () => void): () => void;
    open(): void;
    toggle(): void;
    close(): void;
    assistant(): void;
    setup(): void;
    hold(event: PointerEvent): void;
    say(words: string): Promise<PipAskResult>;
}
```

Since 1.0.0 · Experimental

The app's service `core:pip`. `get()` gives the same frozen object until a fact changes, and `subscribe` tells of a change.

- `available`: this person has a PiP now. It is the owner's, while its module runs.
- `open`, `board`: it shows, and it is in the session's place rather than the corner.
- `busy`, `news`: it works, or said something that the person did not see.
- `assistant`, `shortcut`, `dictation`: whether Assistant mode is on, its shortcut as space-separated key names, and whether local dictation works here.
- `assistant()` opens the voice screen, never listening. `setup()` opens its setup in Pocket Models, without starting a download.
- `hold(event)`: only in a rail item's `press`, with the event it received. The app handles the entire touch gesture, including release and cancellation. It gives no sound or microphone to the module.
- `say(words)`: sends the words that the person typed after this module's own command, exactly as they are, as the person's message. Call it in the `run` of a launcher action's `slash`, before any `await`. Any other text goes with [`pocket.pip.ask`](#pipapi), which says where it came from.

### `SessionListService`

```ts
interface SessionListService {
    get(): SessionListFacts;
    subscribe(run: () => void): () => void;
    connection(): string;
    order(): readonly number[];
    ago(at: number): string;
    when(at: number): string;
    keysFree(): boolean;
    chips(id: number): readonly SessionListAdd[];
    words(id: number): readonly string[];
    actions(): readonly SessionListAdd[];
    filters(): readonly SessionListAdd[];
    filter(): ((id: number) => boolean) | null;
    readonly Draft: FunctionComponent<{ id: number; labelId?: string }>;
    readonly Person: FunctionComponent<{ id: number; size?: number }>;
    readonly Ask: FunctionComponent<{
        id: number;
        open?: boolean;
        showFolder?: boolean;
        onToggle?(): void;
        onAnswered?(answer: { more: boolean }): void;
    }>;
    menu(
        id: number,
        options?: { at?: { x: number; y: number }; selection?: SessionSelection },
    ): void;
    archive(ids: number | readonly number[], archived: boolean): void;
    pin(ids: number | readonly number[], pinned: boolean): void;
    markRead(ids: number | readonly number[]): void;
    dismiss(ids: number | readonly number[]): void;
    openCard(id: number): void;
    index(
        scope: "all" | "work" | "attention" | number | string,
        options?: {
            query?: string;
            filter?: "all" | "attention" | "working" | "pinned" | "archived";
            from?: Element;
        },
    ): void;
    launcher(): void;
    chooseWorkspace(): void;
    showWorkspace(id: string | null): void;
    setGroup(group: "recent" | "folder" | "priority"): void;
}
```

Since 1.0.0 · Experimental

The app's service `core:session-list`: what a session list shows, and what it can do.

- `subscribe`: calls `run` when a fact changes, or the connection. Returns how to stop.
- `connection`: `"open"`, `"connecting"`, or `"closed"`.
- `order`: the sessions that Alt+1 to Alt+9 open, in that order, then the rest. Ids.
- `keysFree`: no sheet or launcher is open, so a plain key can be the list's.
- `chips`: what modules add: chips and search words of a session, and the actions and filters of the list.
- `filter`: whether the filters that are on keep a session. Null when none is on.
- `Draft`: says that a session has an unsent message here. The module never gets the text.
- `Person`: the picture of someone else in a session.
- `Ask`: the call that a session waits on, with its answers for who can give them. The app draws it: the module gets neither. Put `Ask` and the row button **side by side in a wrapper with `position: relative`**, never one inside the other. Leave room at the right of the button (for example, `padding-right: 84px`) for the app's absolutely positioned **Review** or **View** pill.
- `menu`: opens a session's menu, at a point for a pointer. `selection`: what its Select starts.
- `archive`: each action leaves out ids that are not in the person's list, and does nothing for who may not do it.
- `index`: opens an index: all, at work, needing attention, or one session's family. Back gives the focus to `from`.
- `showWorkspace`: null shows all sessions.

### `PlaceTileProps`

```ts
interface PlaceTileProps {
    place: {
        id: string;
        label: string;
        icon?: string;
        iconPath?: string;
        on?: boolean;
        run(): void;
        dot?: boolean;
        dotLabel?: string;
        count?: number;
        counted?: string;
        badge?: string;
    };
}
```

Since 1.0.0 · Experimental

A tile of the app's places.

### `ViewMap`

```ts
type ViewMap = {
    [Slot in ViewSlot]: {
        readonly model: Readonly<object>;
        readonly actions: Readonly<Record<string, (...args) => void>>;
        readonly parts: Readonly<Record<string, FunctionComponent>>;
    };
};
```

Since 1.0.0 · Experimental

The `model`, `actions`, and `parts` of each slot. [Views](../views.md#the-parts-of-the-app) lists them, and [types/pocket.d.ts](../../../types/pocket.d.ts) has the exact types. A model is frozen, plain data; only the `levels` of `assistant` have functions. An action returns nothing. A part is a component with no props.

### `PaneLayout`

Since 1.0.0 · Experimental

Geometry for [interactive splits](../views.md#interactive-splits): a leaf `{ mode: "session" | "reader" }` or a split `{ axis: "row" | "column", ratio, first, second }`. A row puts its children side by side, a column stacks them. Each child is a `PaneLayout`. The first gets a fraction from 0.2 through 0.8. The first leaf must be the main session. Maximum 8 leaves, including at most 4 sessions. No extra fields, session ids, tab contents or titles. Pass null to reset. See [the exact type](../../../types/pocket.d.ts).

### `WorkspacePane`

Since 1.0.0 · Experimental

The props of `pocket-workspace.pane`: a [visible session beside the active one](../views.md#workspace-the-whole-window). The model gives its `conversationId`, `session` ([`ViewSession`](#viewsession)), public prose `rows`, `busy`, `hasEarlier` and `status` (`loading`, `ready`, `missing`, `earlier` or `retry`). `actions.earlier()` loads earlier prose in this context; `actions.open()` opens this session in `Main`. No draft, delivery or review controls. See [the exact type](../../../types/pocket.d.ts).

### `TranscriptEntry`

Since 1.0.0 · Experimental

One immutable [display entry](../views.md#reading-a-transcript), discriminated by `kind`. Link `assistant.blocks` of type `toolCall` to `toolResult` entries and live output by call id. Includes available authors, timestamps, stream timing, attachments, diagnostic and nested call data. See [the exact types](../../../types/pocket.d.ts).

### `TranscriptReader`

Since 1.0.0 · Experimental

A chosen conversation's [`model.transcript`](../views.md#reading-a-transcript): the present `entries`, `history`, `live` stream, `page`, `entry` and `image` reads and a lifetime `signal`. No session selector or mutation capability.

### `TranscriptCall`

Since 1.0.0 · Experimental

A chosen card's [`model.transcript`](../views.md#reading-a-transcript): `entryId`, `input`, optional `result` and `live`, `full()` for this pair, `image(index)` for this result and a lifetime `signal`. No other entries.

### `TranscriptTool`

Since 1.0.0 · Experimental

A [tool card](../views.md#individual-steps) for `pocket-transcript.tool`. The model names the call and its display state. `toggle()` and `open()` change its disclosure. Parts include the header, extras, body, raw display and their smaller mounts. Use `pocket.contribute<TranscriptTool>(...)`.

### `TranscriptThought`

Since 1.0.0 · Experimental

A visible [thought](../views.md#individual-steps) for `pocket-transcript.thought`. The model distinguishes a step, a lone thought and the live line. Only a step has `toggle()` and `Label`; only an open thought has `Words`. No thought text in the model.

### `TranscriptExtra`

Since 1.0.0 · Experimental

An addition to one [tool step](../views.md#individual-steps), for `pocket-transcript.step-extra`. Its model carries the call identity, tool, state and disclosure. `parts` and `actions.open` depend on the display requested with `data`. With `data: { needs: "File" }`, only a press on your contribution can call `actions.open()` for that edit or write. The action takes no path and returns no data.

### `SubagentFacts`

Since 1.0.0 · Experimental

A subagent in the views [`subagents`](../views.md#subagents-the-subagents-board) and [`peeks`](../views.md#peeks-other-sessions-beside-the-open-one): `id`, `name`, `state`, what it does (`now`), the `call` it waits on, and what became of it. Times are on this device's clock. See [the exact type](../../../types/pocket.d.ts).

### `WorkItem`

Since 1.0.0 · Experimental

A worker or a subagent in the view [`work`](../views.md#work-the-bar-over-the-message-box): its `state`, a worker's `step` and jobs, what it waits for, and how it ended. `key` is its name in the actions and parts. Times are on this device's clock. See [the exact type](../../../types/pocket.d.ts).

### `RunningRow`

Since 1.0.0 · Experimental

A session in the view [`running`](../views.md#running-the-running-now-board): its `run` with the tasks, what it waits for (`request`, `question`), and its `schedules`. Times are on the server's clock: subtract `model.offset` from it for this device's. See [the exact type](../../../types/pocket.d.ts).

### `RunningSchedule`

Since 1.0.0 · Experimental

A schedule in the view [`running`](../views.md#running-the-running-now-board): its `text`, the `next` and `upcoming` times, how it repeats in words, and why it is `held`. `key` is its name in the actions. Times are on the server's clock. See [the exact type](../../../types/pocket.d.ts).

### `PeekFacts`

Since 1.0.0 · Experimental

A session in the view [`peeks`](../views.md#peeks-other-sessions-beside-the-open-one): its `status`, its last `lines`, and its subagents at work. See [the exact type](../../../types/pocket.d.ts).

### `ViewSession`

```ts
interface ViewSession extends SessionInfo {
    readonly state: "waiting" | "limited" | "working" | "failed" | "done" | "idle";
    readonly running: boolean;
    readonly needsYou: "ask" | "failed" | "agents" | null;
    readonly unread: boolean;
    readonly pinned: boolean;
    readonly parentId: number | null;
}
```

Since 1.0.0 · Experimental

A session as the `sessions` and `home` views get it: [`SessionInfo`](#sessioninfo), and:

- `state`: what its mark says. `done` is finished and not read yet.
- `running`: Pi, a subagent, a linked session, or a background command works in it.
- `needsYou`: why it needs the person: `"ask"` (an approval or a question), `"failed"`, or `"agents"` (its linked sessions). Null when it does not.
- `unread`, `pinned`: as in the list.
- `parentId`: the session that started this linked session, or null.

### `TranscriptRow`

```ts
interface TranscriptRow {
    readonly key: string;
    readonly kind: "message" | "answer" | "activity" | "card" | "event" | "mark";
    readonly id: string | null;
    readonly anchor: string | null;
    readonly mine: boolean;
    readonly blocks: number;
    readonly end: boolean;
}
```

Since 1.0.0 · Experimental

A row of the conversation, in the `items` of the [`conversation`](../views.md#conversation-the-transcript) view. It stays the same object for as long as what it shows is the same, so a view can skip it.

- `key`: its name in `items`, and that of its mount in `parts`.
- `kind`: `message` and `answer` stand in a frame that the view draws. The app draws `activity` (steps), `card` (an agent's message, a page, a question) and `event` (a command, a note, a divider) whole. A `mark` shows nothing.
- `id`: the message's or answer's id, as text. Null while it is being written, and for the other kinds.
- `anchor`: the `id` that the frame, or the `mark`, needs in the page. Find and links lead there. Null when there is none, or when the mount has its own.
- `mine`: the person who looks wrote it.
- `blocks`, `end`: how many blocks of words an answer has here, and whether its last words are among them.

### `PipRow`

```ts
type PipRow = { readonly key: string; readonly text: string } & (
    | {
          readonly kind: "message";
          readonly quote: string | null;
          readonly files: `files:${string}` | null;
      }
    | {
          readonly kind: "report";
          readonly label: string;
          readonly data: string | null;
          readonly outcome: Readonly<{ id: string; label: string; note: string }> | null;
      }
    | {
          readonly kind: "answer";
          readonly growing: boolean;
          readonly stopped: boolean;
          readonly error: string | null;
      }
    | { readonly kind: "work"; readonly live: boolean }
    | { readonly kind: "event"; readonly scheduled: boolean }
    | { readonly kind: "waiting"; readonly note: string }
);
```

Since 1.0.0 · Experimental

A row of PiP's conversation, in the `rows` of the [`pip`](../views.md#pip-inside-pips-panel) view. `text` is Markdown in an `answer` and a `report`, and plain text in the others.

- `message`: the person's own words. `quote` is a passage they asked about. Mount `parts[files]` for what went with the message.
- `report`: from a session that PiP follows, a webhook, or a watch; `label` says which. `data` is what came from outside, always plain text. `outcome` is what the session said of its work, with a `note` on what that means.
- `answer`: PiP's words. `growing` while it still writes them.
- `work`: PiP's calls, in a few words. `event`: a divider, a note, or a message that came on schedule (`scheduled`).
- `waiting`: the person's message that PiP did not take yet. `note` says when it will, and `actions.withdraw(key)` takes it back.

### `VoiceLevels`

```ts
interface VoiceLevels {
    read(): Readonly<{ voice: number; speech: number | null }>;
    subscribe(listener: () => void): () => void;
}
```

Since 1.0.0 · Experimental

How loud the person and the spoken reply are, from 0 to 1, in the `levels` of the [`assistant`](../views.md#assistant-the-voice-screen) view. It never has the sound. `speech` is null when what speaks does not say how loud it is. Once the voice screen is gone, it reads 0 and calls no listener.

### `PipBox`

```ts
type PipBox = ViewData<
    {
        place: "panel" | "board";
        ready: boolean;
        busy: boolean;
        filled: boolean;
        sending: boolean;
        listening: boolean;
    },
    { focus(): void; insert(text: string): void },
    "Strips" | "Attach" | "Editor" | "Mic" | "Send" | "Model"
>;
```

Since 1.0.0 · Experimental

What the point [`core:pip-box`](../points.md#pip) gives the layout of PiP's message box.

### `PipMark`

```ts
type PipMark = ViewData<
    { state: "busy" | "news"; leaving: boolean; label: string; hint: string },
    { open(): void },
    never
>;
```

Since 1.0.0 · Experimental

What the point [`core:pip-mark`](../points.md#pip) gives the mark in the corner. `label` says it in words, and `hint` has the key that opens PiP, for a tooltip.

### `SettingsRow`

```ts
type SettingsRow = {
    readonly model: Readonly<{
        section: "app" | "shortcuts" | "window" | "placement" | "passages" | "conversation";
        enabled?: boolean;
        shortcut?: string;
        keyboard?: boolean;
        dictation?: boolean;
        speech?: string | null;
        place?: "floating" | "board";
    }>;
    readonly actions: Readonly<{
        toggle?(): void;
        setup?(): void;
        place?(value: "floating" | "board"): void;
    }>;
    readonly parts: Readonly<Partial<Record<"Shortcut" | "Speech" | "Chords", FunctionComponent>>>;
};
```

Since 1.0.0 · Experimental

One row of `core:settings`. Only this row's section, available choices and host controls are supplied. See [PiP](../points.md#pip).

### `PassageAction`

```ts
type PassageAction = ViewData<
    { conversationId: number | null; key: number },
    { askPip?(): void; dismiss(): void },
    never
>;
```

Since 1.0.0 · Experimental

A `core:passage` button for the current selection. No selection text, author or draft. See [PiP](../points.md#pip).

### `AssistantSetup`

```ts
type AssistantSetup = {
    readonly model: Readonly<{
        state: "checking" | "unavailable" | "working" | "failed" | "local" | "ready" | "missing";
        hush: boolean;
        voice: boolean;
        percent: number;
        failed: string | null;
        update: string | null;
        speech: boolean;
        keys: readonly string[];
    }>;
    readonly actions: Readonly<{ change?(): void; try?(): void }>;
    readonly parts: Readonly<
        Partial<Record<"Setup" | "Steps" | "Issue" | "Speech", FunctionComponent>>
    >;
};
```

Since 1.0.0 · Experimental

The owner's `core:assistant-setup` card. Render each offered part except optional `Speech` exactly once. See [PiP](../points.md#pip).

### `PipStrip`

```ts
interface PipStrip {
    readonly id: number;
    before(): void;
}
```

Since 1.0.0 · Experimental

What the point [`core:pip-strip`](../points.md#pip) gives a strip over PiP's message box: the `id` of PiP's conversation, and `before()`, which closes the panel ahead of a sheet. It does nothing where PiP is in the session's place.

### `ScreenBody`

```ts
type ScreenBody<Model = unknown, Actions = unknown, Parts extends string = never> = ViewData<
    {
        module: string;
        kind: "page" | "sheet" | "panel";
        id: string;
        title: string;
        conversationId: number | null;
        /** A sheet that opened for sessions. */
        sessions?: readonly number[];
        /** A panel: beside the conversation, and on its way out. */
        beside?: boolean;
        leaving?: boolean;
    } & Model,
    { close(): void } & Actions,
    Parts
> & {
    readonly RowName?: RowName;
};
```

Since 1.0.0 · Experimental

What a contribution to an [existing screen](../points.md#existing-screens) gets. Draw `BuiltIn` once, unless the screen has parts of its own. The frame, its title, and Back stay the app's. [`RowName`](#rowname) (since 1.0.0) is there on a screen with rows.

### `LayerSpec`

```ts
interface LayerSpec<S = ScreenBody> {
    id: string;
    title: string;
    screens: readonly string[];
    place?: "above" | "below" | "row";
    contracts?: Readonly<Record<string, number>>;
    draftVersion?: string;
    component: ComponentType<LayerProps<S>>;
}
```

Since 1.0.0 · Experimental

What `pocket.layer` takes.

- **`id`**: one of the module's own. A contribution of the module cannot have it too.
- **`title`**: what Layout and a screen reader call it.
- **`screens`**: the full names of the screens, such as `screen:core:sheet:find`. There are no patterns. Each counts as one call to `pocket`.
- **`place`**: `above` the body, `below` it, or once beside each [`row`](../points.md#beside-each-row) that the person sees. Without it, `above`. A screen with no rows does not take `row`.
- **`contracts`**: by screen, the version of its [`ScreenContract`](#screencontract) that this layer is for. Without it, the layer gets only the plain model of a module's screen, and `row` draws nothing there.
- **`draftVersion`**: a stable id for [the shape of its unsaved work](../browser-modules.md#a-draft-in-a-view-or-layer). Gives the component `useDraft`. Change it when older drafts no longer fit.
- **`component`**: gets [`LayerProps`](#layerprops).

### `LayerProps`

```ts
type LayerProps<S = ScreenBody> = S extends { model: infer Model; actions: infer Actions }
    ? {
          readonly model: Model;
          readonly actions: Actions;
          readonly pocket: Pocket;
          readonly slot: string;
          readonly row?: LayerRow<Model>;
          readonly RowName?: RowName;
          readonly useDraft?: PageProps["useDraft"];
      }
    : never;
```

Since 1.0.0 · Experimental

What a [layer](../points.md#layers) gets: the `model` and `actions` of the screen that it is on now, named in `slot`. Never the body, a part of it, or another layer. Each action works on a press in the layer. With `place: "row"`, `row` is the row that it is beside, as `model` has it. [`RowName`](#rowname) is there on a screen with rows. With `draftVersion`, `useDraft` keeps [unsaved work](../browser-modules.md#a-draft-in-a-view-or-layer) of this layer, and beside this row.

### `RowName`

```ts
type RowName = FunctionComponent<{
    /** The `id` of a row in `model`. Without it, the row that the layer is beside. */
    row?: string | null;
}>;
```

Since 1.0.0 · Experimental

Says 1 public row in the words that the row itself shows, such as `h("button", { onClick }, "Use ", h(RowName, { row: model.activeId }))`. The app paints them for the person. Your module does not get them. See [Say which row](../points.md#say-which-row).

### `ScreenValue`

```ts
type ScreenValue =
    "text" | "flag" | "number" | { readonly one: readonly string[] } | { readonly row: string };
```

Since 1.0.0 · Experimental

A kind of value in a [`ScreenContract`](#screencontract). `{ one }` is one of those words. `{ row }` is the id of a row that the list of that name in the model has now.

### `ScreenContract`

```ts
interface ScreenContract {
    readonly version: number;
    readonly accepts?: readonly number[];
    readonly model?: Readonly<
        Record<string, ScreenValue | { readonly list: Readonly<Record<string, ScreenValue>> }>
    >;
    readonly actions?: Readonly<Record<string, readonly ScreenValue[]>>;
    readonly parts?: readonly string[];
    readonly required?: readonly string[];
    readonly rows?: string;
}
```

Since 1.0.0 · Experimental

What a module publishes of its own page, sheet or panel: [Publish a screen of your own](../points.md#publish-a-screen-of-your-own).

- **`version`**: a whole number from 1.
- **`accepts`**: the versions before it that still fit.
- **`model`**: public facts. The app adds `id` and `position` to each row of a list. In a model, a `{ row }` can also be null.
- **`actions`**: what each takes, in order: `[]` for nothing.
- **`parts`**: pieces that the module draws: `"Field"`, or `"note:<tasks>"` for each row of the list `tasks`.
- **`required`**: the parts that a view must draw when it leaves `BuiltIn` out, as `parts` has them. `"note:<tasks>"` is that part of each row there is now. Without it, `["BuiltIn"]`.
- **`rows`**: the list whose rows are the screen's own. [Layers beside a row](../points.md#rows-of-your-own) stand at `screen.Row` in the module's own body, and in a view with the first of `parts` for this list.

Names are letters, digits, `_` and `-`, and start with a letter. The app's own (`id`, `title`, `close`, `BuiltIn` and the others of [`ScreenBody`](#screenbody)) cannot be used.

### `ScreenData`

```ts
interface ScreenData {
    model?: object;
    actions?: Readonly<Record<string, ((...args: never[]) => unknown) | null | undefined>>;
    parts?: Readonly<Record<string, ((id: string) => ComponentChildren) | null | undefined>>;
    name?(id: string): string;
}
```

Since 1.0.0 · Experimental

What `use` returns at each draw. Leave out an action or a part that there is not now. Anything else in it is for the module's own component alone.

- **`model`**: exactly the declared fields. With one more, also in a row, nothing goes out.
- **`actions`**: they run as the module, for a press in an add-on. No result or error goes back.
- **`name`**: the words that a row of `rows` shows. The app draws them, as [`RowName`](#rowname) of the add-ons. No add-on gets them. Without it, there is no `RowName` on this screen.

### `ScreenHere`

```ts
interface ScreenHere extends ScreenData {
    readonly Row: FunctionComponent<{ id: string; children?: ComponentChildren }>;
}
```

Since 1.0.0 · Experimental

The `screen` that the module's own component gets: all that `use` returned, and `Row`. The parts are your functions as they are, so call them: `screen.parts.Field()`.

- **`Row`**: goes around 1 row of `rows` in your own body. What others add beside that row stands there. It adds no element. A list drawn without it takes nothing beside its rows. See [Rows of your own](../points.md#rows-of-your-own).

### `ScreenSpec`

```ts
type ScreenSpec<P extends object = PageProps> = ScreenContract & {
    use(props: P): ScreenData;
};
```

Since 1.0.0 · Experimental

The `screen` of a page, sheet or panel: its contract, and the hook `use`, which gets the props of the component. The app runs it above the body, so its state stays when a view of another module comes, fails or goes.

### `ScreenOf`

```ts
type ScreenOf<C extends ScreenContract> = ScreenBody<
    { readonly [K in keyof C["model"]]: ScreenValueOf<C["model"][K]> },
    {
        readonly [K in keyof C["actions"]]?: C["actions"][K] extends readonly unknown[]
            ? (...args: ScreenArgs<C["actions"][K]>) => void
            : never;
    },
    C["parts"] extends readonly (infer Name)[] ? Extract<ScreenPart<Name>, string> : never
>;
```

Since 1.0.0 · Experimental

The props of a view or a layer, from a contract declared `as const`: `pocket.contribute<ScreenOf<typeof tasks>>(…)`. An action can be missing.

### `LauncherScreen`

```ts
type LauncherScreen = ScreenBody<
    {
        /** Null when the keyboard is on a command that stays outside the view. */
        activeId: string | null;
        results: readonly {
            readonly id: string;
            readonly kind: "session" | "widget" | "action" | "theme";
            readonly position: number;
        }[];
    },
    { choose(id: string): void; clear(): void },
    `result:${string}`
>;
```

Since 1.0.0 · Experimental

The rearrangeable results of the [launcher](../points.md#existing-screens), `screen:core:panel:launcher`. Mount `BuiltIn` or every `parts["result:" + id]` once. The app keeps all labels, the query, restricted commands and keyboard control. Only a press can choose a visible result, clear search or close.

### `OpenCommand`

```ts
type OpenCommand =
    | "core:find"
    | "core:artifacts"
    | "core:all-artifacts"
    | "core:widgets"
    | "core:background"
    | "core:schedules"
    | `screen:${string}:${"page" | "sheet" | "panel"}:${string}`;
```

Since 1.0.0 · Experimental

A host open or a [drop-in screen](../points.md#change-command-destinations) with a listed, static launcher action that opens it by `page`, `sheet` or `panel`. Name the screen, not the action. `core:widgets` is the library, not Next widget. `core:background` and `core:schedules` open lists; they cannot start or schedule anything.

### `CommandBindings`

```ts
interface CommandBindings<Piece extends string = string> {
    bindings: readonly {
        from: OpenCommand;
        to: OpenCommand | { page: `screen:${string}:page:${string}`; piece: Piece };
        when?: {
            layout?: "phone" | "wide";
            context?: "home" | "session";
            surface?: "launcher" | "menu" | "places" | "tools" | "activity";
        };
    }[];
}
```

Since 1.0.0 · Experimental

The owner's [command destinations](../points.md#change-command-destinations). Contribute `data` only to `screen:core:panel:launcher`, separately from its view. Give 1 to 32 entries. The first match wins. Both commands must be available. The app shows both names and opens only `to`. For a deep destination (since 1.0.0 · experimental), `page` is an eligible drop-in page and `piece` must match its current `commandPieces` exactly. Use `CommandBindings<"review/pending" | "review/done">` to check your names in TypeScript. There is no other argument.

### `FindScreen`

```ts
type FindScreen = ScreenBody<
    {
        /** The result that the keyboard is on. */
        activeId: string | null;
        results: readonly {
            readonly id: string;
            readonly role: "user" | "assistant" | "other";
            readonly position: number;
        }[];
    },
    { jump(id: string): void; clear(): void },
    `result:${string}`
>;
```

Since 1.0.0 · Experimental

The body of Find ([`screen:core:sheet:find`](../points.md#existing-screens)). Draw `BuiltIn`, or `parts["result:" + id]` once for each result. `position` starts at 1. An `id` is good while this sheet is open. Use the current search's actions on a press. Another module can supply the [rule](#findrule).

### `FindMatch`

```ts
type FindMatch =
    | { text: "part" | "start" | "word"; case?: "ignore" | "exact" }
    | { speaker: "part" | "start" | "word"; case?: "ignore" | "exact" }
    | { role: "user" | "assistant" | "other" }
    | { every: FindMatch }
    | { some: FindMatch }
    | { all: readonly FindMatch[] }
    | { any: readonly FindMatch[] }
    | { not: FindMatch }
    | { prefix: string; then: FindMatch; else: FindMatch }
    | { when: string; then: FindMatch; else: FindMatch };
```

Since 1.0.0 · Experimental

How Find decides what matches, as plain data that the app runs. The app's own Find is `{ text: "part" }`. [Change how Find matches](../points.md#change-how-find-matches) says what each one does, with its [limits](limits.md#browser-modules).

### `FindToggle`

```ts
interface FindToggle {
    id: string;
    label: string;
    default?: boolean;
}
```

Since 1.0.0 · Experimental

A switch that the app draws under the search field. A rule asks for it with `{ when: id, then, else }`. `default` is how it starts: off without it. [Switches in Find](../points.md#switches-in-find)

### `FindRule`

```ts
interface FindRule {
    match: FindMatch | { toggles: readonly FindToggle[]; rule: FindMatch };
}
```

Since 1.0.0 · Experimental

Another way for Find to match, with no component or callback: `pocket.contribute<object, FindRule>("screen:core:sheet:find", { id, title, data: { match } })`. The app runs the rule and draws its switches. A different module can lay out the results. This rule hears nothing of them.

### `SessionMenuRow`

```ts
type SessionMenuRow =
    | {
          intent: "archive";
          id?: string;
          label?: string;
          /** Where to go when the open session was archived. One of `attentionCandidates`, or Home. */
          after?: { open?: "home" | { sessionId: number } };
      }
    | {
          intent: "fork" | "new-here";
          id?: string;
          label?: string;
          /** Pin the new session, and open it or stay. */
          after?: { pin?: "end" | "top"; open?: "created" | "stay" };
      }
    | {
          intent:
              | "open-tab"
              | "copy-link"
              | "copy-folder"
              | "rename"
              | "pin"
              | "unpin"
              | "pin-first"
              | "pin-last"
              | "mark-read"
              | "mark-unread"
              | "unarchive";
          id?: string;
          label?: string;
          after?: never;
      }
    | { id: string; intent?: never };
```

Since 1.0.0 · Experimental

A row of a session's menu, as data. `intent` says what the app does, and `after` what follows once that worked. The `id` is the intent, or `<intent>:<name>` for a second row of one. A row of the app or of another module (`share`, `select`, `extension:…`) has only its `id`. [Change what the session menu does](../points.md#change-what-the-session-menu-does) has the rules.

### `SessionMenuGroup`

```ts
interface SessionMenuGroup {
    readonly title?: string | null;
    readonly items: readonly (SessionMenuRow | false | null | undefined)[];
}
```

Since 1.0.0 · Experimental

A group of rows of a session's menu. Its title shows in the sheet on a phone.

### `SessionMenuInput`

```ts
interface SessionMenuInput {
    readonly session: Readonly<{
        id: number;
        archived: boolean;
        pinned: boolean;
        pinFirst: boolean;
        pinLast: boolean;
        /** Marked, finished and not seen, or with unread chat. */
        unread: boolean;
        busy: boolean;
        waiting: boolean;
        /** It, its subagents, or its commands work. */
        active: boolean;
        /** Its worktree was released: read-only. */
        released: boolean;
    }>;
    /** The session that this tab shows. */
    readonly openSessionId: number | null;
    readonly canSteer: boolean;
    readonly canStart: boolean;
    readonly collab: boolean;
    /** How many sessions are selected in the list that opened the menu. 0 where no list did. */
    readonly selectedCount: number;
    /** Every other session that wants the person, newest first: it waits, failed, or has something not seen. */
    readonly attentionCandidates: readonly Readonly<{
        id: number;
        waiting: boolean;
        busy: boolean;
        unread: boolean;
    }>[];
    /** The app's own menu for this session and person now. It cannot be changed: make a new list from it. */
    readonly stock: readonly SessionMenuGroup[];
}
```

Since 1.0.0 · Experimental

What a behavior of a session's menu gets. Frozen, and with no title, folder or words of a session.

### `SessionMenuBehavior`

```ts
interface SessionMenuBehavior {
    id: string;
    title: string;
    behavior(input: SessionMenuInput): readonly SessionMenuGroup[];
}
```

Since 1.0.0 · Experimental

What a session's menu does, apart from who draws it: `pocket.contribute("screen:core:sheet:session", { id, title, behavior })`. `behavior` returns the rows at once, and is called as the menu draws. The open session's title, the launcher and `/new` do what it says too. Only an owner's runs.

### `FolderScreen`

```ts
type FolderScreen = ScreenBody<
    {
        /** The folders listed now. An id is for this listing alone. */
        entries: readonly { readonly id: string; readonly position: number }[];
        /** The chosen folder, or the one listed. */
        targetId: string | null;
        canOpen: boolean;
        canGoUp: boolean;
        canFavorite: boolean;
        starred: boolean;
    },
    {
        open(id: string): void;
        enter(id: string): void;
        up(): void;
        toggleFavorite(id: string): void;
    },
    "Places" | "Entries" | "Footer"
>;
```

Since 1.0.0 · Experimental

The body of the folder picker ([`screen:core:sheet:folder`](../points.md#existing-screens)).

### `ModelScreen`

```ts
type ModelScreen = ScreenBody<
    {
        activeId: string | null;
        models: readonly {
            readonly id: string;
            readonly position: number;
            readonly current: boolean;
            readonly favorite: boolean;
            /** The thinking levels that `choose` takes. */
            readonly levels: readonly string[];
        }[];
    },
    { choose(id: string, thinking?: string): void; toggleFavorite(id: string): void },
    `model:${string}`
>;
```

Since 1.0.0 · Experimental

The body of a session's model picker ([`screen:core:sheet:model`](../points.md#existing-screens)).

### `CoreScreens`

```ts
interface CoreScreens {
    appearance: ScreenBody<
        {
            /** The colors. An id is the theme's own, so it stays the same. */
            themes: readonly CoreScreenRow<{ name: string; light: boolean; current: boolean }>[];
            /** The themes, by their folder's id. */
            looks: readonly CoreScreenRow<{ name: string; usable: boolean; current: boolean }>[];
            textSize: number;
        },
        {
            chooseTheme(id: string): void;
            chooseLook(id: string): void;
            setTextSize(size: number): void;
        },
        "Themes" | "Layout" | "Conversation"
    >;
    shortcuts: ScreenBody<
        { groups: readonly CoreScreenRow<{ title: string }>[]; canReset: boolean },
        { resetAll(): void },
        `group:${string}` | "Footer"
    >;
    folder: FolderScreen;
    model: ModelScreen;
    find: FindScreen;
    branch: ScreenBody<
        {
            branches: readonly CoreScreenRow<{
                kind: "local" | "remote" | "new";
                current: boolean;
                /** Another worktree has it checked out. */
                elsewhere: boolean;
            }>[];
            activeId: string | null;
            canSwitch: boolean;
        },
        { choose(id: string): void },
        `branch:${string}`
    >;
    session: ScreenBody<
        {
            /** An id stays the same: `rename`, `fork`, `archive`, `extension:<module>:<id>`. */
            items: readonly CoreScreenRow<{
                label: string;
                group: string | null;
                caution: boolean;
            }>[];
        },
        { run(id: string): void },
        `item:${string}` | "Draft"
    >;
    usage: ScreenBody<
        {
            providers: readonly CoreScreenRow<{
                state: "ok" | "low" | "limited" | "reset" | "no-data" | "not-reported";
                current: boolean;
            }>[];
            canRefresh: boolean;
        },
        { refresh(): void },
        `provider:${string}`
    >;
    notifications: SectionedScreen<"Status" | "Device" | "Kinds" | "Test">;
    rename: SectionedScreen<"Hint" | "Field" | "Buttons">;
    instructions: SectionedScreen<"Hint" | "Field" | "Buttons">;
    compact: SectionedScreen<"Hint" | "Field" | "Buttons">;
    reset: SectionedScreen<"Hint" | "Field" | "Buttons">;
    menu: SectionedScreen<string>;
    share: SectionedScreen<"Content" | "Note" | "New" | "Recent">;
    worktree: SectionedScreen<"Current" | "Released" | "None" | "Settings">;
    models: SectionedScreen<"Assistant" | "Heading" | "Models">;
    "pi-sessions": SectionedScreen<"Intro" | "Status" | "Search" | "Results" | "Preview">;
    workspace: SectionedScreen<"About" | "Name" | "Folders" | "Place" | "Save" | "Delete">;
    workspaces: ScreenBody<
        {
            workspaces: readonly CoreScreenRow<{
                /** The row of all sessions. */
                all: boolean;
                current: boolean;
                /** How many of its sessions need this person. */
                needs: number;
            }>[];
        },
        { choose(id: string): void },
        `workspace:${string}`
    >;
    "workspace-start": ScreenBody<
        { folders: readonly CoreScreenRow<unknown>[] },
        { choose(id: string): void },
        `folder:${string}`
    >;
    "composer-more": ScreenBody<
        { items: readonly CoreScreenRow<{ label: string; on: boolean }>[] },
        { run(id: string): void },
        `item:${string}`
    >;
    /** A section is a place, by the id it has in Appearance, or `Menu`. */
    places: SectionedScreen<string>;
    /** The picture is the app's: no name or address of it is here. `open` shows it in a tab of its own. */
    image: ScreenBody<unknown, { open(): void }, "Image">;
    "pi-session": SectionedScreen<
        "Title" | "Facts" | "Status" | "Model" | "Continued" | "Messages" | "Continue"
    >;
    "widget-edit": SectionedScreen<"Details" | "Source" | "Note" | "Status" | "Save">;
    /** An artifact's viewer. `Bar` is the view `core:artifact-viewer`, with Close. The page and its state are the app's. */
    viewer: ScreenBody<
        { versions: readonly CoreScreenRow<{ version: number; current: boolean }>[] },
        { show(id: string): void; reload(): void },
        "Bar" | "Page"
    >;
    /**
     * A message's menu, and its form for **Edit and send again** (`editing`). Draw each part of `sections` once, in both.
     * For a row, draw its part or a button of yours that calls `run`.
     */
    message: ScreenBody<
        {
            from: "person" | "pi" | "agent";
            editing: boolean;
            /** A new session opens now. */
            busy: boolean;
            sections: readonly CoreScreenRow<{ id: MessageSection }>[];
            items: readonly CoreScreenRow<{
                id: "fork" | "edit" | "again" | "copy";
                label: string;
                group: string | null;
                usable: boolean;
            }>[];
        },
        { run(id: string): void },
        MessageSection | `item:${string}`
    >;
    /** People. It has no parts: draw `BuiltIn` once, with what you add around it. */
    chat: ScreenBody;
}
```

Since 1.0.0 · Experimental

The app's own sheets with a public body, by the id in their target: `CoreScreens["branch"]` is the contract of [`screen:core:sheet:branch`](../points.md#existing-screens). A row has an `id` and a `position` from 1. A screen with `sections` has a part for each section there is now, under its id.

### `SessionInfo`

```ts
interface SessionInfo {
    readonly id: number;
    readonly title: string;
    readonly cwd: string;
    readonly archived: boolean;
    readonly updatedAt: number;
}
```

Since 0.20.0 · Experimental

A session as the session list's extension points get it: its id, a number as in its address (`/s/12`), its title, its folder, whether it is archived, and when it last moved up the list, in milliseconds since 1970. It has the fields of [`WebSession`](web.md#websession), the server's view of the same session. It is a frozen copy.

### `SessionChip`

```ts
interface SessionChip {
    label: string;
    title?: string;
    run?: () => unknown;
}
```

Since 0.20.0 · Experimental

- `label`: its words. Past 32 characters, they are cut with "…".
- `title`: its tooltip. By default, its label.
- `run`: what a tap on it does, such as turn on a filter. A chip with `run` is a button. Without `run`, the chip only shows, and a tap on it opens the session.

### `SessionChipsSpec`

```ts
interface SessionChipsSpec {
    id: string;
    chips: (session: SessionInfo) => readonly SessionChip[];
}
```

Since 0.20.0 · Experimental

- `id`: the chips' id in the module.
- `chips`: the chips for a session. Up to 10 show for each module (6 before 0.33.0); when there are more, a "+N" chip follows, and its tooltip names the rest. The row calls it when it draws, so keep it fast, and do not call `pocket` in it. Unchanged rows can skip a draw. Read what it needs from the module's own state. When that state changes, give `update` a new function, so the list draws again: `added.update({ chips: (session) => chipsOf(session) })`.

A `chips` that throws stops its module in that browser, as a failed module stops.

### `SessionActionSpec`

```ts
type SessionActionSpec = (
    | { run: (sessions: readonly number[]) => unknown; sheet?: never }
    | { sheet: string; run?: never }
) & {
    id: string;
    label: string;
    access?: "steer" | "view";
    icon?: string;
    iconPath?: string;
    row?: boolean;
};
```

Since 0.20.0 · Experimental

An action on sessions: its `label` (past 24 characters, cut with "…"), and `run` or `sheet`. By default (`access: "steer"`), only people who can steer see it. Give `access: "view"` for an action that changes nothing, which viewers may use too.

The action is in the menu of a right-click (or Shift+F10, or the Menu key, on a focused row), in the sheet of a long press, and in the bar. The app's own rows draw no buttons on hover since 0.31.0.

`row` (since 0.32.0 · experimental): `true` also draws the action as a 26 px button at the right end of each row, with its `icon` or `iconPath` (the app's square of four without one), and the `label` as its tooltip and accessible name. It shows while a mouse is over the row or the keyboard's focus is in it (Tab from the row reaches it), not on a touch screen, where the long press's sheet has it, and not on a row in Needs you. A row shows the first 2 such actions, in the server's order of modules. Its `run` gets `[id]`, the row's session; a sheet gets it as `sessions`. The row calls nothing of the module as it draws. Without `row`, `icon` and `iconPath` draw nothing on rows. [Buttons on rows](../browser-modules.md#buttons-on-rows) has an example. `run` gets the ids of the sessions. The sheet gets them as the prop `sessions`. From the bar, they are the selected sessions that the list shows, and the selection then ends. From a row's sheet, it is that session. When `run` throws or rejects, a notice says so.

### `SessionFilterSpec`

```ts
type SessionFilterSpec = Action & {
    id: string;
    title: string;
    icon?: string;
    iconPath?: string;
    badge?: number | string | null | false;
    match?: ((session: SessionInfo) => boolean) | null;
    started?: (id: number) => unknown;
};
```

Since 0.20.0 · Experimental

A filter button. `title`, `icon`, `iconPath`, and `badge` are as for a rail button. It does one thing when tapped, as an [`Action`](#action) does.

- `match`: whether the list keeps a session. Only `true` keeps it. While it is a function, the filter is on. Null or no `match` turns it off. The list can reuse the result until its sessions, grouping, search, or extensions change. Keep it fast, and do not call `pocket` in it. When the module's filter state changes, give `update` a new function: `added.update({ match: (session) => matches(session) })`. A `match` that throws stops its module in that browser, and the list then shows the sessions again.

- `started`: runs when a person starts a session with **New** in the session list's head while the filter is on. It gets the new session's id, so the module can make the session meet the filter, as Session tags gives it the chosen tags. Other ways to start a session (the launcher, Alt+N, the rail) do not run it. When it throws or rejects, a notice says so.

The filter is in each tab that loads the module, not saved for the person: a module that wants its choices to last keeps them itself.

### `SessionSearchSpec`

```ts
interface SessionSearchSpec {
    id: string;
    words: (session: SessionInfo) => readonly string[];
}
```

Since 0.20.0 · Experimental

- `id`: the words' id in the module.
- `words`: the words for a session, up to 32, each up to 100 characters. The search lowercases them. It is called as people search, so keep it fast, and do not call `pocket` in it. Give `update` a new function when the words change.

### `MessagesOptions`

```ts
interface MessagesOptions {
    before?: string | null;
    limit?: number;
    signal?: AbortSignal;
}
```

Since 0.20.0 · Experimental

- `before`: the cursor that a page gave, for the messages before it. None or null: the newest.
- `limit`: how many messages, from 1 to 200. 50 by default. Others throw.
- `signal`: stops the read. The promise then rejects with an AbortError.

### `MessagePage`

```ts
interface MessagePage {
    readonly conversationId: number | null;
    readonly messages: readonly MessageInfo[];
    readonly before: string | null;
}
```

Since 0.20.0 · Experimental

- `conversationId`: the session that the tab showed when the page was asked for.
- `messages`: the messages, oldest first.
- `before`: the cursor for the page before this one, or null at the start.

### `MessageInfo`

```ts
interface MessageInfo {
    readonly id: string;
    readonly text: string;
    readonly clipped: boolean;
    readonly by: { readonly id: string | null; readonly name: string | null };
    readonly at: number | null;
}
```

Since 0.20.0 · Experimental

- `id`: the message's id, for `reveal`. Two messages with the same words have different ids, and an id names the same message after a reload, a restart, and a compaction. A fork's messages have ids of their own. Do not read meaning into it.
- `text`: what the person wrote, without the files attached to it: up to 1,000 characters.
- `clipped`: true when `text` was cut.
- `by`: who wrote it: their id and name, when known. A message from before Pi Pocket kept authors has neither.
- `at`: when it was sent, in milliseconds since 1970 on the server's clock, or null.

### `PipApi`

```ts
interface PipApi {
    ask(text: string, options?: { send?: boolean }): Promise<PipAskResult>;
}
```

Since 0.26.0 · Experimental

- `ask(text, options)`: gives PiP `text` as the person's own message. PiP sees it as it sees typed text.
    - The text starts with a line that names the module (`From the extension “Usage”:`), as an artifact's follow-up starts with its source. So the message never reads as a command, and the person and PiP know where it came from.
    - By default, it opens PiP and puts the text in PiP's message box, after what is there. The person reads it, edits it, and sends it, or not.
    - With `send: true`, it sends the text at once, but only just after the person tapped or pressed a key (other than Escape) anywhere in the app, as a tap serves an artifact's follow-up; it need not be on the module's own controls. One tap serves for 5 seconds and for one send, so ask only from the person's own action. Without a tap, nothing is sent or drafted, and the answer says why. If PiP cannot take the message (it is not ready, or the send fails), a notice says so and the text waits in the box.
    - It works for a person who has PiP. For anyone else, and while the app does not know yet, it does not throw: the answer is `{ ok: false, reason }`.
    - Text that is empty or past 100,000 characters throws, as `insertText` does.

### `PipAskResult`

```ts
type PipAskResult = { ok: true; sent: boolean } | { ok: false; reason: string };
```

Since 0.26.0 · Experimental

- `ok: true`: the text went to PiP. `sent` is true when it was sent, and false when it waits in PiP's message box.
- `ok: false`: nothing happened. `reason` says why, in words for a person: `"PiP is not available"`, `"Sending needs a click or a key press just before"`, or that the module's version is no longer loaded. Do not match on the words: they can change.

### `ComposerKeySpec`

```ts
interface ComposerKeySpec {
    id: string;
    keys: string | readonly string[];
    label: string;
    run: (box: ComposerBox) => unknown;
}
```

Since 0.20.0 · Experimental

- `id`: the key's id in the module.
- `keys`: the key, or a list of up to 8 ([limits](limits.md#the-session-list-and-message-boxes)). A key is modifiers and then a character or a named key, joined by `+`: `"Ctrl+W"`, `"Alt+Backspace"`, `"Mod+Shift+K"`. The modifiers are `Ctrl` (or `Control`), `Alt` (or `Option`), `Shift`, `Meta` (or `Cmd` or `Command`), and `Mod`, which is ⌘ on a Mac and Ctrl elsewhere. A key matches only with exactly its modifiers. The named keys are `Backspace`, `Delete` (or `Del`), `Enter` (or `Return`), `Tab`, `Escape` (or `Esc`), `Space`, the arrows (`ArrowUp` or `Up`, `ArrowDown` or `Down`, and so on), `Home`, `End`, `PageUp`, `PageDown`, `Insert`, and `F1` to `F12`. With Alt, a letter or a digit also matches by its place on the keyboard, because Option on a Mac types another character.
- `label`: what it does, for the Keyboard shortcuts sheet.
- `run`: runs when the key is pressed in a box, with the box. Return `false` to let the key through, to the box and then the browser. Anything else takes the key: the box does nothing more with it. An async `run` takes it. When `run` throws, the key goes through, and a notice says so, as when it rejects.

### `DictationSpec`

```ts
interface DictationSpec {
    id: string;
    label: string;
    recognition: () => DictationRecognition;
}
```

Since 0.32.0 · Experimental

- `id`: the recognizer's id in the module.
- `label`: its name, for the mic's tooltip.
- `recognition`: makes a new recognizer for each dictation. When it throws, a notice says that dictation did not start.

### `DictationRecognition`

```ts
interface DictationRecognition {
    lang: string;
    continuous: boolean;
    interimResults: boolean;
    onresult: ((event: DictationResultEvent) => void) | null;
    onlevel?: ((level: number) => void) | null;
    onerror: ((event: { error: string; message?: string }) => void) | null;
    onend: (() => void) | null;
    start(): void;
    stop(): void;
    abort(): void;
}
```

Since 0.32.0 · Experimental

The part of the Web Speech API's [`SpeechRecognition`](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition) that dictation uses, so a module can give an object of its own. The app sets `lang` (the browser's language), `continuous` and `interimResults` (both `true`), and the handlers, then calls `start`.

- `onresult`: give it every result so far, each time one comes or changes. Settled results (`isFinal`) come first, in order, and do not change; the last ones may change until they settle.
- `onlevel`: optional voice-energy reading from `0` to `1` while listening, so Assistant mode's visual reacts to the microphone without opening a second stream.
- `onerror`: give it a Web Speech API code (`"not-allowed"`, `"audio-capture"`, `"no-speech"`, `"network"`) and, if you want, `message`, the words the notice shows. `"aborted"` shows nothing.
- `onend`: call it once, when it stops listening, after the last results.
- `stop`: stop listening, settle what is still coming, give it as results, then call `onend`.
- `abort`: stop at once. Results after it are not used.

### `DictationResultEvent`

```ts
interface DictationResultEvent {
    results: ArrayLike<{ readonly isFinal: boolean; readonly 0: { readonly transcript: string } }>;
}
```

Since 0.32.0 · Experimental

- `results`: every result so far, as a `SpeechRecognitionResultList` has them: each has `isFinal`, and its first alternative's `transcript`.

### `SpeechSpec`

```ts
interface SpeechSpec {
    id: string;
    label: string;
    speak: (text: string, options: SpeechOptions) => Promise<void>;
    prepare?: (text: string, options?: { prefetch?: boolean }) => void;
    unlock?: () => void;
}
```

Since 0.32.0 · Experimental

- `id`: the provider's id in the module.
- `label`: its name, shown in App settings beside **Spoken replies**.
- `speak`: speaks the plain text and returns a Promise that resolves when playback ends. Reject with an error whose `name` is `"NotAllowedError"` when the device blocks sound until a tap (as a browser's own autoplay block does): the app keeps the words for a tap to play, with no error notice. Rejecting with any other error (other than an abort) shows an error notice. Aborting `options.signal` must stop playback at once.
- `prepare`: optional hint called once when PiP's answer first starts streaming (with the plain text so far) to warm up a server-backed engine, and called with `{ prefetch: true }` when the rest of a tool-using reply completes while an acknowledgement is still playing so the second part can pre-fetch immediately.
- `unlock`: optional hook called synchronously inside user gestures (holding to talk or turning **Spoken replies** on) so a Web Audio provider can create and resume a shared `AudioContext` on mobile browsers.

### `SpeechOptions`

```ts
interface SpeechOptions {
    signal: AbortSignal;
    onlevel?: (level: number) => void;
}
```

Since 0.32.0 · Experimental

- `signal`: aborted when the user stops speech, presses Escape, closes Assistant mode, or starts a follow-up.
- `onlevel`: optional callback a provider can call with a `0`–`1` output level about 30 times a second so Assistant mode's waveform follows the voice. Without it, the strands move in a gentle synthetic rhythm.

### `ComposerBox`

```ts
interface ComposerBox {
    readonly where: "session" | "pip";
    readonly text: string;
    readonly start: number;
    readonly end: number;
    set(text: string, start?: number, end?: number): void;
}
```

Since 0.20.0 · Experimental

- `where`: the session's message box, or PiP's.
- `text`, `start`, `end`: the box's text and selection when the key came. With nothing selected, `start` and `end` are the caret.
- `set`: writes new text, as typing does, so the box keeps it as its draft. It puts the caret at `start` (by default, the end of the text), or selects from `start` to `end`. Text past 1,000,000 characters throws.

### `SlotName`

```ts
type SlotName = "topbar" | "status" | "places" | "composer" | "reply" | "rail";
```

Since 0.19.0 · Experimental

A slot: `"topbar"`, the buttons after the session's title; `"status"`, the status line under the message box; `"places"`, the tiles in the places and at the top of the menu; `"composer"`, the buttons on the left of the message box's row; `"reply"`, the actions under Pi's answers; or `"rail"` (since 1.0.0), the navigation rail's destinations and pins.

### `Arrangement`

```ts
interface Arrangement {
    hide?: string[];
    order?: string[];
}
```

Since 0.19.0 · Experimental

- `hide`: the ids of items to hide. Fixed items do not hide.
- `order`: ids of items in the order they show. The items in it take the places that those items had, in this order. The other items stay in their places, and so does an item that comes later. Fixed items do not move.

An id that is not in the slot does nothing.

## Slots

A slot is a place in the app that is a list of named items: the app's own items and those of modules. Each item has an id. The app's items are `core:…`. A module's items are `ext:<module>:<id>`, with the `id` that the module gave: a panel's top bar button has the panel's id. The ids of the app's items are kept as the theme surface's names are ([API stability](../policies/api-stability.md)).

What shows comes in layers, the last one wins: each item's default place, then the `before` or `after` of a module's own item, then each module's `arrange`, then the person's own choices in Appearance → Layout. These are kept in the browser.

| Slot       | Ids, in their default order                                                                                                                                                                                                                                         | Fixed                                                                          | Modules' items go                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------- |
| `topbar`   | `core:subagents`, `core:find`, `core:changes`, `core:peeks`, `core:files`, `core:browser`, `core:artifacts`, `core:people`, `core:menu`                                                                                                                             | `core:menu`, last                                                              | after `core:browser`             |
| `status`   | `core:connection`, `core:schedules`, `core:here`, `core:speed`, `core:context`, `core:cache`, `core:spend`, `core:background`, `core:guard`                                                                                                                         | `core:connection`, `core:guard`                                                | after `core:cache`               |
| `places`   | `core:files`, `core:changes`, `core:browser`, `core:artifacts`, `core:chat`, `core:find`, `core:launcher` (touch screens), `core:branch`, `core:pip`, `core:peeks`                                                                                                  | none                                                                           | last: a tile for each panel      |
| `composer` | `core:places`, `core:attach`, `core:model`, `core:plan`                                                                                                                                                                                                             | none (Send, Stop, the mic, and Steer, Queue and Interrupt are not in the slot) | after `core:plan`                |
| `reply`    | `core:time`, `core:react`, `core:discuss`, `core:pin`, `core:copy`, `core:more`                                                                                                                                                                                     | `core:more`, last                                                              | before `core:more`               |
| `rail`     | `core:sessions`, `core:new`, `core:tiles`, `core:activity`, `core:assistant`, `core:tools`, then the pins: `core:running`, `core:subagents`, `core:pip`, `core:peeks`, `core:extensions`, `core:widgets`, `core:all-artifacts`; `core:open-widgets`, `core:account` | `core:account`, last. `core:sessions` always shows, but can move               | with the pins, for who pins them |

The `core:time` item shows a completed reply's stored message time. Appearance → Layout can hide or move it.

In `topbar`, `core:subagents`, `core:peeks`, `core:browser`, and `core:artifacts` are hidden until the person shows them in Appearance → Layout, and so are the buttons of Design and Session tags: the menu has them. Without room for every button, those that a person put back and those of modules go first. They keep their ids and places, so `before`, `after`, and `order` still work with them.

In `rail` (since 1.0.0), a pin shows for the person who pinned it, in Tools or in Appearance → Layout. `core:new` and `core:tiles` show when the sidebar is folded. A phone's bar shows the destinations, and Tools has the pins.

An item that has nothing to show now shows nothing, wherever it is: Changes with no changes, the cache before the first answer, a quiet button.

### `PageProps`

```ts
interface PageProps {
    pocket: Pocket;
    readonly piece?: string;
    close(): void;
    useDraft?<T>(
        name: string,
        initial: T | (() => T),
        element?: { readonly current: HTMLElement | null },
    ): [T, (next: T | ((previous: T) => T)) => void, boolean];
}
```

Since 0.14.0 · Stable

What the component of a page or sheet gets.

- `pocket`: the `pocket` of the version that added the page or sheet.
- `piece`: only for `address: true` (experimental since 1.0.0). The page's own untrusted piece, `""` at the start. Validate against known public values before drawing.
- `close`: closes this page or sheet, of this version, while it shows. When you call it later, it closes nothing else. To close whichever page of the module shows, use `pocket.closePage()`.
- `useDraft` (since 1.0.0 · experimental): with `draftVersion` on a page, sheet or panel, a hook like `useState` for one named piece of unsaved work. Its third result says whether it resumed a value. For the optional ref, see [Keep an open draft](../browser-modules.md#keep-an-open-draft). Check for the hook on other clients.

### `SheetProps`

```ts
type SheetProps<P extends object = object> = P & PageProps;
```

Since 0.14.0 · Stable

What a sheet's component gets: the fields of the `props` that `openSheet` gave, and [`PageProps`](#pageprops).

### `SurfaceRenderSpec`

```ts
interface SurfaceRenderSpec {
    type: string;
    render: ComponentType<SurfaceRenderProps>;
}
```

Since 0.31.0 · Experimental

The type the server registered, and the Preact component the app renders for each component of it.

### `SurfaceRenderProps`

```ts
interface SurfaceRenderProps {
    props: Record<string, unknown>;
    value: unknown;
    set(next: unknown): void;
    act(button: string): void;
    disabled: boolean;
}
```

Since 0.31.0 · Experimental

What the renderer gets. `props` are the component's props, with expressions worked out. `value` is the data at its `bind` path, and `set` changes it for everyone, after the server checks it against `bind`. `act` presses a Button of the card by its id: a component makes no new kinds of action. `disabled` is true when the card ended or this person may not use it.

### `FenceSpec`

```ts
interface FenceSpec {
    id: string;
    langs: string[];
    component: ComponentType<FenceProps>;
}
```

Since 0.28.0 · Experimental

The registration's id, the code fence languages it handles, and the Preact component the app renders. Language matching ignores case. See [`FenceProps`](#fenceprops).

### `MathInlineSpec`

```ts
interface MathInlineSpec {
    id: string;
    mount(element: HTMLElement, source: string, display: boolean): void;
}
```

Since 0.28.0 · Experimental

The registration's id and its math mounter. The app calls the mounter with the rendered code element, formula text without delimiters, and whether the formula uses display math.

### `ToolCallSpec`

```ts
interface ToolCallSpec<A = Record<string, unknown>> {
    tool: string;
    icon?: string;
    iconPath?: string;
    label: (args: A) => string;
    subject?: (args: A) => string;
    summary?: (args: A) => CallSummary;
    outcome?: (call: ToolCallView<A>) => string | undefined;
    component?: ComponentType<ToolCallProps<A>>;
}
```

Since 0.14.0 · Stable

How the calls of one tool show, from their arguments.

- `tool`: the tool's name, exactly as Pi calls it. The tool must be one that the module's own extensions install. The app refuses any other tool, so no module changes how the calls of another module show. With a server that is too old to list the module's tools, `toolCall` does nothing.
- `label`: the words of the call's line, such as `"start session"`.
- `subject`: what the call acts on.
- `summary`: how a group of calls counts this call. See [`CallSummary`](#callsummary).
- `icon`, `iconPath`: the call's icon in peek tiles, as for a rail button.
- `outcome` (since 1.0.0 · experimental): what a finished call came to, in a few words on the right of its line. It gets a [`ToolCallView`](#toolcallview).
- `component` (since 1.0.0 · experimental): draws the opened call. It gets [`ToolCallProps`](#toolcallprops). [Draw the result](../tool-calls.md#draw-the-result) tells you more.

`label`, `subject`, and `summary` get a copy of the call's arguments. What a function returns shows as one line of text, never as HTML. When a function throws, or returns something that is not text, the call shows the default way. The browser's console has the error.

### `ToolCallView`

```ts
interface ToolCallView<A = Record<string, unknown>> {
    readonly id: string;
    readonly conversationId: number;
    readonly tool: string;
    readonly args: Readonly<A>;
    readonly state: "running" | "ok" | "failed";
    readonly output: string;
    readonly details: unknown;
    readonly clipped: boolean;
}
```

Since 1.0.0 · Experimental

One call, as a copy that cannot change.

- `output`: the text the tool gave. While the tool runs, it is the end of the text so far.
- `details`: the `details` of the tool's result.
- `clipped`: whether `args`, `output`, or `details` is not whole. Long text is cut, and large `details` are missing or only in part ([limits](limits.md#tool-calls)). `load` gets the rest.

### `ToolCallProps`

```ts
interface ToolCallProps<A = Record<string, unknown>> {
    readonly pocket: Pocket;
    readonly call: ToolCallView<A>;
    readonly load: () => Promise<void>;
    readonly BuiltIn: FunctionComponent;
}
```

Since 1.0.0 · Experimental

What a tool call's `component` gets.

- `load`: gets the whole of a finished call. `call` then changes, and its `clipped` is false. When it fails, a notice says so, and `call` stays as it is. It does nothing while the tool runs.
- `BuiltIn`: the call's input and output as the app draws them.

### `OpenFileInput`

```ts
interface OpenFileInput {
    readonly path: string;
    readonly line?: number;
    readonly exact?: true;
}
```

Since 1.0.0 · Experimental

A path tap for `core:open-file`. The app expands a leading `~/` and normally separates the line number. With `exact: true`, the whole path is a literal file name, even a trailing `:42`. Use `core:files.view(id, path)`, not `find`. If it is gone, never substitute another file.

### `SuggestMentionsInput`

```ts
interface SuggestMentionsInput {
    readonly query: string | null;
    readonly fresh: boolean;
    readonly signal: AbortSignal;
    readonly show: (answer: {
        items?: {
            label: string;
            text: string;
            hint?: string;
            icon?: string;
            labelHits?: number[];
            hintHits?: number[];
            typed?: string;
            more?: boolean;
        }[];
        loading?: string;
        note?: string;
        empty?: string;
    }) => void;
}
```

Since 1.0.0 · Experimental

One request to `core:suggest-mentions`. Only the words after `@` are shared. `query` is null on focus (get ready), empty after a bare @. `fresh` starts a new @. Call `show` at once or as results arrive. Stop on abort; later answers are ignored. `text` replaces the @ and its words. `labelHits` and `hintHits` are offsets to mark. With `more`, no space follows the text, so the next list opens. When `typed` matches the query, Enter can send instead of completing.

### `FilePreview`

```ts
type FilePreview = { path: string; display: string } & (
    | { kind: "text"; size: number; text: string; truncated: boolean }
    | { kind: "image" | "binary" | "other"; size: number }
    | { kind: "folder"; entries: { name: string; dir: boolean }[]; truncated: boolean }
);
```

Since 1.0.0 · Experimental

A file or folder from `core:files`, with its full path and the name to display.

### `FilesService`

```ts
interface FilesService {
    view(id: number, path: string): Promise<FilePreview>;
    find(
        id: number,
        path: string,
    ): Promise<
        | (FilePreview & { target?: string })
        | {
              kind: "matches";
              whole: boolean;
              matches: { path: string; display: string }[];
              more: number;
          }
        | { kind: "missing"; folder?: { path: string; display: string } }
    >;
    changes(id: number): Promise<{
        repo?: { root: string; branch?: string; head?: string };
        files: {
            path: string;
            kind: "modified" | "added" | "deleted" | "renamed" | "new";
            added?: number;
            removed?: number;
            byPi: boolean;
            version?: string;
        }[];
        more: number;
        piOnly: { path: string; entryId: number }[];
    }>;
    onChanges(id: number, run: () => void): () => void;
    diff(id: number, path: string): Promise<string>;
    revert(id: number, path: string): Promise<{ ok: true }>;
    reveal(id: number, path: string): Promise<{ ok: true }>;
    bytes(
        id: number,
        path: string,
        options: { size?: number | null; signal: AbortSignal },
    ): Promise<ArrayBuffer>;
    url(id: number, path: string, options?: { download?: boolean }): string;
    list(options?: { ifMissing?: boolean }): void;
    suggest(text: string): {
        items: {
            path: string;
            dir: boolean;
            name: string;
            parent: string;
            nameHits: number[];
            parentHits: number[];
        }[];
        loading: boolean;
        truncated: boolean;
    };
    onList(run: () => void): () => void;
    switchBranch(from: string): void;
    keysFree(): boolean;
    olderTab(id: number): "files" | "changes";
    viewed(id: number): Record<string, string>;
    setViewed(id: number, marks: Record<string, string>): void;
    readonly RunPage: FunctionComponent<{ source: string; title: string }>;
}
```

Since 1.0.0 · Experimental

The app's `core:files` service. Session requests check the current person and session before and after the request. Use the current session id. A stale answer rejects with `AbortError`. The server checks access. `view` takes an exact path. `find` resolves a path from a message or reports matches or a missing path. `bytes` reads up to 25 MB. `url` builds an image or download address; it grants no access. `reveal` opens the owner's file manager. Ask first: `revert` discards uncommitted changes to the path.

`onChanges(id, run)` is opt-in for the active local session of a person who can steer and is not limited to invited sessions. It calls `run()` after the first check and when the result changes (including an error or recovery). Call `changes(id)` synchronously in `run` to reuse that check. The signal itself has no payload. Return the stop function from your effect; stop when your view is hidden. Leaving the session or retiring the module stops it too. Up to 64 listeners share one check in the tab. Checks pause while the tab is hidden, unfocused or disconnected. Session activity and return to the tab prompt a check. For outside edits the fallback is **periodic refresh**, normally 30 seconds after the last check, longer on a slow folder. It sees only differences in `changes(id)`, not every file write.

`list` requests the current session's names. `onList` gives a function to stop listening. Search with `suggest` when names arrive. `switchBranch` opens the picker from a selector. `keysFree` tells whether the panel can take keys. `olderTab` reads the old panel choice. Viewed marks map paths to diff fingerprints on this device. `RunPage` shows HTML in the artifact sandbox.

### `ParsedDiffFile`

```ts
interface ParsedDiffFile {
    path: string;
    oldPath: string | null;
    kind: "modified" | "added" | "deleted" | "renamed";
    binary: boolean;
    mode: boolean;
    truncated: boolean;
    added: number;
    removed: number;
    hunks: {
        oldStart: number;
        newStart: number;
        oldCount?: number;
        newCount?: number;
        oldEnd: number;
        newEnd: number;
        context: string;
        lines: { type: "ctx" | "add" | "del" | "note"; text: string; old?: number; new?: number }[];
    }[];
}
```

Since 1.0.0 · Experimental

One file parsed from a unified diff or Pi's edit output.

### `DiffExpansion`

```ts
type DiffExpansion = Record<number, { top: number; bottom: number }>;
```

Since 1.0.0 · Experimental

How many context lines a diff shows from each end of each gap, by gap index.

### `DiffPreferences`

```ts
interface DiffPreferences {
    layout: "auto" | "unified" | "split";
    wrap: boolean;
}
```

Since 1.0.0 · Experimental

How this device shows diffs.

### `DiffService`

```ts
interface DiffService {
    parse(text: string, path?: string): { files: ParsedDiffFile[] };
    fingerprint(text: string): string;
    readonly File: FunctionComponent<{
        file: ParsedDiffFile;
        path?: string;
        version?: string;
        width?: number | null;
        expand?: boolean;
        shown?: DiffExpansion | null;
        onShown?: ((update: (before: DiffExpansion) => DiffExpansion) => void) | null;
        head?: boolean;
        tools?: ComponentChildren;
        viewed?: boolean | null;
        onViewed?: ((viewed: boolean) => void) | null;
        open?: boolean;
        onToggle?: (() => void) | null;
        note?: ComponentChildren;
        onReflow?: () => void;
        loading?: boolean;
        error?: string | null;
    }>;
    prefs(): Readonly<DiffPreferences>;
    setPrefs(patch: Partial<DiffPreferences>): void;
    kept(id: number, path: string, version: string): boolean;
    forget(id: number): void;
}
```

Since 1.0.0 · Experimental

The app's `core:diff` service for parsing and showing diffs. `parse` accepts a unified diff or Pi's edit output. `path` supplies a missing file name. `fingerprint` identifies the text for viewed marks. Give `File` one parsed file and its full path to open lines. With `expand`, the component can read missing context again when `version` changes. `kept` checks the context cache and `forget` clears it for a session.

### `FileViewerSpec`

```ts
interface FileViewerSpec {
    id: string;
    title: string;
    extensions: string[];
    reads: "text" | "bytes";
    component: ComponentType<FileViewerProps>;
}
```

Since 1.0.0 · Experimental

- `extensions`: 1 to 32 file extensions with no dot, such as `["csv", "tsv"]`. Only a name's last extension counts, and case does not.
- `reads`: `"text"` offers the viewer only for files that the server reads as text. `"bytes"` offers it for binary files and images too.
- `component`: draws the file. It gets [`FileViewerProps`](#fileviewerprops). When it throws, the app's own view shows.

### `FileViewerProps`

```ts
interface FileViewerProps {
    readonly pocket: Pocket;
    readonly file: {
        readonly name: string;
        readonly path: string;
        readonly size: number | null;
        readonly line: number | null;
        readonly text: string | null;
        readonly truncated: boolean;
    };
    readonly bytes: () => Promise<ArrayBuffer>;
    readonly BuiltIn: FunctionComponent;
}
```

Since 1.0.0 · Experimental

What a file viewer's `component` gets. It reads the file, and cannot change it.

- `file`: a copy that cannot change. `text` is null when the file is not text, and `truncated` says that it is only the file's start.
- `bytes`: gets the whole file. It rejects when the file is too large, or closes.
- `BuiltIn`: the file as the app draws it.

### `MentionSpec`

```ts
interface MentionSpec {
    id: string;
    title: string;
    icon?: string;
    iconPath?: string;
    search(
        query: string,
        options: { readonly signal: AbortSignal },
    ): readonly MentionItem[] | Promise<readonly MentionItem[]>;
}
```

Since 1.0.0 · Experimental

- `search`: finds what matches the words after `@`. Give `signal` to `pocket.api`: it aborts when the words change. The first 3 items show ([limits](limits.md#mentions)). A search that fails shows nothing, and the browser's console has the error.
- `icon`, `iconPath`: the icon of its items, as for a rail button.

### `MentionItem`

```ts
interface MentionItem {
    label: string;
    hint?: string;
    text: string;
}
```

Since 1.0.0 · Experimental

- `label`, `hint`: the item's row, shown as text.
- `text`: what goes in the message box, on one line, such as a Markdown link.

### `CallSummary`

```ts
interface CallSummary {
    verb: string;
    noun?: string;
    by?: string;
}
```

Since 0.14.0 · Stable

How a group of calls counts a call. The calls count by the values of their argument `by`. For example, `{ verb: "messaged", noun: "session", by: "to" }` gives "messaged 2 sessions" for calls to two addresses, however many calls there are. Without `noun`, the group shows only the verb, such as "checked linked sessions".

### `Added`

```ts
interface Added<S> {
    update(patch: Partial<S>): void;
    remove(): void;
}
```

Since 0.14.0 · Stable

What `rail`, `menu`, `launcher`, `page`, `sheet`, `fence`, `fileViewer`, `mention`, and `mathInline` return.

- `update`: changes the fields in `patch`. An update that changes nothing draws nothing again. Values count as the same only when they are the very same value: a new array or function is a change.
- `remove`: removes what was added.

## The props of the pieces

### `PortableProps`

```ts
interface PortableProps {
    children?: ComponentChildren;
    class?: string;
    title?: string;
    style?: string | Record<string, string | number | undefined>;
    role?: string;
    "aria-label"?: string;
    "aria-hidden"?: boolean;
    "aria-expanded"?: boolean;
    "aria-pressed"?: boolean;
    "aria-current"?: string | boolean;
}
```

Since 1.0.0 · Experimental

The common props of the portable components. Give `key` as usual for a list. Use a theme token for a color, for example `color: "var(--muted)"`. For layout, prefer flex, gaps, alignment, padding and margins. A host can leave out styles it does not support. Do not depend on browser CSS selectors on Desktop.

### `PortableUI`

```ts
interface PortableUI {
    readonly Row: FunctionComponent<PortableProps>;
    readonly Column: FunctionComponent<PortableProps>;
    readonly Text: FunctionComponent<PortableProps>;
    readonly Button: FunctionComponent<
        PortableProps & { disabled?: boolean; onClick?: () => void }
    >;
    readonly Icon: FunctionComponent<{ name: string; size?: number }>;
    readonly Divider: FunctionComponent<PortableProps>;
    readonly Spacer: FunctionComponent<PortableProps>;
    readonly Scroll: FunctionComponent<PortableProps>;
}
```

Since 1.0.0 · Experimental

`Row` and `Column` arrange their children across or down. `Spacer` takes free space. `Text` shows words. `Divider` draws a line. `Scroll` scrolls inside the space it gets. `Button` is a button, not a form submit. Put words or an `Icon` inside it. A portable action does not depend on a DOM event.

`Icon` is decorative, in the text color. Give its enclosing button words or an `aria-label`. Give `size` in pixels, 8 to 64, default 20. Shared names: `archive`, `artifact`, `back`, `chat`, `check`, `clip`, `clock`, `close`, `command`, `compact`, `copy`, `diff`, `external`, `eye`, `file`, `folder`, `fork`, `globe`, `grid`, `home`, `key`, `keyboard`, `menu`, `mic`, `more`, `palette`, `pin`, `pip`, `plan`, `plus`, `pulse`, `reload`, `search`, `send`, `shield`, `sidebar`, `sliders`, `sparkle`, `star`, `stop`, `terminal`, `tiles`, `trash`, `users`, `widget`. On the web this is the existing [`Icon`](#icon). Its `path`, `stroke`, `class` and `part` are web-only. Desktop leaves out an icon given only a `path`.

### `IconProps`

```ts
interface IconProps {
    class?: string;
    part?: string;
    stroke?: number;
    name?: string;
    path?: string;
    size?: number;
}
```

Since 0.14.0 · Stable

- `class`, `stroke` (experimental since 1.0.0): an extra CSS class and the stroke width in the 24 × 24 icon.
- `part` (experimental since 1.0.0): its `data-part`, for themes.
- `name`: the name of one of the app's icons.
- `path`: an icon of your own, as for `iconPath`.
- `size`: its width and height, in pixels.

### `LoaderProps`

```ts
interface LoaderProps {
    label?: string;
}
```

Since 0.14.0 · Stable

The props of `Loader` and `Spinner`. `label` says what loads, in words.

### `MarkdownProps`

```ts
interface MarkdownProps {
    text: string;
    breaks?: boolean;
    base?: string | null;
    class?: string;
    cache?: boolean;
    conversationId?: number | null;
}
```

Since 0.14.0 · Stable

- `text`: the Markdown to show.
- `breaks` (experimental since 1.0.0): `false` for a Markdown file, where a single line break is a space.
- `base` (experimental since 1.0.0): the folder that the text's relative file links start from.
- `class` (experimental since 1.0.0): more classes for its element.
- `cache` (experimental since 1.0.0): `false` for text that is still being written. Its pages, images, and diffs show as code until it is whole.
- `conversationId` (experimental since 1.0.0): the session that the text's file and image paths are of, or the one in view when left out. The server checks who can read them.

### `FenceProps`

```ts
interface FenceProps {
    source: string;
    lang: string;
    streaming: boolean;
}
```

Since 0.28.0 · Experimental

The exact props the app passes to a `pocket.fence` component. `source` is the code text, `lang` is the language label from the fence, and `streaming` says whether the Markdown is still streaming.

### `ConfirmProps`

```ts
interface ConfirmProps {
    open?: boolean;
    title: string;
    text: string;
    yes: string;
    onNo(): void;
    onYes(): void | Promise<void>;
}
```

Since 1.0.0 · Experimental

`open` defaults to true. `onNo` handles Keep it, Escape and Back. `onYes` runs for the action labeled `yes`; it cannot run twice while its promise is pending. Close the question in your handler.

### `SwitchProps`

```ts
interface SwitchProps {
    on: boolean;
    label: string;
    onChange: () => void;
    disabled?: boolean;
}
```

Since 0.14.0 · Stable

- `on`: whether the switch is on.
- `label`: the switch's name, for screen readers.
- `onChange`: runs when a person turns the switch. Set `on` again from it.
- `disabled`: with `true`, nobody can turn the switch.

## CSS names Pi Pocket keeps

To look like the app, use its colors and classes. The colors follow the theme. Pi Pocket keeps these names. The rest of its CSS can change. These names are a subset of [the theme surface](theme-surface.md#extensions-css-names), the one full list of the tokens, parts, and states Pi Pocket keeps.

- Colors: `var(--text)`, `var(--muted)`, `var(--accent)`, `var(--bg)`, `var(--card)`, `var(--line)`, `var(--err)`, `var(--warn)`, and `var(--ok)`.
- Classes: `button` (with `primary`), `error-box`, `muted`, `small`, `mono`, and `setting` (a row with a label and a control).

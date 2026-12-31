# Views

A view is an extension's own version of a part of the app: the session list, home, a message, the message box, or the arrangement of the whole window. It can replace the part, wrap it, or arrange its pieces in another way. Views are experimental since 1.0.0 ([API versions](reference/api-versions.md)).

A view changes nothing by itself. In Appearance → **Layout**, each person chooses who draws each part. A module with views for 2 or more parts also shows there as a whole layout. The choice starts in that browser. [Saved layouts](#saved-layouts) let the same person follow one on other devices.

When the owner [asks Pi to apply a drop-in](customize.md), `apply_customization` chooses its views in that browser, including [child slots](points.md) such as `pocket-home.welcome`. The drop-in need not replace all of Home. A new drop-in waits for the owner's tap in the conversation.

Views work in the web app, in any browser and as an installed app. Native Desktop needs support for the specific target and a [portable view](browser-modules.md#portable-components). A DOM view is web-only. A person invited to one session can load the app's verified screens for that session, but no drop-ins.

To change the look alone, make a [theme](themes.md). To hide or move single buttons, ask Pi, use Appearance → Layout, or use [`pocket.arrange`](reference/pocket.md#arrange). To add something new beside what is there, use a page, a panel, or a button ([Browser modules](browser-modules.md)).

For the body of a page, panel or sheet already in the app, use its [screen target](points.md#existing-screens) instead of opening another one.

## Saved layouts

**Appearance → Layout → Saved layouts → Save as…** saves a private snapshot on this Pocket server and selects it here. To use it elsewhere, sign in as the **same person** and select it there. A separate invite may make a different person. Phone and wide windows remember separate choices, so they can follow one layout, two different layouts, or neither. **This browser only** restores the original choices, including after an upgrade. Nobody else sees your list.

- Included: theme and color ids, text size, width, density, sidebar, session tabs, grouping, details, tiling, peeks, pane shapes, item visibility and order, rail shortcuts and view ids. A pane shape never includes the session that fills it.
- Not included: sessions, drafts, paths, credentials, access grants, editor choice, private keys at a module's own keyed point, pinned sessions, keyboard shortcuts, motion, wallpaper, dragged widths or theme files. A missing theme or view uses the app's fallback. Nothing here turns on a module or bypasses safe mode.
- Changes, including choices applied with Pi, stay in this tab until **Save**. A draft survives reload in this tab when storage works. A draft inside a second interactive pane lasts only in that pane. While disconnected you can edit the last layout. Save after reconnect; no queued overwrite. Other devices using this layout follow saves live. If somebody saved while you edited, choose **Use latest** or **Save as…** with another name. **Undo save** checks the revision too. Removal needs confirmation and is permanent. Sign-out clears local copies, not the server's list. Each account has room for 12 layouts, 128 KiB in all.

### Offer a preset

Copy [reading-room.ts](../examples/reading-room.ts) and [reading-room.js](../examples/reading-room.js) to the drop-in folder with those names. Turn on **Reading room**. Under **Saved layouts**, review **Focus** or **Review** and select **Try preset**. Close Appearance to try Home on a wide window. Focus resumes the latest session in the built-in workspace. Review opens a session that needs you, or the oldest, beside a reader on a wide screen. **End preview** brings back the previous layout. **Save as…** keeps a snapshot you control, not a subscription to the provider. Turning the example off ends a preview. In a saved copy the built-in Home shows until the provider returns or you reset Home.

A preset is a `core:layout` list contribution with `data.preset.phone`, `data.preset.wide` or both. The person reviews and saves the variant for the current window. A saved copy does not switch variants on its own. No component, callback or private profile read. For example, in a browser module:

```js
pocket.contribute("core:layout", {
    id: "quiet",
    title: "Quiet",
    data: {
        preset: {
            phone: { density: "compact", railPins: ["core:widgets"] },
            wide: {
                sidebar: "rail",
                theme: "nord",
                layout: { topbar: { hidden: { "core:people": true } } },
            },
        },
    },
});
```

Use the fields of `PointMap["core:layout"]` in `types/pocket.d.ts`. `look` is a theme folder id; `theme` is the color id. Give `views` only registered shell views by `ext:<module>:<id>`, or `null` for the built-in view. No transcript, editor or rule. For `layout`, use [slot and item ids](reference/pocket.md#slots). Each slot accepts `order` and `hidden` (booleans by item id); personal item choices win, and fixed controls stay. `split` is `null`, a leaf with `mode: "session"` or `"reader"`, or a split with `axis: "row"` or `"column"`, `ratio` from 0.2 to 0.8 and `first` and `second` branches. Start with a session. Use at most 4 sessions and 8 leaves. Never put private content in names or ids.

## Add a view

```javascript
export default function setup(pocket) {
    const { html } = pocket;

    pocket.contribute("workspace", {
        id: "right",
        title: "List on the right",
        component: ({ model, parts, BuiltIn }) =>
            model.wide
                ? [
                      html`<${parts.Navigation} key="navigation" />`,
                      html`<${parts.Main} key="main" />`,
                      html`<${parts.Panel} key="panel" />`,
                      html`<${parts.Sessions} key="sessions" />`,
                  ]
                : html`<${BuiltIn} />`,
    });
}
```

The component is an ordinary component, so hooks work in it. It gets:

- **`model`**: what the part shows, as plain data. It is frozen, and comes new with each change. Draw from it. Do not keep it.
- **`actions`**: what a person can do there. Each does what the app's own control does, with the same checks, and returns nothing. An action that ends in `?` below is absent when the person cannot do it.
- **`parts`**: the built-in part's own pieces, as components with no props. They keep all their behavior.
- **`BuiltIn`**: the whole built-in part, as a component with no props.
- **`pocket`** and **`slot`**.

`pocket.contribute` returns `{ update, remove }`. The older `pocket.view({ slot, ...spec })` also works. Keep the same slot and id to keep a saved choice.

## Rules

- **Render `BuiltIn`, or parts, not both.** Render each at most once. Two copies of a part would share one state.
- **Render the required parts.** `workspace` needs `Main` or its required pieces. `composer` needs `Editor`, with `Footer` or `Delivery`. Without them, the built-in part shows.
- **Give back what you do not redraw.** A list that draws rows its own way can still use `parts.Search`, and `parts.List` while a person searches.
- **Keep the parts in place with a `key`** when the arrangement can change. A part that is removed and added again loses its scroll position.
- **Leave the states in.** The built-in part knows how to load, to be empty, and to fail. Draw `BuiltIn` for the states that you do not design.
- **Do not depend on another view.** The person can choose each one alone.
- **Use an action only for what a person does**, such as a tap. Never call one while the component draws, or from a timer.
- **Load the look with `pocket.style`**, with class names of your own prefix, and the app's tokens for colors.

What a view cannot take away stays outside it: approvals, Stop, errors and recovery, Needs you, and Account, which leads to Appearance and Extensions. When a view throws, is off, or still loads, the built-in part shows. The person's choice stays for when the view is back.

## The parts of the app

Ids are numbers, unless the table says otherwise. The exact types are in [`ViewMap`](reference/pocket.md#viewmap).

### `workspace`: the whole window

|           |                                                                                                                                                                                              |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `route` (`home`, `session`, `index`, `board`, `page`), `conversationId`, `wide`, `sidebar` (`open`, `folded`, `none`), `panel` (`files`, `browser`, `extension`, `people`, `peeks`, or null) |
| `actions` | `open(id)`, `home()`, `toggleSidebar()`                                                                                                                                                      |
| `parts`   | `Main` or the pieces below, `Navigation`, `Sessions`, `Sidebar`, `Panel`                                                                                                                     |

The output goes into a flex row, or a column on a phone. `Sidebar` is `Navigation` and `Sessions` in one window: use it, or the two. On a phone, `Sessions` and `Sidebar` draw nothing. A wrapper of your own needs `display: flex; flex: 1; min-width: 0; min-height: 0`, and `gap: inherit` for the space between windows. A wide `Navigation` in a box with `flex-direction: column` lies across, as a bar.

What you leave out, the app gives in another way: without `Sessions`, the rail's Sessions button and Ctrl+B or ⌘+B open the list over the window; without `Navigation`, Account stays in a corner; without `Panel`, an open panel shows after your output.

#### Arrange a window yourself

`pocket-workspace` is the standard workspace. It makes the windows from these same pieces. Each piece mounts only the current target and keeps the person's choice of its view. Use a whole window or its pieces, not both.

- **`Main`:** Always include `Worktrees` (the protected cleanup prompt) and `Notices`. In a session, include `Topbar`, `Transcript`, and, when `model.ready`, `Composer`. The app selects the editor, including PiP's, and keeps the draft and delivery. `Tabs`, `Links`, `PeekStrip` and `LeftWidgets` are optional. `model.tabs` is the session-tabs preference; `model.touch` describes the pointer.
- **Other pages:** Instead of the session controls, include one available page. `model.board` is `"running"`, `"subagents"` or null (`Running` or `Subagents`). `model.page` and `model.index` are booleans (`Page` and `Index`). More than one layer can be present. The standard layout shows boards first, then a page, then the index. With no open session or layer, use `Home`, or `NotFound` for `model.stray`.
- **`Sidebar`:** `Navigation` and the pieces of `Sessions`: `List`, `Menu` in its place when `model.menu` and `model.sidebar === "open"`, and `Resize` at the edge of the open sidebar. `Navigation` alone makes the phone bar.
- **`Panel`:** `Dock` (the current `model.dock`: `"browser"`, `"files"`, `"extension"` or null), `People` (`model.people`), `PeekColumn` and `RightWidgets`. `model.panelsBeside` says whether a dock fits beside the session. With `model.peeks` on, the standard workspace gives peeks a column when `model.peekWide` and no panel needs the space. Otherwise it puts a `PeekStrip` over the transcript when `model.tiles` is true.

`model.part` is null for a complete workspace. When a layout asks for a whole window, only that window's pieces go to the standard provider, with its name in `model.part`. Without that provider, including in safe mode, the app mounts the required pieces in a simple layout.

#### Several sessions

A workspace contribution with `data: { panes: true }` gets `model.panes`, a frozen list of [`ViewSession`](reference/pocket.md#viewsession) summaries, including the active session. It is empty off a wide session route, for a restricted invitation or without a listed active session. Older versions omit it. The standard workspace requests no panes and changes no tiling preference.

Keep one `parts.Main` for `model.conversationId`. In each other visible split, mount `parts["pane:" + session.id]` once, keyed by id, in a sized flex container. The active id has no second mount. Give tabs `actions.open(id)`; on narrow screens use `BuiltIn` or keep just the active tab. Put the active `parts.Panel` beside the splits, or mount its pieces instead. Use your own split sizes and tab groups. Do not mount inactive tabs behind the visible one.

Only visible mounts read live prose, up to the same limit as peek tiles. They have independent scroll positions. They do not join presence, mark a conversation read, or run another editor. Open makes a session the real route, with its own draft, attachments, history, Stop and reviews. Closing a reader, switching the route, losing access, or leaving the layout ends its subscription. To change just how these readers look, contribute to `pocket-workspace.pane` with [`WorkspacePane`](reference/pocket.md#workspacepane).

#### Interactive splits

Choose **Split sessions** as the workspace in Appearance → Layout on wide Web. Use **Choose session** in an empty pane. The **+** menu adds tabs, splits right or below, opens a grid of four, moves or closes a tab, or switches a secondary pane to a reader. Drag a tab between groups, or drag a separator to resize (arrow keys also work; double-click resets the ratio). The first group owns the address bar. Open tabs belong to this workspace instance, not the saved arrangement.

With `data: { panes: "interactive" }` your workspace can place both readers and `parts["session:" + id]`. Mount **only** the visible sessions the person chose. Each interactive mount joins presence and can mark messages read. Up to three can run alongside the main session. Use a sized flex container, one mount per id and stable keys. No such part for the main session, on phones, under a restricted invitation, inside another pane or on clients without the feature. Fall back to one session there.

In an interactive workspace, `model.panes` stays available when pane 1 opens Home, a board, a page or a subagent. Keep each secondary `session:` part mounted at the same position and key to preserve its stream, draft and local history. The primary `model.session` can be null. Only make tabs for listed ids. Read-only `pane:` parts require a listed session on the primary connection: on Home or an unlisted route, keep the reader tab but pause the reader. **Split sessions** shows a hint there and resumes it when pane 1 returns to a listed session.

Inside each mount, the same workspace receives `model.inPane`, its own `model.session` (a frozen summary or null), `model.route` and `model.ready`. Its `actions.open(id)`, `home()`, `find?.()` and `back?.()` work locally. Draw the pieces yourself, and contribute to `conversation` and `composer` to control their contents. Their models, actions and parts are local to **that** visit. The host owns authentication, subscriptions, drafts, uploads, delivery, Stop, and review decisions. Mount those controls; never pass their callbacks, inspect another document or copy its state. Closing a tab, revoking access or removing the workspace releases the mount. A submitted run continues unless stopped.

This workspace puts a chosen session on the left. It builds a local session from parts without asking the default workspace to draw it:

```js
export const pocketApi = 2;

export default function setup(pocket) {
    const { h, useState } = pocket;

    pocket.contribute("workspace", {
        id: "pair",
        title: "Compare",
        data: { panes: "interactive" },
        component({ model, actions, parts, BuiltIn }) {
            const [id, choose] = useState(null);

            if (model.inPane && model.session) {
                return h(
                    "div",
                    { class: "pane window" },
                    h(parts.Topbar),
                    h(parts.Notices),
                    h(parts.Worktrees),
                    h("button", { onClick: actions.find }, "Find in " + model.session.title),
                    h(parts.Transcript),
                    model.ready && h(parts.Composer),
                );
            }

            if (!model.panes?.length || !actions.focusPane) {
                return h(BuiltIn);
            }

            const Other = parts["session:" + id];
            const select = h(
                "select",
                {
                    "aria-label": "Compare with",
                    onChange: (event) => choose(Number(event.target.value)),
                },
                h("option", { value: 0, selected: !Other }, "Choose session"),
                ...model.panes
                    .filter((s) => parts["session:" + s.id])
                    .map((s) =>
                        h("option", { key: s.id, value: s.id, selected: s.id === id }, s.title),
                    ),
            );
            const style = {
                display: "flex",
                flexDirection: "column",
                flex: 1,
                minWidth: 0,
                minHeight: 0,
            };

            return [
                h(parts.Navigation),
                h("div", { style }, select, Other && h(Other, { key: id })),
                h(parts.Main),
                h(parts.Panel),
            ];
        },
    });
}
```

On the outside, `model.paneRoutes[id]` reports the mount's listed destination, null for no listed session or absent before it connects. `actions.focusPane(id)` uses the mount's initial id. `model.split` and `actions.arrange(layoutOrNull)` read and save [portable geometry](reference/pocket.md#panelayout). See [the shipped split workspace](../../src/server/extensions/pocket-workspace/index.js) for a complete implementation with readers and tab groups.

### `navigation`: the rail, and a phone's bottom bar

|           |                                                                                                                                                                        |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `location` (`rail`, `bar`), `across` (it lies in a row), `folded`, `active`, `needsYou`, `working`, `waiting`, `items` (`{ id, label, badge, active }`, with text ids) |
| `actions` | `open(itemId)`, `home()`                                                                                                                                               |
| `parts`   | `Items`, or the single ones: `Sessions`, `Activity`, `Tools`, `Assistant`, `Pins`, `Tiles`                                                                             |

The built-in navigation is the `pocket-navigation` module. Like any view, it gets these additional facts:

- `entries`, the visible navigation slot in the person's order, includes the fixed `core:account`, the folded-list controls and the available pins on a wide screen. Each has `id`, `label` and `pin`. A pin also has `active`, `badge`, and a control in `parts[id]` with its own gesture and current target. `parts.Avatar` shows the signed-in person's mark. `Items` and `BuiltIn` leave Account to the app when nested in another navigation.
- `conversationId` and `activeId` (the session marked open). `shortcuts` follows the keyboard's workspace order: `id`, `title`, `busy`, `waiting`, `failed`, `background` and `unread`. `actions.session(id)` opens a current shortcut. `actions.newSession?()` opens the folder picker.
- `root` (Activity, Tools or Account), `sheetPin`, `board`, `page`, `panel`, `drawer`, `listOver`, `touchWide`, `steer`, `assistant`, `pipBusy`, `pipUnread`, subagent counts in `agents`, `density`, `reducedMotion`, `newHint` and `sidebarHint`. Use `actions.hold` as `onPointerDown` on a touch Assistant button, and `actions.open("core:assistant")` for its click.

The original `items` summaries stay available. The app asks the standard provider for `part` when another view uses a part. A failure, missing module or safe mode leaves basic navigation and the way to Appearance and Extensions, not a second copy of the normal rail.

### `sessions`: the session list

|           |                                                                                                                                                                                                                |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `sessions` (all that the person can see, archived too, newest first: [`ViewSession`](reference/pocket.md#viewsession)), `activeId`, `loaded`, `location` (`sidebar`, `drawer`, `home`), `query`, `tab`, `kept` |
| `actions` | `open(id)`, `openMenu(id)`, `search(text)`, `newSession?()`, `show(tab)`, `keep(patch)`, `find?()`                                                                                                             |
| `parts`   | `Header`, `Search`, `Tabs`, `List`                                                                                                                                                                             |

`keep` keeps plain data of yours, up to 20 kB, while the list is closed, and gives it back in `kept`. What each row shows, and what the list does with sessions, is in the service [`core:session-list`](reference/pocket.md#sessionlistservice). The app's own list has [points of its own](points.md#the-session-lists-points).

### `home`: no session open

|           |                                                           |
| --------- | --------------------------------------------------------- |
| `model`   | `sessions`, `loaded`, `wide`, `user`                      |
| `actions` | `open(id)`, `openMenu(id)`, `newSession?()`, `launcher()` |
| `parts`   | `Welcome`, `Sessions`, `Shortcuts`, `List`                |

`List` is the session list without the frame that `Sessions` has. Draw one of the two: the app refuses both. What else home shows, such as where a new session starts, is in the service [`core:home`](reference/pocket.md#homeservice).

Pi Pocket's own home is a module too, `pocket-home`. To replace only the welcome that stands beside the session list, contribute to its point. Your component gets home's `model` and `actions`, and `BuiltIn`:

```javascript
pocket.contribute?.("pocket-home.welcome", {
    id: "hello",
    title: "Hello",
    component: ({ model, actions, BuiltIn }) => html`
        <button class="button" onClick=${() => actions.launcher()}>Hello, ${model.user}</button>
        <${BuiltIn} />
    `,
});
```

`parts.Welcome` draws the same welcome, the one that the person chose. When no module draws home, the app shows the session list, or New session beside it.

### `topbar`: over a session

|           |                                                                                                                                                                                                                                                                                |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `model`   | `conversationId`, `title`, `heading`, `ready`, `folder`, `branch`, `worktree`, `color`, `state`, `stateLabel`, `failureSeen`, `subagent`, `subagentOf`, `parentTitle`, `model`, `shortModel`, `wide`, `touch`, `items`, `busy`, `waiting`, `artifacts`, `findOpen`, `findHint` |
| `actions` | `menu()`, `find()`, `model()`, `parent()`, `worktree()`, `artifacts()`, `subagents()`, `overflow(ids)`                                                                                                                                                                         |
| `parts`   | `Title` or its `Open` and `Worktree` controls or `Label`; `Items` or `parts[id]` for each id in `model.items`; `Linked`, `Jump`                                                                                                                                                |

`heading` includes a Strict lead label when applicable. `folder` is a display name. The real `Open` (session menu) and `Worktree` buttons keep paths in their tooltips, out of the model. `busy` and `waiting` count this session's subagents, not other sessions. `worktree()` opens the inspector; no action removes a worktree or changes a model.

`items` lists the movable buttons in their saved order. Use the components, not copies of their callbacks. A custom frame keeps Back, the linked sessions and transcript jump, Menu and PiP's exit outside it (`Linked` and `Jump` then draw nothing). After measuring a row of your own, `overflow(ids)` can report the ids of extension buttons that did not fit so the menu can list them. It adds no actions.

The shipped `pocket-topbar` module defines 2 [points](points.md): `pocket-topbar.title` for the title and `pocket-topbar.button` for Find, Subagents and Artifacts. Both receive the bar's `model` and `actions`. The title has `parts.Open`, `parts.Worktree` and `parts.Label`. A button gets its id as `model.button`, whichever module gives that button. Render `BuiltIn` to keep the real button, or the real title and its fitting. A missing or failed bar leaves a working session label, Back and Menu.

```js
pocket.contribute("pocket-topbar.button", {
    id: "search",
    title: "Search by name",
    component({ model, actions, BuiltIn }) {
        return model.button === "core:find"
            ? pocket.html`<button onClick=${actions.find}>Search</button>`
            : pocket.html`<${BuiltIn} />`;
    },
});
```

### `conversation`: the transcript

|           |                                                                                                                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `conversationId`, `title`, `busy`, `hasEarlier`, `rows` (`{ key, id, role, text, at }`: what people and Pi wrote, not tool calls), `items`, `history`, `loading`, `arriving`, `empty`, `forkedFrom`, `part` |
| `actions` | `open(rowId)`, `bottom()`, `earlier()`, `current()`, `source()`                                                                                                                                             |
| `parts`   | `Empty`, `Transcript`, `Where`, and `parts[key]` for each of `items`                                                                                                                                        |

`key` stays the same while an answer streams. `id` is text, and null until the answer is stored. `Transcript` draws the chosen `message`, `activity` and `turn` views.

The built-in conversation is the `pocket-transcript` module. It uses only what any view gets:

- **`items`** has every row that shows, in order: [`TranscriptRow`](reference/pocket.md#transcriptrow). Draw `parts[item.key]` for each one, with `key`. Put a `message` or an `answer` in an element of your own, with `id=${item.anchor}`. A `mark` is only an element with that id. Without the anchors, Find shows the built-in conversation in place of yours. Draw `items` or `parts.Transcript`, not both.
- **`history`** is what was said before a New context or a compaction, once the person asked for it: `items`, `older`, and a `gap` after it. `actions.earlier()` shows more, and `loading` says what is on its way. `actions.current()` leaves the history.
- **`empty`** is there for a session with nothing in it. `parts.Where` shows its path.
- **`part`** asks the built-in page for one piece. The app draws the fork link and the ways to earlier messages above your view, so yours gets `"Body"`.

The app keeps the outer scroller, the reader's place, Find, the approvals, the live line, and the way on from a failure or a stop. By default steps, output, cards and dividers come only as mounts. When no module draws the page, the app shows the same rows plainly.

#### Reading a transcript

For a debugger, diff viewer, or another timeline, request `web.client("trace.js", { transcript: true })`. Describe the access in your module. The person must choose the provider under **Appearance → Layout** on this device. A saved choice from before this grant, a remote layout or a module's own automatic card is not consent. Conversation, one tool and all tools (`*`) are separate choices. Session-only invites cannot grant access. Removing a choice or provider revokes it. An expanded audience needs another choice. This controls the supported API, not what hostile same-origin JavaScript or server code can do.

Try the [Trace drop-in](../examples/trace.ts) and [its browser module](../examples/trace.js). Choose **Trace** under Conversation, then **Read older events**. It reconstructs calls, diffs and output without any row mounts, even from before compaction. Fold the timeline to **Calls only**. Switch back to the built-in conversation and choose **Command inspector** under the bash tool to replace just that card. Reset either choice or turn the module off to restore the app's rendering.

The chosen conversation gets an optional [`model.transcript`](reference/pocket.md#transcriptreader). Render `BuiltIn` if absent, including on older hosts. Treat new props as the subscription. `entries` is the loaded tail of this context, `history` is the app's archived window or null, and `live` carries `blocks` (including evolving tool inputs), `tools` (status, streamed output and details), retry and compaction state. Do not concatenate updates: each replaces the last. Group, filter and paginate independently:

- `await transcript.page()` reads the newest saved page, oldest first. Repeat with `{ before: page[0].id }` until empty, even after a reset. `{ around: id }` reads a nearby window. Merge by entry id. A page can split a call and result. These reads never advance the host's scroll or read position.
- On an [`assistant` entry](reference/pocket.md#transcriptentry), match each `toolCall.id` to `toolResult.callId` and live `tools[].callId`. A missing result may still be coming, outside this page, or never stored. `at` and `timing` are optional server-clock milliseconds, not an inferred tool duration. `result.nested` gives retained codemode call summaries; child inputs and outputs are not separately stored. Details are tool-defined JSON. Render untrusted output as text.
- `partial`, `clipped` or `detailsClipped` indicate previews. Use `await transcript.entry(id)` for the full display projection. A stored truncation stays truncated. `withheld` is not recoverable here. On shared sessions an empty input can also mean that the server withheld it. Only open, non-redacted thoughts can have text. No provider payloads, private edit patches, system entries, form secrets or approval controls. Other tools can expose `patch` in their arguments and details. Credential fields are filtered; code, prose, images and output can still contain private data. Do not log, export or persist snapshots.
- `author` is present when attributed; do not treat `from` as verified identity. `files` names attached text files. For `images`, call `await transcript.image(id, index)` with a zero-based index. It returns a `Blob`, not a reusable route. Revoke object URLs on cleanup. File contents require the separate Files access rules.
- Give visible rows `id="entry-<id>"` so Find and links can land. If a filtered row is missing the host can reveal it in the built-in view. The host retains reviews and shows recovery controls outside your view after a failure or stop. Keep any local page state within this visit: `signal` aborts on unmount, revocation, loss of connection or leaving the session, even if it immediately reopens. Reads reject after that. After a disconnect, only a freshly authorized view supplies a new reader and signal. Use the current props for every read. If the host shows its loading screen during the interruption, your view mounts again from scratch. `page` accepts `signal` in its options; other reads take it last.

A chosen tool card gets a narrower [`model.transcript`](reference/pocket.md#transcriptcall): `input`, `entryId`, `result`, `live`, `signal`, `full()` for just the pair, and `image(index)` for this result only. With it you can omit `Label`, `Header`, `Body` and `Output` and draw everything yourself. Still mount `Beside` and `Extras` when given. The protected states below stay with the host.

### `message`: what a person wrote

|           |                                                                                                                                                                         |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `conversationId`, `id` (text), `text`, `at`, `author`, `mine`, `attached`, `from`, `time`, `color`, `initials`, `picture`, `label`, `via`, `skill`, `multiline`, `part` |
| `actions` | `open()`, `file(path)`, `widget(id)`, for one that the text names                                                                                                       |
| `parts`   | `Header`, `Body`, or the pieces of `Body`: `Skill`, `Words`, `Files`                                                                                                    |

Render `Body`, or `Files`, when `attached` is true: the files show only there. Only a message that a person wrote reaches a view of yours. What a schedule, a webhook or an agent sent stays in the built-in one.

The words of a message are a [point](points.md) of `pocket-transcript`: `pocket-transcript.text`. It gets a run of `text`, without quotes and code, and `actions`:

```js
pocket.contribute?.("pocket-transcript.text", {
    id: "loud",
    title: "Loud words",
    component: ({ text }) => text.toUpperCase(),
});
```

### `turn`: what Pi wrote

|           |                                                                                                                                                                                           |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `conversationId`, `key`, `id`, `text`, `at`, `streaming`, `latest`, `end`, `blocks` (`{ key, text, growing }`), `items`, `reactions` (`{ emoji, count, mine, label }`), `picking`, `part` |
| `actions` | `open()`, `react(emoji)`                                                                                                                                                                  |
| `parts`   | `Text`, `Actions`, or `parts[id]` for each id in `items`                                                                                                                                  |

It draws for each answer in the transcript, and again as one streams. Keep it light. `items` lists the actions under a finished answer, in the person's order. A failure or a stop, with its buttons, shows under any view.

### `activity`: Pi's work between answers

|           |                                                                                                                                                                       |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `conversationId`, `key`, `summary`, `open`, `live`, `thinking`, `count`, `failed`, `start`, `end`, `steps`, `items`, `hidden`, `opening`, `symbol`, `changes`, `part` |
| `actions` | `toggle()`, `open(stepId)`, `earlier()`                                                                                                                               |
| `parts`   | `Header`, `Skills`, `Lessons`, `Timeline`, `Summary`, `Badge`, and `parts[name]` for each of `items`                                                                  |

One view draws one group of steps, also in earlier history. Use the group's own `open` state and `toggle()` rather than keeping another copy. `Timeline` draws the real steps when open. Keep it in the view so that `open(step.id)` can open a tool's own details. The action ignores unknown, ambiguous or missing ids. Find and citations open the built-in group; fold it to go back. Groups with pending reviews, unresolved lessons, decisions or interrupted work keep the built-in view.

`summary` uses the app's own vocabulary. `count` includes earlier steps in the group; `steps` covers the current window of its timeline. `failed` counts failed calls. `thinking` is true while Pi is writing a thought. `start` and `end` are times in milliseconds since the epoch, or null when unknown. `end` is null while live.

Each step has a text `key`, `kind` (`tool` or `thinking`), `state` (`running`, `done` or `error`), and `label`. `id` is the tool call's text id, or null. `tool` is a recognized built-in name. `subject` is the kind of thing the summary counts, such as `file`, not a file name. Both are null for thoughts and unknown tools. The model gives no thought text, commands, arguments, paths or output. Do not parse the summary or infer test results from a failed command.

To arrange the steps yourself, draw `parts[name]` for each of `items`, with `key`, in place of `Timeline`. Each one is the app's whole step: its line, input, output, links and controls. `items` is empty while the group is folded. `hidden` counts older steps, which `earlier()` shows. `parts.Summary` has the words of the built-in line, which can quote a path or an extension; `summary` never does. The built-in group is the `activity` view of `pocket-transcript`, and it uses only this.

For an open group, `steps[index]` describes `items[index]`. A visible, settled read, write or edit can have `step.file`. Group by `file.key` within this window. Draw `parts[file.label]` once per group for its file name. These are opaque names, not paths or persistent ids. Two different files named `index.js` have different keys. See [the file shelf](../examples/by-file.js) and its [entry](../examples/by-file.ts).

For example, show only the failures next to the summary. A tap opens the real step:

```javascript
pocket.contribute("activity", {
    id: "checks",
    title: "Failed steps first",
    component({ model, actions, parts }) {
        const { html } = pocket;
        return html`
            <button aria-expanded=${model.open} onClick=${actions.toggle}>${model.summary}</button>
            ${model.steps
                .filter((step) => step.id && step.state === "error")
                .map(
                    (step) => html`
                        <button key=${step.key} onClick=${() => actions.open(step.id)}>
                            ${step.label} failed
                        </button>
                    `,
                )}
            <${parts.Skills} />
            <${parts.Lessons} />
            <${parts.Timeline} />
        `;
    },
});
```

#### Individual steps

Use `pocket.contribute` with one of the following points. Each gets `{ pocket, slot, model, actions, parts, BuiltIn }`. Draw `BuiltIn` once, **or** combine the available zero-prop parts. A missing part has no display here. Never call a part as a function or keep its output. An action stays with its mounted target. The same contract works in earlier history. The app keeps reviews, answers, lesson decisions, stopped and interrupted calls, partial entries and calls still receiving arguments. Without [transcript access](#reading-a-transcript) the individual step model has no input, result, path, URL, answer or thinking text.

**`pocket-transcript.tool`** ([`TranscriptTool`](reference/pocket.md#transcripttool)). See [key choice and Undo](points.md#tool-cards). The model has `conversationId`, call `id`, `tool`, `state` (`running`, `done`, `error`), `open`, `opening`, `compact`, `tone` and `changes` (added and removed line counts, or null). `actions.toggle()` changes disclosure; `actions.open()` opens this call. `part` is null for a full card. The installed renderer also gets `"Header"` or `"Body"` when a replacement reuses just that part.

- Unless `compact` (the group already names a single edit), draw `Header` or compose a line with `Label`, `Subject`, optional `Outcome` and `Beside`. Give the person a way to toggle it.
- Draw `Extras` when present, even when folded.
- When open, use `Body`, `Raw` (the app's input and output), or individual mounts. Toolbar: `OpenFile`, `CopyInput`, `CopyOutput`. Input: `Command`, `Arguments`, `Note`, `Content`, `Edits`. Results: `Diff`, `Images`, `Calls`, `Sources`, `Output`, `Load`. A [tool's own result](tool-calls.md) can supply `Result` instead. Include `Output` when given. A replacement cannot remove the separate **Show input and output** control.

**`pocket-transcript.thought`** ([`TranscriptThought`](reference/pocket.md#transcriptthought)). The model has `conversationId`, `label`, `streaming`, `open`, `opening` and `part`. For `"Step"`, draw `Label` with a button for `actions.toggle()`. For `"Live"` and `"Lone"` the app already owns the disclosure. Mount `Words` when given. With Show thinking off or a redacted thought, this point does not run.

**`pocket-transcript.step-extra`** ([`TranscriptExtra`](reference/pocket.md#transcriptextra)). A list contribution can filter with `key` as for a card or omit it. It gets `conversationId`, `id`, `tool`, `state` and `open`. To draw only when a particular part exists, give `data: { needs: "Agent" }` for the child link beside the line, `"Images"` for images below, `"Artifact"` for the title and optional `Preview`, or `"Run"` for an authorized run link (`model.start` distinguishes a new run). Artifact and run links have `actions.open()`. `data: { panel: "my-panel" }` instead gives `actions.open()` and an optional `Address` mount only to the module that installs both this tool and an available, closed panel in Places. See the [Browser example](../../src/server/extensions/browser/index.js).

A field in a step extra loses its text with each new version of the module, unless you [keep a draft](browser-modules.md#a-draft-in-a-step).

For an **Open file** button even on a folded tool card, ask for `"File"`. It is offered on visible, successful `edit` and `write` steps in the active transcript, not on a partial or protected step, in older archived history, or for a viewer or session-only invite. Only a real press here works, while this step and module version still show. The app sends the exact target to the chosen [Files action](points.md#replace-the-files-actions). Your step gets no path or file contents. Do not infer a path from a label.

```js
pocket.contribute("pocket-transcript.step-extra", {
    id: "edited-file",
    title: "Open the edited file",
    key: ["edit", "write"],
    data: { needs: "File" },
    component: ({ actions }) => pocket.html`
        <button type="button" class="button" onClick=${actions.open}>Open file</button>
    `,
});
```

### `composer`: the message box

|           |                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `conversationId`, `busy`, `filled`, `sending`, `narrow`, `model`, `thinking`                                                          |
| `actions` | `focus()`, `insert(text)`, `chooseModel()`                                                                                            |
| `parts`   | `Editor` (required) with `Footer`; or with `Delivery` (required then) and any of `Items`, `More`, `Model`, `Attach`, `Plan`, `Places` |

`Items` has the single controls in it: use `Items`, or `Model`, `Attach`, `Plan`, and `Places`. A `composer` layout cannot read the draft or send it. To change the input itself, [replace the editor](#replace-the-editor).

```javascript
component: ({ actions, parts }) => html`<${parts.Editor} />
    <button class="button small" onClick=${() => actions.insert("Review this: ")}>Review</button>
    <${parts.Model} />
    <${parts.Delivery} />`,
```

#### Draw the whole frame

The installed `pocket-composer` module uses `pocket.contribute("composer", { data: { frame: true }, … })`. This is an opt-in, not another choice: without `frame: true`, a view still gets the automatic frame and the 3 actions above. In TypeScript use [`ComposerFrame`](reference/pocket.md#composerframe) as the first type argument of `contribute`.

```js
pocket.contribute("composer", {
    id: "writing",
    title: "Tools above the text",
    data: { frame: true },
    component({ model, parts, BuiltIn }) {
        // Give back the ordinary frame for suggestions, quotes and a running turn.
        if (model.options || model.quoting || model.busy || model.sending || model.released) {
            return html`<${BuiltIn} />`;
        }

        return html`<div class="composer-edit">
            <${parts.Hints} />
            <div class=${model.filled ? "composer filled" : "composer"} data-part="message-box">
                <${parts.Footer} />
                <${parts.Editor} />
            </div>
        </div>`;
    },
});
```

Keep `.composer-edit` around the frame and `.composer` around the real editor for sizing, focus and file drops. Render `Hints`, `Editor`, and one delivery path: `Footer`, `Delivery`, or `Mic` and `Send` plus `Mode` and `Stop` while busy. The app checks that none are duplicated. `BuiltIn` is the whole installed frame, not just its inside.

- When `model.options` is not null, draw `parts.Options` in a listbox named `composer-options`. The facts are `kind` (history, mention, slash), `count` and `pick` (the zero-based index). Bind `actions.dismiss` to its cancel event. The buttons, selection and keyboard stay together. The model never contains a query, file path or result text.
- `width` is the content width in pixels. Other display facts are `mode`, `released`, `reserve` (the height to keep briefly after a send, or null), `quoteStyle`, `quoting`, `resting`, `shortModel`, `unavailable`, `listening`, `canDictate`, `places` (labels) and `news`. `actions.places()` opens the visible Places control's sheet.
- `items` gives the toolbar ids in saved order. Draw `parts[id]` or its named equivalent once. `foldable` describes the ones that also work in More actions: `id`, `name`, `fold` (1 first, 2 if tighter), `on` and `badge`. A tap on More calls `actions.more(ids)`. Call `actions.overflow(ids)` after the list changes to update an open sheet. The id `core:dictate` is also available when `canDictate`. The real sheet checks each action when tapped.

To replace just the model button, contribute to `pocket-composer.model`. It gets `model` (the fields `model`, `shortModel`, `thinking` and `unavailable`) and `actions.chooseModel()`. If the installed frame is off or fails, a simpler message box still lets you write, attach, send and stop.

#### Replace the editor

`core:composer-editor` replaces the **actual field** inside `parts.Editor`, independently of the layout. The web module supplies the editing engine; Pocket keeps one draft, the suggestion list, chips, delivery, Stop, approvals and recovery. See the working [Checklist entry](../examples/outline.ts), [editor](../examples/outline/index.js) and [style](../examples/outline/style.css). It uses a plain-text `contenteditable`, not a hidden textarea. Mark a line **Task**, press Enter to continue the checklist, or Ctrl/⌘+Enter to submit.

1. Tell the owner this module can read and edit unsent words, quotes and file names in writable sessions. Use `web.client("outline", { access: "owner", editor: true })`. Like other browser modules it runs as trusted code in the page. Do not log, persist or forward drafts.
2. Use `pocket.contribute("core:composer-editor", { id, title, component })`. The person must choose it in **Appearance → Layout → Message editor** on this client. Enabling the module or restoring a choice alone does not grant access. A session invitation, PiP, native Desktop and clients without this point keep their usual field.
3. Draw one stable, labelled textbox with `data-composer-input`, or `BuiltIn`. Use a textarea or a focusable `role="textbox"` with `aria-multiline="true"`. Include `aria-label` or `aria-labelledby`. For `model.option`, set `aria-controls="composer-options"` and `aria-activedescendant` to that id. Keep a phone field at least 16px, scroll the caret into view and leave room for the keyboard.

[`ComposerEditor`](reference/pocket.md#composereditor) gives `model` and `actions` for this mount, person and session only:

- Paint `model.text`. It includes inline quotes and the visible placeholders for long pastes, not a second copy of their contents. Report every change immediately with `actions.edit(text, start, end, direction)` (up to 1,000,000 UTF-16 units), including interim input. `actions.select(start, end, direction)` moves or reports a selection. Offsets start at 0; `direction` is `forward`, `backward` or `none`. An omitted end means a caret. `actions.focus()` focuses the textbox. Reflect host edits and selection changes too. Never rebuild the field on each input or reset selection while `model.composing`. Keep your engine's Undo.
- `model.focused`, `placeholder`, `touch`, `busy`, `mode`, `sending`, `canSubmit` and `sendLabel` describe the live controls. Make the field read-only while `sending`. `actions.attach()` opens the picker. Use `actions.remove(key)` or `retry(key)` for `model.attachments` (`key`, `name`, `size`, `state`). The host still handles drops, files on the clipboard, and upload errors.
- `model.strips` contains separate quote objects (`text`); pass a current object to `actions.removeQuote(strip)`. Inline quotes stay in the draft. `model.queue` lists waiting items in order, each with `mode` (`steer`, `followUp`, `note` or `report`) and `mine`. No queued text, sender, paths or submission ids are exposed. The host queue still draws the messages and holds their actions.
- When busy, draw a button outside the textbox for each desired mode: `data-composer-mode="followUp"` with `onClick=${(event) => actions.setMode("followUp", event)}` selects Queue. The other modes are `steer` and `interrupt`. Use `data-composer-stop` with `onClick=${actions.stop}` and disable it unless `model.canStop`. Each action checks the actual button, press, current session and permissions. Stop uses the same host request as the protected Stop control. The editor cannot answer approvals.
- Let unhandled keys, paste, beforeinput, focus and composition events bubble. Events from lines and spans inside the field count, not those from nested controls or non-editable islands. Prevent the default for keys your editor takes. Pocket handles mentions, slash commands, history, shortcuts, and desktop Enter. To submit explicitly, pass the real keydown to `actions.submit(event)` before preventing its default, or use a `button` with `data-composer-submit` and `onClick=${actions.submit}`. Use `model.sendLabel` for the label: this can be a command. The action takes **no message or destination**. Only a current Enter (Ctrl/⌘ required on touch) or a click on that button works, once, outside composition. Suggestions can consume Enter. Steer, Queue, Interrupt, command handling, permissions and retries are the same as with the built-in field.
- A connection loss keeps the mounted editor, selection and Undo. Keep accepting local edits. Until the server authorizes this session again, `model.online`, `canSubmit` and `canStop` are false, `queue` is empty, and delivery and uploads wait for a new user action. A new editor cannot mount on a cached session alone.
- Choosing **Built-in**, disabling the module or a failed render restores the ordinary editor with the same draft. History search and recall use the ordinary field. Do not retain actions across visits. Uploaded files and text survive a reload; unfinished uploads and the engine's own Undo stack do not.

### `pip`: inside PiP's panel

|           |                                                                                                                                                                                                                            |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `conversationId`, `ready`, `busy`, `compacting`, `state`, `status`, `model`, `hasModel`, `thinking`, `context`, `user`, `narrow`, `asking`, `empty`, `rows` ([`PipRow`](reference/pocket.md#piprow)), `suggestions`, `can` |
| `actions` | `close()`, `expand()`, `chooseModel()`, `compact()`, `fresh()`, `suggest(id)`, `withdraw(rowKey)`                                                                                                                          |
| `parts`   | `Box`, `Question`, and `parts[row.files]` for what went with a message                                                                                                                                                     |

Only the owner has a PiP. The app keeps the window: its size, focus, Back, and the sheet that it is on a phone. `Box` and `Question` are required. `Box` has the draft, its files, dictation, Send, Stop, and the approval that waits. `Question` asks before a fresh start, and shows only then. A `report` row's `data` came from outside: draw it as plain text.

`pip` leaves the message box's own layout and the mark in the corner to 2 more points, [`core:pip-box` and `core:pip-mark`](points.md#pip). A module that the person chose for `pip` draws those too when it contributes to them.

### `assistant`: the voice screen

|           |                                                                                                                                                                                                                                                          |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `phase`, `state`, `leaving`, `reading`, `listening` (`tap`, `hold`, or null), `turn`, `question` (`{ settled, interim }`), `answer`, `streaming`, `activity`, `did`, `stopped`, `notice`, `error`, `approval`, `conversationId`, `keys`, `levels`, `can` |
| `actions` | `close()`, `openPip()`, `replay()`                                                                                                                                                                                                                       |
| `parts`   | `Close`, `Setup`, `Retry`, `Approval`, `Mic`, `Stop`                                                                                                                                                                                                     |

Draw all 6 parts in every phase. Each one shows only when there is something to do with it. The app keeps the microphone, its gestures, the shortcut, and sending: a view can neither start listening nor hear. `model.levels` has only numbers for a drawing: `read()` gives `{ voice, speech }` from 0 to 1, and `subscribe(run)` tells of a change. A press on `Mic` goes on when another view takes over.

### `work`: the bar over the message box

What this session's linked sessions and subagents do now. It shows while one runs or needs a person, or while a spend limit holds reports back.

|           |                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `open`, `steer`, `owner`, `held`, `spend`, `items` ([`WorkItem`](reference/pocket.md#workitem)), `asking` (`key`, `closing`) |
| `actions` | `toggle()`, `open(key)`, `card(key)`, `stop(key)`, `dismiss(key)`, `board()`, `raise()`, `clear()`                           |
| `parts`   | `Question`; for an item with `call`, `parts["call:" + key]` (the call) and `parts["answer:" + key]` (Deny and Allow)         |

### `links`: a session's lead and linked sessions

|           |                                                                                                                                              |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `conversationId`, `lead` (`id`, `title`, `unread`) or null, `linked` (how many; null for none, 0 when all are archived), `waiting`, `failed` |
| `actions` | `lead()`, `browse(event)`                                                                                                                    |

### `running`: the Running now board

|           |                                                                                                                                                                                                                                                                                                    |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `phone`, `active`, `steer`, `loaded`, `problem`, `error`, `answeredAt`, `offset`, `summary`, `tasks`, `rows` ([`RunningRow`](reference/pocket.md#runningrow)), `schedules` ([`RunningSchedule`](reference/pocket.md#runningschedule)), `asking` (`kind`, `session`, `task`, `schedule`, `closing`) |
| `actions` | `close()`, `refresh()`, `open(id)`, `review(id, event)`, `card(id)`, `log(id, taskId)`, `stop(id)`, `stopTask(id, taskId)`, `pause(key)`, `remove(key)`                                                                                                                                            |
| `parts`   | `Question`                                                                                                                                                                                                                                                                                         |

### `subagents`: the subagents board

|           |                                                                                                                                                                         |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`   | `phone`, `active`, `steer`, `loaded`, `focus`, `sessions` (`id`, `title`, `color`, `counts`, and `agents`, each a [`SubagentFacts`](reference/pocket.md#subagentfacts)) |
| `actions` | `close()`, `open(id)`, `openSession(id)`, `stop(id)`, `dismiss(id)`                                                                                                     |

### `peeks`: other sessions beside the open one

`model.form` says where the tiles are: a `column` on a wide window, or a `strip` under the top bar.

|           |                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------- |
| `model`   | `form`, `steer`, `hideKey`, `tiles` ([`PeekFacts`](reference/pocket.md#peekfacts))                    |
| `actions` | `open(id)`, `seen(id)`, `board(id)`, `hide()`                                                         |
| `parts`   | for a tile with `call`, `parts["call:" + id]` (the call) and `parts["answer:" + id]` (Deny and Allow) |

#### What stays the app's in these five

- **The question before a stop.** `stop`, `stopTask` and `remove` ask first. Draw `parts.Question` at the place that `asking` names. If you draw it nowhere, the app shows it under your view.
- **The answer to a call.** Allow works only while the whole call can be read in the same `data-peek` element. Otherwise the button opens the call's card.
- **Live words.** Put `data-peek=${id}` on each tile or row. Only those on the screen get new words. For a subagent, add `data-peek-kind="agent"`.
- **The way out.** Back and Esc close a board, whoever draws it.

A row or tile can change alone. `pocket-running.row` gets `row`, `pocket-running.work-row` gets `item`, and `pocket-peeks.tile` gets `tile`, each with the view's `actions` and the `parts` for that row:

```javascript
pocket.contribute("pocket-peeks.tile", {
    id: "one-line",
    title: "One line for each session",
    component: ({ tile, steer, actions, parts }) =>
        html`<div data-peek=${tile.id}>
            <button onClick=${() => actions.open(tile.id)}>${tile.title}: ${tile.status}</button>
            ${tile.call && html`<${parts.Call} />`}
            ${tile.call && steer && html`<${parts.Answer} />`}
        </div>`,
});
```

Pi Pocket's own are 2 modules, `pocket-running` and `pocket-peeks`. When one is off or fails, a plain list still shows the same work, with the ways to open, answer and stop it.

## A complete example

[atlas.ts](../examples/atlas.ts) puts projects first in 3 views: the [workspace, the session list, and home](../examples/atlas/index.js). They share one person's preferences, and work alone too. The workspace adds its top bar button in an effect, only while the button does something, and removes it in the effect's cleanup. What they show comes from [projects.js](../examples/atlas/projects.js), which draws nothing, so a test can call it.

## See also

- [Changing the app with Pi](customize.md): how to make one, show it in the open app, and undo it.
- [The reference](reference/pocket.md#contribute).

# Replace a screen on Web

Use the screen Pocket already opens. A **controller** is a view with a model and delegated actions, not a copy of a screen's internal code. It can choose its own order, matching, input, navigation and rows. It need not draw `BuiltIn` or the original controls. The host still owns the frame, focus boundaries, back, close, access checks and recovery.

## Choose a contract

Run `node docs/extensions/discover.mjs 'model picker'` from the package. Read **`replacement`**, including its schema, actions, optional `parts`, and `protected` list. The top-level fields still describe the older drawing and layers. In TypeScript use `ScreenReplacements["model"]` from `pi-pocket` or let `pocket.contribute` infer the props. A module's own published contract is separate: see [`pocket.screen`](reference/pocket.md#screen).

1. Use the existing target. In the typed server entry declare the exact scope, for example `web.client("chooser.js", { access: "owner", screens: true })`. Use literal options. The server reviews this independently of `transcript` and `editor`, including npm updates. No permissions are implied between the three.
2. In the API 2 browser entry use `contract: 2` for an ordinary host replacement. Do **not** put that option on a matching rule, an older view, a layer, the Files point or a review navigator. Old clients can still use a separately registered original view. Do not assume a new target or version will be present.
3. The person must select the specific drawing in **Appearance → Layout** in this browser. The disclosure explains what the drawing can read. Merely enabling a module, importing a saved layout, applying a preset or invoking Undo cannot supply that choice. An unreviewed or unavailable drawing does not get its data. A session invitation cannot opt in. Use **Reset view** to return to the host. A module that throws, goes away or loses its selection does not take the host's controls with it.

```js
export const pocketApi = 2;
export default function setup({ contribute, h }) {
    contribute("screen:core:sheet:model", {
        id: "by-provider",
        title: "Models by provider",
        contract: 2,
        component({ model, actions }) {
            const models = [...model.models].sort(
                (a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name),
            );

            return h(
                "div",
                null,
                h("input", {
                    type: "search",
                    "aria-label": "Find a model",
                    value: model.query,
                    onInput: (event) => actions.input(event.currentTarget.value),
                }),
                models.map((row) =>
                    h(
                        "button",
                        {
                            key: row.id,
                            type: "button",
                            disabled: !row.usable || model.busy,
                            onClick: () => actions.choose(row.id),
                        },
                        `${row.provider} · ${row.name}`,
                    ),
                ),
            );
        },
    });
}
```

Treat models as read-only snapshots. An id names a row of that list, not a file path or a persistent handle. A button can invoke one action during a real click in the live view. `input(value)` is different: call it during the input event with the actual string entered in this drawing. It does not grant a press. Do not cache actions for later or pass DOM events. The host validates the current instance, person, session and available rows. For local filtering not tied to the host's search use `useState`. Where a row has a separate layer, an independent row drawing can mount `parts["beside:" + id]` when present. Layers still receive only their declared projection, not the extra text.

## Controller inventory

Use `screen:core:sheet:<id>` unless noted. These are **additional** capabilities; for the inherited actions and older required parts see the [screen table](ui-points.md#wrap-or-rearrange). The installed discovery output and `types/pocket.d.ts` give exact field names and argument types.

| Target or ids                                          | What an independent drawing can do                                                                                                                 | What stays with the host                                                                                                              |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `screen:core:panel:launcher`                           | Rank `commands` before Pocket's match and cap, read `query` and filtered `results`, call `command`, `choose`, `clear` or `filter`                  | Search field, key routing, history, unlisted commands, management and effects. Enter first focuses a visible choice.                  |
| `find`                                                 | Supply input, matching switch controls and a snippet list; jump by result id                                                                       | Search lifetime, loading and scrolling to real messages. The [matching rule](points.md#change-how-find-matches) is a separate choice. |
| `folder`                                               | Draw a location trail, places, favorites and directory list; select, enter, go up or open                                                          | Path editing, target, worktree checks and errors.                                                                                     |
| `model`, `models`, `usage`                             | Search and filter models, choose a level and favorite, open an engine's setup card, expand usage or refresh                                        | Access, provider credentials, installation, removal and Lancet Guard.                                                                 |
| `appearance`, `notifications`, `shortcuts`             | Build preference controls from listed options, choose colors/looks, change notification kinds, test, filter individual command parts or reset keys | Reset, subscription, permission prompts, key recording and conflicts.                                                                 |
| `menu`, `places`, `session`, `composer-more`           | Build a destination list, regroup place controls or run the visible rows                                                                           | Sign out, restart, authorization and confirmation. No draft.                                                                          |
| `branch`, `workspaces`, `workspace-start`, `workspace` | Choose named rows, edit workspace name and folder membership, browse or move                                                                       | Save/delete checks, warnings and conflicts.                                                                                           |
| `pi-sessions`, `pi-session`, `share`                   | Search prior sessions, inspect summary data, open a prior continuation or pick a destination for an incoming draft                                 | History text, import and warnings, shared content, access and sending.                                                                |
| `rename`, `instructions`, `compact`                    | Supply a text field and a save button with the host's busy and validity state                                                                      | Access and submission checks. New context is a separate destructive flow.                                                             |

**Files** is a module. Choose `pocket-files.picker` with the same disclosure. No `contract` option. This is a list inside the Files panel, not the `folder` sheet, file viewer or file-action point. It supplies `model.items` (id, name, folder, open, current, changed), `query`, `depth` and `conversationId`. Call `actions.choose(item.id)` to expand a folder or open a result; mount `parts["children:" + item.id]` for expanded subtrees. Each level or search owns a separate list. The module resolves the actual path. No arbitrary path, file contents or tree context passes through this point.

**Other bodies** use existing contracts. The artifact lists, widgets, plans, account menu and automation lists have [child points](ui-points.md#smaller-points). The message menu exposes real row actions, not editable message contents. The viewer keeps the sandboxed page and bar; images keep the host image. Worktree removal, source edits, new context and private chat still require host parts or a whole built-in body. A module dialog with only `BuiltIn` is still a wrapper unless its author [publishes more](points.md#existing-screens). Discovery lists that distinction instead of assuming every module exports a controller.

## Change the organization of reviews

Use `screen:core:panel:review` for **two independent choices**. Neither is a replacement approval card.

- A **data-only** contribution sets `data: { layout: { default: { frame: "rail", navigation: "index" }, approval: { actions: "stack" } } }`. No `screens` access is needed for the rule alone. The app accepts only `frame` (`plain`, `inset`, `rail`), `density` (`normal`, `roomy`), `actions` (`row`, `stack`) and `navigation` (`plain`, `index`). A flow overrides `default`: `account`, `signin`, `approval`, `spend`, `recovery`, `sharing`, `extensions`, `destructive`. No HTML, text, colors, selectors, destinations, event handlers or hide options. Invalid rules are refused, not partially applied. Where a flow has sections, `index` adds host jump buttons. Reset the review layout in its frame or Layout.
- A **navigator component** requires `screens: true` and the local choice. It gets `model.flow` and `model.entries` with `id`, `position`, `label`, `group`, `detail` and `current`. Filter, search, group, sort or sequence them. `actions.visit(id)` opens the corresponding real extension detail or navigates to one of the fixed sections. `actions.close()` returns from that directory, not a decision. There is no grant, toggle, approval, dismissal of an approval, password reader, recovery or spending action. Extension management offers directory metadata; approval, sharing, people, provider and spend indexes use host section labels, not the facts under those labels. Protected controls remain independent, including when a navigator fails or returns no entries.

The host supplies the signed-in identity, original warning and target, trust, Stop, actual affirmative and negative controls, sensitive inputs, reset and Escape. On the signed-out page no extension runs. A person can explicitly copy the selected frame, spacing and button arrangement to this tab's sign-in page from the review layout choice. The page revalidates those tokens and has its own reset. Browser-native confirmations, OS permission prompts and account secrets are not extension UI. The API guards what Pocket hands to a drawing; this **does not sandbox installed JavaScript** in the same page or server. Only install trusted code.

## Try a complete alternative

Use the API 2 [server entry](../examples/control-room.ts) and [browser entry](../examples/control-room.js) together as an owner drop-in. Enable **Control Room**. In Layout select **Fuzzy destinations** for the launcher, **Version table** for artifacts, **Spacious review** for the review layout and **Review by topic** for navigation. Try `>nwsess` in the launcher, open a version from the table, then open Extensions. Disable the module with a view open: the ordinary launcher and artifact list return. The browser scenario in `test/replacements-ui.test.ts` also exercises a malformed rule, a synthetic approval attempt and a secret prompt.

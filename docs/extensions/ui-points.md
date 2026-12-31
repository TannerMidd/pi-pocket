# UI extension points

Find the smallest part of the web app that does the job. Use its **target** exactly as written in [`pocket.contribute(target, spec)`](reference/pocket.md#contribute).

- **Add** a [button, menu item or page](#add-a-control-or-page), a [list entry](#smaller-points), or a [layer beside a screen](#existing-screens). These can coexist with another author's view.
- **Wrap** a [main view](#main-views), a [smaller slot](#smaller-points) or an [existing screen](#existing-screens) by drawing `BuiltIn` once. **Replace** it only where the contract permits. Draw the required `parts` once each instead of `BuiltIn`. Use the supplied `actions`, not another module's routes.
- **Change an action** without drawing a view: look for `run` below, or the [three screen rules](#change-what-a-screen-does).

For example, `pocket-composer.model` changes the **button**. `screen:core:sheet:model` changes the **picker** it opens. Neither can change provider sign-in.

This index covers shipped targets, not which modules run in a tab. In the installed Pi Pocket folder, [check discovery](customize.md#find-the-owner-first) by title, module or target:

```sh
node docs/extensions/discover.mjs "Model picker"
```

Omit the search for all declarations. Follow `source` for the implementation. For a screen, check `required`, `actions`, `layers` and `protected`. A module must register its point or screen on this client. A name in [`PointMap`](reference/pocket.md#pointmap) gives editor types, not access. Other modules can [publish their own points](points.md#define-a-point).

## Main views

Each is a `slot`: one view at a time. Choose it in **Appearance → Layout** or [apply the drop-in with Pi](customize.md#3-show-it-in-the-app). Turning a module on by itself does not choose a view. Choices start in this browser. To follow a layout on several devices, use [Saved layouts](views.md#saved-layouts).

For the whole transcript, choose `conversation`. For a person's words use `message`, for Pi's answer `turn`, and for the steps between answers `activity`. To change only a [tool card](points.md#tool-cards), leave all four alone.

Read the [view rules](views.md#rules), then follow the link for the target's [`ViewMap`](reference/pocket.md#viewmap) contract. For example, the message box needs the real `Editor` and a delivery path. A missing required part or failed drawing brings back the built-in view.

| Target         | Model, actions and parts                                              |
| -------------- | --------------------------------------------------------------------- |
| `workspace`    | [Workspace](views.md#workspace-the-whole-window)                      |
| `navigation`   | [Navigation](views.md#navigation-the-rail-and-a-phones-bottom-bar)    |
| `sessions`     | [Session list](views.md#sessions-the-session-list)                    |
| `home`         | [Home](views.md#home-no-session-open)                                 |
| `topbar`       | [Top bar](views.md#topbar-over-a-session)                             |
| `conversation` | [Conversation](views.md#conversation-the-transcript)                  |
| `message`      | [Messages](views.md#message-what-a-person-wrote)                      |
| `turn`         | [Turns](views.md#turn-what-pi-wrote)                                  |
| `activity`     | [Activity groups](views.md#activity-pis-work-between-answers)         |
| `composer`     | [Message box](views.md#composer-the-message-box)                      |
| `pip`          | [PiP](views.md#pip-inside-pips-panel)                                 |
| `assistant`    | [Assistant mode](views.md#assistant-the-voice-screen)                 |
| `work`         | [Work bar](views.md#work-the-bar-over-the-message-box)                |
| `links`        | [Linked sessions](views.md#links-a-sessions-lead-and-linked-sessions) |
| `running`      | [Running now](views.md#running-the-running-now-board)                 |
| `subagents`    | [Subagents board](views.md#subagents-the-subagents-board)             |
| `peeks`        | [Peek tiles](views.md#peeks-other-sessions-beside-the-open-one)       |

## Smaller points

A `core:` point belongs to the app. A `<module>.<point>` needs that module and a view that draws the point. Follow the contract for the props, keys and required parts.

- **`slot`**: [Apply](points.md#define-a-point) selects a component. Reset a selected child in Layout. **`run`**: an action slot takes a handler instead of a component. Navigation menus and the two [Files actions](points.md#replace-the-files-actions) also have their own Layout choices.
- **With another view**: contribute from the same module as that view. “Only with” has no independent choice. For PiP's box and mark a separate choice wins.
- **`list`**: add alongside the other entries as soon as the module runs. For example, `pocket-sessions.row` adds to each row; `pocket-sessions.rows` replaces the list body. `pocket-files.action` takes a component or `run`.
- **`keyed`**: one per `key`. Apply chooses [tool cards](points.md#tool-cards) by tool name. The person chooses a [file viewer](file-viewers.md) over the file, by extension.

### Navigation and sessions

| Target                   | Contract                                                         | Offer                       |
| ------------------------ | ---------------------------------------------------------------- | --------------------------- |
| `core:layout`            | [Saved layouts](views.md#saved-layouts)                          | `list` (data only)          |
| `core:navigation-menu`   | [Navigation menus](points.md#navigation-menus)                   | `slot`                      |
| `pocket-workspace.pane`  | [Workspace session pane](views.md#arrange-a-window-yourself)     | `slot`                      |
| `pocket-home.welcome`    | [Welcome](views.md#home-no-session-open)                         | `slot`                      |
| `core:session-index`     | [Session index](points.md#the-session-lists-points)              | `slot` only with `sessions` |
| `pocket-sessions.header` | [Session list: name and New](points.md#the-session-lists-points) | `slot`                      |
| `pocket-sessions.search` | [Session list: search](points.md#the-session-lists-points)       | `slot`                      |
| `pocket-sessions.tabs`   | [Session list: tabs](points.md#the-session-lists-points)         | `slot`                      |
| `pocket-sessions.rows`   | [Session list: rows](points.md#the-session-lists-points)         | `slot`                      |
| `pocket-sessions.row`    | [Session row](points.md#the-session-lists-points)                | `list`                      |
| `pocket-topbar.title`    | [Session title](views.md#topbar-over-a-session)                  | `slot`                      |
| `pocket-topbar.button`   | [Session button](views.md#topbar-over-a-session)                 | `slot`                      |

### Messages, tools and files

| Target                         | Contract                                                        | Offer                      |
| ------------------------------ | --------------------------------------------------------------- | -------------------------- |
| `core:composer-editor`         | [Message editor](views.md#replace-the-editor)                   | `slot`                     |
| `pocket-composer.model`        | [Model button](views.md#composer-the-message-box)               | `slot`                     |
| `pocket-transcript.text`       | [Words of a message](views.md#message-what-a-person-wrote)      | `slot`                     |
| `core:message`                 | [A message's menu](points.md#a-messages-menu)                   | `list`                     |
| `core:passage`                 | [Passage actions](points.md#pip)                                | `list`                     |
| `pocket-transcript.thought`    | [A thought](views.md#individual-steps)                          | `slot`                     |
| `pocket-transcript.tool`       | [Tool cards](views.md#individual-steps)                         | `keyed`                    |
| `pocket-transcript.step-extra` | [On a tool step](views.md#individual-steps)                     | `list`                     |
| `core:controls`                | [Host control trees](screen-replacements.md#host-control-trees) | `run`, one flow per choice |
| `core:open-file`               | [Open a file](points.md#replace-the-files-actions)              | `run`                      |
| `core:suggest-mentions`        | [Suggest what @ can mean](points.md#replace-the-files-actions)  | `run`                      |
| `pocket-files.viewer`          | [File viewer](points.md#add-to-files)                           | `keyed`                    |
| `pocket-files.action`          | [File action](points.md#add-to-files)                           | `list`                     |

### Work and progress

| Target                    | Contract                                                                         | Offer  |
| ------------------------- | -------------------------------------------------------------------------------- | ------ |
| `pocket-running.work-row` | [Work bar: a worker or subagent](views.md#what-stays-the-apps-in-these-five)     | `slot` |
| `pocket-running.row`      | [Running now: a session](views.md#what-stays-the-apps-in-these-five)             | `slot` |
| `pocket-peeks.tile`       | [Peek tile](views.md#what-stays-the-apps-in-these-five)                          | `slot` |
| `core:plan-bar`           | [Plan mode bar](points.md#plans-checks-summaries-and-lessons)                    | `slot` |
| `core:plan-draft`         | [Plan review](points.md#plans-checks-summaries-and-lessons)                      | `slot` |
| `core:goal-bar`           | [Done when bar](points.md#plans-checks-summaries-and-lessons)                    | `slot` |
| `core:context-summary`    | [Context summary](points.md#plans-checks-summaries-and-lessons)                  | `slot` |
| `core:memory`             | [Memory](points.md#plans-checks-summaries-and-lessons)                           | `slot` |
| `core:roster`             | [Group members](points.md#group-members)                                         | `slot` |
| `core:background`         | [Background commands](points.md#background-commands-schedules-and-watches)       | `slot` |
| `core:background-status`  | [Background status](points.md#background-commands-schedules-and-watches)         | `slot` |
| `core:schedules`          | [Scheduled messages](points.md#background-commands-schedules-and-watches)        | `slot` |
| `core:schedules-status`   | [Scheduled messages status](points.md#background-commands-schedules-and-watches) | `slot` |
| `core:watch-bar`          | [Pull request watch](points.md#background-commands-schedules-and-watches)        | `slot` |
| `core:webhooks`           | [Webhooks and watches](points.md#background-commands-schedules-and-watches)      | `slot` |

### Artifacts, widgets and other pages

| Target                       | Contract                                           | Offer  |
| ---------------------------- | -------------------------------------------------- | ------ |
| `core:artifacts`             | [Artifact lists](points.md#artifacts-and-widgets)  | `slot` |
| `core:artifact-viewer`       | [Artifact viewer](points.md#artifacts-and-widgets) | `slot` |
| `core:artifact-card`         | [Artifact cards](points.md#artifacts-and-widgets)  | `slot` |
| `core:widgets`               | [Widget library](points.md#artifacts-and-widgets)  | `slot` |
| `core:widget-card`           | [Widget cards](points.md#artifacts-and-widgets)    | `slot` |
| `core:widget-panel`          | [Widget controls](points.md#artifacts-and-widgets) | `slot` |
| `agent-board-starter.layout` | [Agent Board layout](points.md#agent-board)        | `slot` |
| `browser.start`              | [Browser start page](points.md#the-browser-screen) | `slot` |

### PiP, Assistant and settings

| Target                 | Contract                                        | Offer                       |
| ---------------------- | ----------------------------------------------- | --------------------------- |
| `core:pip-box`         | [PiP message box](points.md#pip)                | `slot` alone or with `pip`  |
| `core:pip-mark`        | [PiP mark in the corner](points.md#pip)         | `slot` alone or with `pip`  |
| `core:pip-strip`       | [PiP strips](points.md#pip)                     | `list`                      |
| `core:assistant-setup` | [Assistant setup](points.md#pip)                | `slot`                      |
| `core:assistant-home`  | [Assistant home-screen shortcut](points.md#pip) | `run` only with `assistant` |
| `core:settings`        | [Settings rows](points.md#settings-rows)        | `list`                      |

## Existing screens

Use the exact `screen:<module>:<kind>:<id>` below. Choose one [screen view](points.md#existing-screens) in Layout or on Apply. It changes the body where it already opens. All offer `actions.close()`. Use only actions available now, on a press in the current view. The host keeps the frame, Back and recovery.

To **add without taking over**, use [`pocket.layer`](points.md#layers) with `screens: [target]` and `place: "above"` or `"below"` where offered. Each layer is a separate choice per screen in Layout or on Apply. It gets the model and actions, never `BuiltIn` or `parts`. For `place: "row"`, the **Row layer** column names the list in `model`; the layer gets one `row`. Use [`RowName`](points.md#say-which-row) to label a button without reading a private name.

### Replace the controls

For an independent body, read the [controller inventory and working examples](screen-replacements.md). Look for `replacement` in discovery, use `contract: 2` on that **same** target and declare `screens: true` on the client. The person selects the drawing locally. This can replace even the picker input and result list. **Files** has its own `pocket-files.picker` point. A [review layout or navigator](screen-replacements.md#change-the-organization-of-reviews) can reorganize protected flows without receiving credentials or decisions.

### Wrap or rearrange

The following table describes the **original** contracts, not the optional controllers. These screens all take layers above and below. Draw `BuiltIn` **or** the required parts that are present. For `result:<id>`, mount `parts["result:" + id]` for each current result. For sections, use the ids in `model.sections`. See [`CoreScreens`](reference/pocket.md#corescreens) and [`LauncherScreen`](reference/pocket.md#launcherscreen) for the full model and optional parts.

| Target                              | Screen                     | Required parts                                                           | Actions besides `close`                    | Row layer    |
| ----------------------------------- | -------------------------- | ------------------------------------------------------------------------ | ------------------------------------------ | ------------ |
| `screen:core:sheet:appearance`      | Appearance                 | `Layout`                                                                 | `chooseTheme`, `chooseLook`, `setTextSize` | —            |
| `screen:core:sheet:viewer`          | Artifact viewer            | `Bar`, `Page`                                                            | `show`, `reload`                           | —            |
| `screen:core:sheet:branch`          | Branch picker              | `branch:<id>`                                                            | `choose`                                   | `branches`   |
| `screen:core:sheet:compact`         | Compact context            | `Hint`, `Field`, `Buttons`                                               | —                                          | —            |
| `screen:core:sheet:pi-sessions`     | Continue a Pi session      | `Intro`, `Status`, `Search`, `Results`, `Preview`                        | —                                          | —            |
| `screen:core:sheet:find`            | Find in session            | `result:<id>`                                                            | `clear`, `jump`                            | `results`    |
| `screen:core:sheet:folder`          | Folder picker              | `Places`, `Entries`, `Footer`                                            | `open`, `enter`, `up`, `toggleFavorite`    | `entries`    |
| `screen:core:sheet:image`           | Image viewer               | `Image`                                                                  | `open`                                     | —            |
| `screen:core:sheet:instructions`    | Instructions for Pi        | `Hint`, `Field`, `Buttons`                                               | —                                          | —            |
| `screen:core:sheet:shortcuts`       | Keyboard shortcuts         | `group:<id>`                                                             | `resetAll`                                 | —            |
| `screen:core:panel:launcher`        | Launcher                   | `result:<id>`                                                            | `choose`, `clear`                          | `results`    |
| `screen:core:sheet:menu`            | Menu                       | `<group>`                                                                | —                                          | —            |
| `screen:core:sheet:message`         | Message                    | `<section>`                                                              | `run`                                      | `items`      |
| `screen:core:sheet:model`           | Model picker               | `model:<id>`                                                             | `choose`, `toggleFavorite`                 | `models`     |
| `screen:core:sheet:composer-more`   | More actions               | `item:<id>`                                                              | `run`                                      | `items`      |
| `screen:core:sheet:reset`           | New context                | `Hint`, `Field`, `Buttons`                                               | —                                          | —            |
| `screen:core:sheet:workspace-start` | New session in a workspace | `folder:<id>`                                                            | `choose`                                   | `folders`    |
| `screen:core:sheet:notifications`   | Notifications              | `Status`, `Device`, `Kinds`, `Test`                                      | —                                          | —            |
| `screen:core:sheet:pi-session`      | Pi session                 | `Title`, `Facts`, `Status`, `Model`, `Continued`, `Messages`, `Continue` | —                                          | —            |
| `screen:core:sheet:places`          | Places                     | `<place>`, `Menu`                                                        | —                                          | —            |
| `screen:core:sheet:models`          | Pocket Models              | `Assistant`, `Heading`, `Models`                                         | —                                          | —            |
| `screen:core:sheet:rename`          | Rename a session           | `Hint`, `Field`, `Buttons`                                               | —                                          | —            |
| `screen:core:sheet:session`         | Session actions            | `item:<id>`                                                              | `run`                                      | `items`      |
| `screen:core:sheet:share`           | Share to Pi                | `Content`, `Note`, `New`, `Recent`                                       | —                                          | —            |
| `screen:core:sheet:usage`           | Usage                      | `provider:<id>`                                                          | `refresh`                                  | `providers`  |
| `screen:core:sheet:widget-edit`     | Widget source              | `Details`, `Source`, `Note`, `Status`, `Save`                            | —                                          | —            |
| `screen:core:sheet:workspace`       | Workspace                  | `About`, `Name`, `Folders`, `Place`, `Save`, `Delete`                    | —                                          | —            |
| `screen:core:sheet:workspaces`      | Workspaces                 | `workspace:<id>`                                                         | `choose`                                   | `workspaces` |
| `screen:core:sheet:worktree`        | Worktree                   | `Current`, `Released`, `None`, `Settings`                                | —                                          | —            |

### Wrap the body

The default contract here requires `BuiltIn` and offers only `close`. For example, a wrapper can explain **Edit tags** but cannot save tags. Panels with their own frame take no layers.

| Target                                       | Screen                     | Layers           |
| -------------------------------------------- | -------------------------- | ---------------- |
| `screen:agent-board-starter:page:board`      | Agent Board                | `above`, `below` |
| `screen:antigravity:sheet:run`               | Antigravity run            | `above`, `below` |
| `screen:antigravity:sheet:runs`              | Antigravity runs           | `above`, `below` |
| `screen:browser:panel:browser`               | Browser                    | —                |
| `screen:classifier-hub:sheet:classifier-hub` | Classifier Hub             | `above`, `below` |
| `screen:session-cleanup:sheet:cleanup`       | Clean up archived sessions | `above`, `below` |
| `screen:design:panel:design`                 | Design                     | `above`, `below` |
| `screen:session-tags:sheet:edit`             | Edit tags                  | `above`, `below` |
| `screen:pocket-files:sheet:file`             | File                       | `above`, `below` |
| `screen:pocket-files:panel:files`            | Files                      | —                |
| `screen:session-tags:sheet:filter`           | Filter by tag              | `above`, `below` |
| `screen:hush:sheet:setup`                    | Hush                       | `above`, `below` |
| `screen:core:sheet:chat`                     | People                     | `above`, `below` |
| `screen:pippen-voice:sheet:setup`            | Pippen voice               | `above`, `below` |
| `screen:ask-someone:sheet:questions`         | Questions for others       | `above`, `below` |
| `screen:session-cleanup:sheet:remove`        | Remove and clean up        | `above`, `below` |
| `screen:gondolin:sheet:main`                 | Sandbox (Gondolin)         | `above`, `below` |
| `screen:gondolin:sheet:diff`                 | Sandbox diff & export      | `above`, `below` |

**Two versioned contracts** go further than the outer screen listed by discovery. Check [`pocket.screen(target)`](reference/pocket.md#screen) in this tab. With `contract: 1` on a view or `contracts: { [target]: 1 }` on a layer, [Filter by tag and Design](points.md#filter-by-tag-and-design) offer more:

- **Filter by tag:** rearrange the required parts, add a layer beside each tag, or use `toggle` and `clear`.
- **Design:** still wrap `BuiltIn`. Use `setDevice` when available to change the preview size.

### Change what a screen does

Make a separate contribution to the **same target** without a component. Choose or reset it independently of the view in Layout.

- **Find in session**: [`data.match`](points.md#change-how-find-matches) changes matching. Use a different module for the view or a layer.
- **Launcher**: [`data.bindings`](points.md#change-command-destinations) redirects eligible commands for the owner.
- **Session actions**: [`behavior`](points.md#change-what-the-session-menu-does) plans the owner's menu rows and what follows a press.

### What stays with the app

Discovery's `unexposed` entries have no public body. `composable` lists child points to try instead. `host` points to another owner. `protected` gives the reason; `missing` means the host needs a change first. Look for `presentation` on a protected entry. A review can change its organization but not the identity, credential prompt, warning, actual decision, authorization, spending limit or recovery operation. A part such as `Approve` lets you place the real control, not implement it.

## Add a control or page

Call these [browser module](browser-modules.md) methods directly. For example, `pocket.topbar(spec)` adds a button; `pocket.contribute("topbar", spec)` offers a view of the whole bar:

- **Navigation:** [`rail`](reference/pocket.md#rail), [`place`](reference/pocket.md#place), [`menu`](reference/pocket.md#menu), [`launcher`](reference/pocket.md#launcher), [`page`](reference/pocket.md#page), [`sheet`](reference/pocket.md#sheet), [`panel`](reference/pocket.md#panel).
- **Session list:** [`sessionChips`](reference/pocket.md#sessionchips), [`sessionAction`](reference/pocket.md#sessionaction), [`sessionFilter`](reference/pocket.md#sessionfilter), [`sessionSearch`](reference/pocket.md#sessionsearch).
- **Around a conversation:** [`topbar`](reference/pocket.md#topbar), [`status`](reference/pocket.md#status), [`composerButton`](reference/pocket.md#composerbutton), [`mention`](mentions.md), [`replyAction`](reference/pocket.md#replyaction). To move or hide an existing item, check the [layout slots and fixed controls](reference/pocket.md#slots).
- **Keys and voice:** [action shortcuts](action-keys.md), [`composerKey`](reference/pocket.md#composerkey), [`dictation`](reference/pocket.md#dictation), [`speech`](reference/pocket.md#speech).
- **Content:** [`fence`](reference/pocket.md#fence), [`mathInline`](reference/pocket.md#mathinline), [`toolCall`](tool-calls.md#draw-the-result), [`surfaceComponent`](surfaces.md#add-a-component), [`fileViewer`](file-viewers.md), [`entryPresentation`](reference/pocket.md#entrypresentation).

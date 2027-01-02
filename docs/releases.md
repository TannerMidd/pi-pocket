# Releases

Pi Pocket ships a stable release every Friday. Between two Fridays, the next release comes out as betas that people can choose to run.

**Latest beta: [1.0.0-beta.5](https://github.com/TannerMidd/pi-pocket/releases/tag/v1.0.0-beta.5) · Fewer parts. Same power.** Building and running an extension takes fewer ideas and fewer taps. An app on Pi Pocket now uses [8 core ideas](extensions/model.md), where beta 4 had at least 46, and its approval and safety rules stay.

> [!WARNING]
> **Before you update, quit Pi Pocket and copy your whole data folder** (`~/.pi-pocket`, or the folder you gave to `--data`). The update is one-way: [Knots](knots.md) move to new host tables, and 1.0.0-beta.4 may not read the new data.
>
> - **Knots move only after a verified backup.** When Pi Pocket starts and finds none, it makes one beside your data folder. If you updated from the menu, quit and start it again, or run `pi-pocket backup --verify` while it is stopped. Until then, Knots are read-only.
> - **Each drop-in that is on asks you once** at the first beta 5 start. It waits for your tap.
>
> **To go back:** quit Pi Pocket, move the updated data folder aside, put your copy in its place, and install the version that made the copy. Changes made after the copy are not in it.

- **1 shape for a module.** A drop-in, an npm package, a git build and a built-in module each have up to 3 entries (server, browser, agent) and 1 manifest, `pocket.json`. Pi Pocket starts the browser and agent entries that the manifest names.
- **1 card for each change.** 1 or more modules can be 1 **app** that you turn on, update, turn off and undo together, with its look as a choice on the same card. A machine build with no OS network sandbox still takes 2 cards.
- **Live edits within what you approved.** With **Let Pi update this app** on, Pi's edits go live after a trial with no card, and **Undo** takes them back. It is on for local apps and off for npm, gallery and build apps. Wider powers always ask with a card.
- **1 data API.** An extension declares tables in its manifest and uses [`web.data`](extensions/reference/web.md#data). Pi Pocket picks and keeps the storage for each table, and Pi and the browser read only what the manifest declares.
- **Decisions stay in reach.** Approvals, questions and **Stop** are on a Pi Pocket surface of their own. A replacement view cannot hide it: when a view clips or covers it, Pi Pocket draws it on top.
- **Bigger Knots.** Knots are on indexed host tables, with room for 100,000 instead of 10,000. A Knot that no extension screen shows has an inspector.
- **Approval follows the code.** Your approval covers the module's own files and its powers. Code outside the module folder is trusted: extensions run with Pi Pocket's rights and are not sandboxed. [The author's model](extensions/model.md#3-change) has the rule and its limits.
- **After an edit:** a change to a CommonJS file, or to JSON or `.mjs` that a module loads with `require`, needs a restart. A module reads the data files that it writes with `fs` and does not import them.
- **Fixed:** a machine-build update shows its **Undo** notice, and asks for a restart only when a native addon changed. Back after a reload and `@` search during an extension reload work as expected.
- **For extension authors:** start with [Build an app](extensions/build-an-app.md), [the author's model](extensions/model.md) and [`data`](extensions/reference/web.md#data). `pi-pocket/testing` tests a module outside the app. `web.records`, `web.store`, `withDurable`, `web.agentFacet`, `ctx.serviceCall` and `host.loadNativeAddon` still work in beta 5 and are removed in beta 6. Owned stores and machine builds stay off by default on Windows. The extension API version stays at 2.

This beta is for the web app. Pi Pocket Desktop draws its own interface. [Beta updates](#running-betas) are optional. Turning them off does not take you back to an older version.

**Fourth 1.0 beta: [1.0.0-beta.4](https://github.com/TannerMidd/pi-pocket/releases/tag/v1.0.0-beta.4) · Own stores, machine builds, agent facets and Knots.** The web app's **[Mesh Architecture](architecture.md#mesh-architecture)** goes deeper. An extension can keep its own SQLite store, build its dependencies on your machine, run code in each agent session, and share typed objects called [Knots](knots.md). Pi Pocket keeps approvals, Undo and recovery.

> [!WARNING]
> **Back up your data before updating.** Quit Pi Pocket and copy your whole data folder (`~/.pi-pocket`, or the folder you gave to `--data`). This beta adds new stored data, and 1.0.0-beta.3 may not read all of it. To go back, restore the copy and install the older version. Changes made after the copy are not in it.
>
> **Without the copy:** a records collection that uses the wider limits keeps its rows, but 1.0.0-beta.3 does not load its extension. The knot documents (`pocket.knot-catalog`, `pocket.knot-roles` and `pocket.knot-retire`), the store files in `extension-stores/` and the built files in `extensions/.artifacts/` are new: beta 3 does not read them, and an extension that needs them does not get them there. People with `participate` on a place keep `read` there.

- **Owned stores.** An extension can keep its own SQLite store: 256 MiB by default, and at most 2 GiB. Its approval card shows the store, its tables and its quota. Pi Pocket takes a snapshot before each migration, and **Undo** of that change puts the store back, with the writes saved since then lost.
- **Recovery you can see.** After a crash, Pi Pocket finishes or sets aside the store's pending changes with no extension code. The owner can list, retry or discard a set-aside change through `/api/extension-stores/`.
- **Machine builds.** Pi can build an extension from npm or a pinned git commit on your machine. The bundler runs offline and runs no package scripts: in an OS sandbox on macOS, and on Linux with user namespaces; elsewhere with a scrubbed environment only, and the card says so. You approve the lockfile, then the built files. **Undo** works offline, and a prebuilt native addon loads only as the exact file you approved.
- **Agent facets.** An extension can add tools, prompt sections and hooks that run in each agent session. Facets are trusted code you approve: contained, not sandboxed. A facet that hangs or crashes twice in 5 minutes stops for that session.
- **Knots.** Extensions can declare knot types: typed objects with an owner, a place, roles and links. The new `participate` role sits between read and edit, for actions such as comments or votes. With Widgets on, Pi can list and use knots with the lowest role of the people in the session. The app has no knot screen yet: an extension's page shows them. Up to 10,000 knots per server.
- **Wider records.** Queries can join up to 4 collections, and a live query sends only the rows that changed. Collections can have 48 fields and versions, and a save can cover 8 collections.
- **Steadier browser clicks.** The browser tool waits up to 1 second for a moving target to stand still before it clicks, types, hovers or scrolls.
- **Fixed:** a sheet that closes while the browser opens a new address no longer cancels the navigation. The browser tool says when a page loaded a new document before its script finished.
- **On by default.** Wider records, agent facets and Knots are on everywhere. Owned stores and machine builds are on for macOS and Linux, and off by default on Windows. Turn each one off or on in `config.json` (`experimental.depth.recordsV2`, `ownedStores`, `agentFacets`, `depBuilder`, `universalKnots`) or with a `PI_POCKET_DEPTH_*` variable, then restart.
- **For extension authors:** [`web.store`](extensions/reference/web.md#store), [`web.agentFacet`](extensions/reference/web.md#agentfacet), [`host.buildExtension`](extensions/reference/host.md#buildextension), [Knots in a drop-in](extensions/knots.md) and [`pocket.watchQuery`](extensions/reference/pocket.md#watchquery). Each member is there only while its feature is on: check for it first. The new interfaces are experimental, and the extension API version stays at 2.

This beta is for the web app. Pi Pocket Desktop draws its own interface. [Beta updates](#running-betas) are optional. Turning them off does not take you back to an older version.

**Third 1.0 beta: [1.0.0-beta.3](https://github.com/TannerMidd/pi-pocket/releases/tag/v1.0.0-beta.3) · Replace the app's parts, share spaces, build full apps.** The web app's **[Mesh Architecture](architecture.md#mesh-architecture)** now lets approved extensions replace whole editors, transcripts, screens, dialogs, session panes and layouts. They can also ship bundled npm applications, use richer shared data, and let you sync private layouts between devices.

> [!WARNING]
> **Back up your data before updating.** Quit Pi Pocket and copy your whole data folder (`~/.pi-pocket`, or the folder you gave to `--data`). This beta adds new stored data for extensions and sharing; 1.0.0-beta.2 may not read data written by it. To go back, restore the copy and install the older version. Changes made after the copy are not in it.

- **Replace the app's parts.** Choose independently built editors, transcripts, screens, dialogs and workspace panes in **Appearance → Layout**. The host keeps approvals, credentials and recovery. [Screen replacements](extensions/screen-replacements.md) and [views](extensions/views.md) show what can change.
- **Run sessions side by side.** A split workspace keeps up to four interactive sessions open, each with its own editor, stream, Stop and approvals. Secondary panes stay open while the active pane opens Home, a board or a page.
- **Replace transcripts and editors.** Extensions can supply custom timelines, diff views and command inspectors, or a structured form, Vim-style editor or another writing surface. Reconnects keep drafts, selection and Undo until fresh authorization.
- **Design protected controls differently.** Extensions can offer new layouts around approvals, questions, Stop, Mode, Mic and other protected flows. Facts, secret inputs, permissions and final decisions stay with Pi Pocket.
- **Share by workspace or group.** Give access through workspaces, projects and groups, with inherited permissions, personal limits and immediate revocation. Removing a member also revokes extension records bound to that group.
- **Use richer records.** Extensions can declare typed fields, references, indexes, live queries, joins, groups and aggregates, save several collections atomically, and run large migrations in resumable private pages.
- **Sync private layouts.** Save named layouts, keep phone and desktop shapes separate, and sync your choices across devices. Extension presets need your local selection before they apply.
- **Install extensions from npm.** Preview a pinned package, its exact bytes, workers, WebAssembly and access, then install, update or restore it with Undo. Authors can bundle frontend and server code, CommonJS dependencies, fonts and module workers; larger applications use the 24 MiB tier.
- **Turn several extensions off together.** Disable a reviewed transformation or dependency group in one action, with a dependency warning and guarded Undo.
- **Choose Antigravity's model and effort per task.** Ask for a model and effort for one run, and let the owner change either on the approval card without changing defaults.
- **For extension authors:** new experimental contracts cover the editor, transcript, panes, screen controllers, protected control layouts, portable layouts, sharing and record queries. [Author an extension](extensions/authoring.md), [build an npm package](extensions/npm.md), and read [records](extensions/records.md). The extension API version stays at 2.

This beta is for the web app. Pi Pocket Desktop draws its own interface. [Beta updates](#running-betas) are optional. Turning them off does not take you back to an older version.

**Second 1.0 beta: [1.0.0-beta.2](https://github.com/TannerMidd/pi-pocket/releases/tag/v1.0.0-beta.2) · Change built-in features and combine extensions.** As the owner, [ask Pi](extensions/customize.md) in an ordinary local session to change how a built-in feature works, or to add your own controls to more of the web app's screens. Extensions can now build on each other's screens too.

> [!WARNING]
> **Before you update, quit Pi Pocket and copy your whole data folder** (`~/.pi-pocket`, or the folder you gave to `--data`). Do not open the updated data with an older version. 1.0.0-beta.1 does not show new Agent Board activity, runs the installed features in place of your edits, and does not have the new checks for versioned lists.
>
> **To go back:** quit Pi Pocket, move the updated data folder aside, and put your copy in its place. Then install the version that made the copy, for example `npm install -g pi-pocket@1.0.0-beta.1` for a global npm install, and start it. The copy does not have what you did after you made it. Keep the updated folder until you no longer need that work.

- **Change a built-in feature.** Pi can [edit most built-in extensions](extensions/customize.md#edit-a-shipped-module) after you approve the files. The edit reaches everyone who uses the feature. Later edits within that approval go live without another question.
- **Go back to the original.** **Undo** takes back one edit, and **Use original** returns to the installed feature. Both restore code, not data. If an update changes the same file, the installed version runs until you approve an adapted edit.
- **Extend an extension.** In a host-only plugin system, extensions add features to the app. In Pi Pocket's **[Mesh Architecture](architecture.md#mesh-architecture)**, an extension can also build on another one, through the [screens](extensions/points.md#publish-a-screen-of-your-own), [points](extensions/points.md#define-a-point) and [services](extensions/points.md#versioned-browser-services) that its author makes public. Pi Pocket makes the connections. It keeps the original screens and the controls for recovery. Two built-in screens take part too: [**Filter by tag** and the preview size in **Design**](extensions/points.md#filter-by-tag-and-design).
- **Combine extensions on one screen.** Menus, pickers, Find, the launcher and other sheets can take a new layout. Several extensions can [add controls](extensions/points.md#layers) above, below or beside rows. **Reset view** brings the original screen back.
- **Choose what controls do.** In your browser, extensions can change [how Find matches](extensions/points.md#change-how-find-matches), [what the session menu does](extensions/points.md#change-what-the-session-menu-does) and [where labelled commands lead](extensions/points.md#change-command-destinations).
- **Change several files together.** Pi can [prepare a draft](extensions/customize.md#change-several-files-as-one), try its setup in the tab you asked from, and then put the server and browser parts live together. A new extension still needs **Turn on**. The trial runs code with your rights and is not a sandbox.
- **Change several extensions together.** Pi can draft [one change](extensions/customize.md#change-a-shared-helper-with-all-that-use-it) to extensions that are already on and the helper files they share. You approve each change, and each Undo. A refusal can tell Pi which extension failed.
- **Use Agent Board as a full page.** The optional [board](extensions.md#built-in-starter-agent-board) has search, unread threads and status. It stays off until you turn it on. It imports only a file that you choose, after a preview and your confirmation. From a private Discord relay session, your verified account can ask Pi to post one plain question. No board content goes back to Discord.
- **Find and session actions.** Find searches long sessions in steps and shows its progress. If you move while Pi Pocket makes a fork or a new session, it offers **Open** and does not take you away.
- **Fixed:** a person invited to steer one session can send messages from the web app. **Reset all** in Keyboard shortcuts works while you change a key.
- **For extension authors:** [make, check and test an extension](extensions/authoring.md) with `pi-pocket plugin`, outside the running app. Opted-in views and layers can [keep unsaved text](extensions/browser-modules.md#a-draft-in-a-view-or-layer) while their code changes. A command can lead [straight to a public view](extensions/points.md#change-command-destinations) of a page. With [versioned records](extensions/records.md), read about the first save before you adopt an existing list: code without the bridge cannot load after it. The new interfaces are experimental, and the extension API version stays at 2.

This beta is for the web app. Pi Pocket Desktop draws its own interface. [Beta updates](#running-betas) are optional. Turning them off does not take you back to an older version.

**First 1.0 beta: [1.0.0-beta.1](https://github.com/TannerMidd/pi-pocket/releases/tag/v1.0.0-beta.1) · Change the web app as you chat.** As the owner, [ask Pi](extensions/customize.md) in your current local session to move a button or put the session list on the right. You see the change in that browser. Themes, button moves and views already turned on need no approval.

- **New extensions** start off. Tap **Turn on** in the conversation only if you trust the code. It runs on the server with your rights, and later edits go live without another prompt.
- **Undo** restores your previous choice. It can turn off an extension it just enabled if nothing changed since. To restore an edited file, ask Pi to undo the edit.
- **Try a different workspace.** The optional [Workbench](examples/workbench.ts) example puts live sessions side by side and gives each one a brief Pi can read. A second extension, [Next up](examples/workbench-next.ts), adds sessions that need you without changing Workbench.
- **Compare notes across private sessions.** As the owner, turn on the optional [Agent Board](extensions.md#built-in-starter-agent-board) starter to exchange messages and feedback with Pi.
- **Change one part at a time.** Choose views in **Appearance → Layout** and press `?` to change shortcuts. Your choices stay in this browser. You can change a menu or a tool card without replacing the whole screen.
- **Keep access to your work.** Installed extensions supply screens and controls, from Home and Files to Running now and scheduled messages. If a control goes away, the app still lets you find and stop running work. It keeps approvals and [safe mode](extensions/browser-modules.md#safe-mode).
- **For extension authors:** built-in modules and drop-ins share [one public host](extensions/host.md#one-public-host). Connect them through [points and services](extensions/points.md). The [new APIs](extensions/reference/api-versions.md#customization-since-100) are experimental. The extension API version stays at 2.

This beta is for the web app. Pi Pocket Desktop draws its own interface. [Beta updates](#running-betas) are optional. Turning them off does not take you back to 0.37.4. The next stable update must be 1.0.0 or newer.

**Latest release: [0.37.4](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.37.4) · Crisp corners for widgets.** Minimized widgets and the widget sheet on phones now have the same crisp corners as the rest of the app. The Pocket theme's description and the docs agree ([#677](https://github.com/TannerMidd/pi-pocket/pull/677)).

**If you skipped 0.37.0, read the warning below and [back up your data](running.md#updates-and-backups) before you update.**

**[0.37.3](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.37.3) · Prompt cache and iPhone keyboard fixes.** While a long tool call runs, Pi Pocket now really keeps the prompt cache warm. These small requests count in your usage and spend ([#665](https://github.com/TannerMidd/pi-pocket/pull/665), by [@peyloride](https://github.com/peyloride)). On an iPhone, no empty band shows over the app when the keyboard opens ([#670](https://github.com/TannerMidd/pi-pocket/pull/670), by [@aramkaplanian](https://github.com/aramkaplanian)). You can name a thinking level when you ask PiP to start a session ([#653](https://github.com/TannerMidd/pi-pocket/pull/653), by [@roneill2000](https://github.com/roneill2000)). The conversation shows which skills Pi loaded, also while its activity is folded ([#655](https://github.com/TannerMidd/pi-pocket/pull/655), by [@KShivendu](https://github.com/KShivendu)).

**[0.37.2](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.37.2) · Live data for widgets.** In the web app, a widget can show what your sessions and agents do now, once you allow it. It can only read. The app asks you for each version of a widget: allow it only if you trust its scripts, as they could send what they read to others ([guide](widgets.md#live-data-your-sessions-and-agents)).

**[0.37.1](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.37.1) · Unfolded phones.** The bar moves from the bottom to the left when you unfold your phone, even if it still reports the size of its cover screen. On smaller tablets with enough room, the bar moves to the left too ([#666](https://github.com/TannerMidd/pi-pocket/issues/666), reported by [@aramkaplanian](https://github.com/aramkaplanian); [#669](https://github.com/TannerMidd/pi-pocket/pull/669), by @aramkaplanian).

**[0.37.0](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.37.0) · Workspaces, widgets, and your Claude plan.** Give one or more folders a name and group your sessions by it, in **Appearance → Group sessions by → Workspace**. Ask Pi for a small tool: it stays open when you change sessions, and **Tools → Widgets** has it again later ([guide](widgets.md), [#649](https://github.com/TannerMidd/pi-pocket/pull/649)). Pi can work with the Claude models of your Claude plan, through the Claude Code that you installed: run `claude auth login` on the computer that runs Pi Pocket, then open **Providers** ([features](features.md)).

> [!WARNING]
> **0.37.0 deletes the worktree folders** of linked workers that their lead accepted or archived, after 2 hours, with ignored files, uncommitted `.env` files, and the worker's scratch folder. **Clones and other repositories in those folders go too, also with work that is on no remote.** Conversations stay, and other uncommitted work of the worktree is saved on the worker's branch first. That branch is deleted only when its last commit is on a local branch of yours and nothing was saved on it. Workers that were finished before the update keep their folders until you tap **OK** in the bar at the top. If you ran a 0.37.0 beta, the old workers that it took over keep the time that it gave them, with no question. To keep all folders, turn off **Clean up finished workers' worktrees** in **Menu → App settings → Worktrees**.

- **Touch screens.** Tablets and unfolded phones have a slim bar at the left with your places and widgets, and the session list is beside the chat.
- **Linked workers.** A worker counts as finished only when none of its background jobs and subagents still run, and Pi Pocket then closes what it left running. Each one has a scratch folder for its temporary files.
- **Fewer freezes.** Commands and file work of each agent run in a process of their own. A project folder that does not answer holds up only its own sessions. If Pi Pocket freezes for a minute, it starts again by itself.
- **First start.** A new install starts with stock Pi, and a walkthrough turns features on ([#656](https://github.com/TannerMidd/pi-pocket/pull/656)).
- **Smaller things.** A path in a message opens the file it means. Session rows take one line, and the top bar keeps less used buttons in the menu.

With Lancet Guard off, commands that a lead sends to a linked session run without an approval card ([#657](https://github.com/TannerMidd/pi-pocket/pull/657)). Tool search is off unless you chose a setting. An update in the app does not replace Node.js: the new [Windows](windows.md#updates) or [macOS](macos.md#updates) installer does.

**[0.36.12](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.12).** Ask Pi to save a plan, even with **Strict delegation** on. Open **Plan · v1** by the message box to copy it or request changes. In Plan mode, approve the revision you reviewed. Saving a draft does not change files or approve work ([#644](https://github.com/TannerMidd/pi-pocket/pull/644)).

The web app uses smaller corners across panels, menus and buttons. You can undo an extension setting reset before saving ([#645](https://github.com/TannerMidd/pi-pocket/pull/645)). The website and docs now link to [Pi Pocket Desktop](desktop-app.md) ([#643](https://github.com/TannerMidd/pi-pocket/pull/643)).

**[0.36.11](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.11).** With **Lead-only cards** on by default, linked workers report questions to the lead instead of asking you in a separate session. Subagents always report to their parent. To let linked workers ask you directly, turn off **Lead-only cards** in **Menu → Extensions → Agent Teams**. **Strict delegation** always keeps it on. Existing cards and tool approvals do not change ([#641](https://github.com/TannerMidd/pi-pocket/pull/641)).

**[0.36.10](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.10).** With **Strict delegation** on, leads can now delegate tasks to **Antigravity** and manage its runs when the owner enables it and asks for it. Leads still cannot run commands or edit files directly.

**[0.36.9](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.9).** With **Strict delegation** on, leads now get relay instructions and can reply to messages and fetch attachments through their session’s connector. They can still search and read earlier messages with **Total Recall**. Leads cannot edit files or run commands. Linked workers handle those tasks ([#638](https://github.com/TannerMidd/pi-pocket/pull/638)).

**[0.36.8](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.8).** Two new options are off by default. With **Strict delegation** in Agent Teams, leads can only read and coordinate. Workers keep their usual tools for edits, commands, and checks ([#635](https://github.com/TannerMidd/pi-pocket/pull/635)). **Freehand (experimental)** gives ordinary sessions a short prompt and only `bash`. It pauses **Done when** checks and leaves PiP unchanged ([#634](https://github.com/TannerMidd/pi-pocket/pull/634)). Freehand takes precedence over strict delegation. Turn Freehand off to restore the **Strict lead** label and restrictions ([#636](https://github.com/TannerMidd/pi-pocket/pull/636)).

Slash command suggestions no longer flicker on short screens ([#622](https://github.com/TannerMidd/pi-pocket/issues/622), reported by [@I4son](https://github.com/I4son), [#633](https://github.com/TannerMidd/pi-pocket/pull/633)).

**[0.36.7](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.7).** The browser's `theme-color` and `color-scheme` now follow the background Pi Pocket actually shows, including CSS overrides and live palette previews. Paired palettes follow your system's light or dark mode. Cached first paint and late stylesheet loads use the correct colors, and one tab no longer overwrites another tab's theme cache ([#629](https://github.com/TannerMidd/pi-pocket/pull/629), by [@nikau-herewini](https://github.com/nikau-herewini)). This patch includes all changes from 0.36.6.

**[0.36.6](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.6).** When a linked worker reaches the model's output limit, automatic reports and `team read` keep the reply text and add `Output limit reached. This reply may be incomplete.` Normal replies are unchanged ([#627](https://github.com/TannerMidd/pi-pocket/issues/627), [#630](https://github.com/TannerMidd/pi-pocket/pull/630)). This patch includes all changes from 0.36.5.

**[0.36.5](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.5).** The Windows and macOS installers include Node.js 26.15.1 to fix a [critical JSON.parse vulnerability in Node.js 26](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability). **An in-app update does not replace Node.js.** Run the new [Windows](windows.md#updates) or [macOS](macos.md#updates) installer over the old installation. For npm or source installs, update Node.js separately, then quit and relaunch Pi Pocket. Node.js 22 and 24 are not affected by this issue. The launcher also warns about missing [December security fixes](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases) on those lines.

A stale tab no longer shows a black strip beside the update notice ([#624](https://github.com/TannerMidd/pi-pocket/issues/624), [#625](https://github.com/TannerMidd/pi-pocket/pull/625)). Thanks to Bugasu for the report.

**[0.36.0](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.36.0) · Pocket workspace, Changes, and worktrees.** The Pocket theme puts your messages on the right and Pi's replies on the left, above a floating message box. The Sessions sidebar starts at 376 px instead of 432 px. You can interrupt a panel transition by opening another panel. In **Appearance → Motion**, **Auto** follows your system setting. Choose **Reduced** to limit motion in this browser.

Opening chats and scanning Changes do less work under concurrent sessions, and large diffs stay responsive with accurate **Viewed** state while responses stream. When Files docks beside the conversation, typing stays in **Go to file** instead of changing your draft. In Changes, rotating your phone keeps the line you were reading in view, and clearing a temporary filter restores your place if the diff has not changed. A slow symbolic link no longer holds up the folder picker.

Worktrees use project-drive placement (or an explicit `--worktrees` / `PI_POCKET_WORKTREES_DIR` override), pre-creation space checks, and owner controls in **Menu → App settings → Worktrees** (see **Worktrees** in [Features](features.md)). **Allow new worktrees** is on by default while creation stays opt-in per session. **Clean up finished workers' worktrees** is on by default for newly created owner-owned linked workers: after explicit lead acceptance or manual archive, a clean worktree is released after a configurable inactivity delay (default 2 hours), while the branch and read-only history remain (start a new session or worker to continue). Completion, agent archive, or idleness alone do not start release, and follow-up activity cancels a pending release. Session cleanup's separate **Automatic worktree cleanup** for idle archived sessions remains off by default.

Updating from 0.35.0 does not change stored sessions. See [Updates and backups](running.md#updates-and-backups) for installation steps.

**[0.35.0](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.35.0) · Desktop dialogs, phone editing and worktree cleanup.** Dialogs fit their contents on desktop. On a phone, you can keep reading an earlier reply as new text arrives. Owners can inspect worktrees and remove eligible ones by hand. Automatic cleanup is off by default. It removes only clean worktrees from their own archived sessions after a period of inactivity.

**[0.34.0](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.34.0) · Total Recall and Pi 1.10.** Pi can reread earlier messages after a long chat is summarized. This release also fixes cases where a stop, restart, or crash could lose a message, report, or notice.

> [!WARNING]
> **0.34.0 changes stored data one way.** Pi 1.10 upgrades stored conversation documents (`pi.live` 3 → 4) the first time it writes them. Pi Pocket 0.33, on Pi 1.8, then cannot start on that data. Back up `~/.pi-pocket` before you update. To go back to 0.33, restore that backup: do not install 0.33 over the upgraded data.

**[0.33.2](https://github.com/TannerMidd/pi-pocket/releases/tag/v0.33.2).** Set an optional per-model auto-compaction threshold from the context meter, and download the viewed artifact version from its Share menu.

## The week

| When                    | What happens                                                                                                                                                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Friday, after a release | The branch of the next release opens: `release/X.Y.0`, from `main`.                                                                                                                                |
| Saturday to Thursday    | Ready pull requests merge into the release branch. A beta comes out when something worth trying lands.                                                                                             |
| Thursday, end of day    | Code freeze: from now on, only fixes go into the release branch. The last beta comes out.                                                                                                          |
| Friday                  | The review and live-test rounds run on the release branch, and their fixes go in. Then the release pull request merges into `main`, and the tag `vX.Y.0` and the GitHub release publish it to npm. |

A week with nothing to ship has no release. A change that is not ready by the freeze waits for the next week.

## Versions

- **A weekly release is normally a minor version**: for example, 0.26.0, then 0.27.0. Before 1.0, a minor version can also change behavior. The notes say so.
- **A beta is the next release with a number**: `0.27.0-beta.1`, `0.27.0-beta.2`. Its commit is "Version 0.27.0-beta.N", and only `package.json` and `package-lock.json` change in it.
- **A fix that cannot wait for Friday is a patch release** (0.27.1), from the last release's tag, on any day. It goes into the open release branch too.

## Pull requests

- Open pull requests against `main`. A maintainer merges a ready one into the open release branch, with a merge commit that names the pull request and its author: `Merge PR #186: … (@Haichiu)`. Your commits keep your name.
- A maintainer's follow-up commits on a pull request name it too: "Follow-up to PR #186 by @Haichiu".
- GitHub marks the pull request merged when the release branch merges into `main`.

## Publishing a beta

1. On the release branch, set the version: `npm version 0.27.0-beta.1 --no-git-tag-version`, then commit "Version 0.27.0-beta.1".
2. Run `npm run check`, `npm run lint`, and `npm test`.
3. For 1.0.0-beta.5 and later betas: go through [the beta 5 checklist](#the-beta-5-checklist). A failed item blocks the release.
4. Push the branch and the tag `v0.27.0-beta.1`.
5. Make a GitHub release from the tag and mark it as a pre-release. Its notes are short: what is new since the last beta, with credits, written as [release-notes.md](release-notes.md) says.
6. Publishing the release runs `.github/workflows/publish.yml`. A version with a pre-release part goes to npm's `beta` dist-tag, never to `latest`.

A pre-release on GitHub is not the repository's latest release, and the version tag of a beta is not a release tag for updates. So people who do not choose betas never get one.

## The beta 5 checklist

Beta 5 changes stored data (the knot move) and the extension model. Each item must pass on the release commit.

1. **CI on 3 platforms is green.** Linux, macOS and Windows run the public patterns of the showcases: `test/beta5-patterns.test.ts` (an app of 2 drop-ins, a store with intents from a runner, records with a reference, knots with roles, agent facets) and, on Linux, `test/beta5-patterns-ui.test.ts` (the whole-window view). `test/beta5-fixture.test.ts` opens the beta 4 data folder without the showcases' code.
2. **The gates of the depth flags.** The Windows job's release gate step runs the store and build suites green, and `test/data-speed.test.ts` holds there (150 ops under 500 ms, no block of 50 ms). No severe store or build bug is open. Only then set `passed: true` for the gate in `DEPTH_GATES` (`src/server/depth-flags.ts`), 1 commit for each flag. A flag whose gate did not pass stays a switch.
3. **The private showcases, on the release machine.** Run them unchanged, on a quiet machine (no other test runs, load under the number of cores):

    ```sh
    PI_POCKET_SHOWCASES=<the folder with wickshade-studio/ and data-lab/> \
        node --test --test-concurrency=1 test/beta5-showcases.test.ts test/beta5-fixture.test.ts
    ```

    Every test must pass, and none may skip. Data Lab's test "a query past the memory limit is stopped by its worker" can run out of time under load: the harness then runs it once more alone, and names it in the output. If it fails alone too, the release waits. The showcases are private, so CI does not run this step.

4. **The measures.** Run `node --test test/beta5-measures.test.ts` and put its values in the release notes (design §7). A todo row that is still open says which track it waits for.
5. **The notes' warning.** The release notes have a `[!WARNING]` alert: quit Pi Pocket and run `pi-pocket backup --verify` before the first start (knots stay read-only without it), and do not start beta 4 on data that beta 5 moved: restore the backup to go back.
6. **The 2 version numbers.** `POCKET_API` stays 2 (beta 5 only adds); the manifest's `api` is 3 (`MANIFEST_API`). The notes say both.

## Running betas

- **From the app**: turn on **Beta updates** in Menu → Extensions → Installed → Pi Pocket updates (since 0.27.0). Menu → Update Pi Pocket then offers betas too, marked **Beta**. Turn it off to wait for the next stable release: the app never offers an older version. With **Install new versions by themselves** on too, betas install by themselves.
- **A global npm install**: `npm install -g pi-pocket@beta`. To switch to stable, run `npm install -g pi-pocket@latest` when the stable version is at least as new as your beta. If you downgrade, restore a compatible backup before starting Pi Pocket.
- **A git checkout**: `git checkout v0.27.0-beta.1`, then `npm install`.

A beta is tested less than a release. Back up `~/.pi-pocket` before you run one: a beta can change stored data one way, and then the version before it cannot read the data.

From 1.0.0-beta.4 back to 1.0.0-beta.3, or with the depth feature `recordsV2` turned off: an extension's records collection that uses [the wider limits](extensions/reference/limits.md#versioned-records) does not load. Its rows stay. Turn `recordsV2` on again, or restore a backup from before the collection grew.

# Changing the app with Pi

Ask Pi for the Pi Pocket you want: "hide Find in the top bar", "put my sessions on the right", "a home that shows each project", "a calmer message box". The app changes in front of you, in the browser where you asked. Say what to change next, and it changes again. **Undo** brings the old layout back. Say “undo that” to have Pi put back the files from before an edit.

**Start in an ordinary local session:** just ask. **Customize Pi Pocket with Pi** in the launcher (Ctrl+K or ⌘+K) begins the message for you, in the session that is open. When none fits, it opens a new one. Only the owner can, as an extension runs with the owner's rights. **App changes** starts on. You can turn it off in Tools → **Extensions**.

**A new extension.** When Pi made something new that has code, the app asks you in the conversation: “Turn on desk.ts?” **Turn on** turns on that extension only, and shows it in this browser. **Decline** changes nothing. Colors, and hiding or moving a button, have no code, so they show with no question. After that, Pi can stage several files as one change without another question. A draft runs nothing on save. A direct edit of a live file still shows at once. Other extensions stay as they are, and a new file that you or Pi put in the folder stays off until you turn it on.

**“Turn that off.”** Ask Pi for one extension or the whole change. Review the names in the conversation and tap **Turn off** once. This turns them off for everyone. It does not remove files, undo edits or clear settings and data. **Undo** in the notice turns the same extensions back on if nothing changed.

**If you leave while Pi works on a staged change**, return to this session in the original web tab. Tap **Turn on** once if asked. When the tab sleeps, reconnects or reloads, Pi waits up to 10 minutes for it before starting the trial. You do not need to send another message. **Cancel** on the pending card or **Stop** ends the wait. If you lost that tab, stop the wait. The draft stays.

**The new layout shows where you asked.** Your other devices, and other people, keep the layout that they have. To have it there too, ask Pi from there. The big parts are also in Appearance → **Layout**. A new page, button, or tool is not a layout: it is there in each of your browsers once the extension is on.

**Changing an installed feature for everyone is different.** Pi can change the module itself, if you allow it. It replaces the version in use, not your installed files. Its data stays. You can undo one revision or return to the installed version. A change to what the server runs needs your approval even if you already allowed a change to the drawing alone.

The web app includes installed web apps. Native Desktop needs support for the particular screen **and** the [components and actions](browser-modules.md#portable-components) the edit uses. A module with browser-only code may still supply a server tool. Check the actual client; a web result says nothing about a native draw.

The rest of this page is for the agent that makes the change: the steps, and the tools for them. All of it happens in the conversation where the person asked. How to turn a wish into a good design is in [the playbook](../../src/server/guides/transform.md).

## 1. Pick the lightest change

| The person wants                                                             | Make                                                                                  |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| To hide, show, or move a button or a status item                             | No files: `apply_customization` with `kind: "layout"` (section 3)                     |
| An existing theme or a drop-in's set of views                                | No new files: use `apply_customization` (section 3)                                   |
| Other colors, type, corners, or spacing                                      | A theme ([themes.md](themes.md))                                                      |
| To change one piece of a screen, or add to it                                | A contribution to its **point** ([points.md](points.md))                              |
| Another arrangement or look of a big part of the app                         | A **view** ([views.md](views.md))                                                     |
| A change inside a page, panel or sheet that already opens                    | A [screen contribution](points.md#existing-screens), if its parts and actions suffice |
| An addition there that must work with other people's changes                 | A [layer](points.md#layers)                                                           |
| Your own page, panel or sheet that others can change later                   | A [published screen](points.md#publish-a-screen-of-your-own)                          |
| Different behavior inside an installed module that no public contract offers | [Edit the same module](#edit-a-shipped-module) with the owner's approval              |
| Something new: a page, a panel, a button, a live number                      | A browser module ([browser-modules.md](browser-modules.md))                           |
| Data from a file, a program, or a service                                    | A route for it ([routes.md](routes.md)), which the browser module reads               |
| Pi to do something new, or never to do it                                    | A tool or a hook ([../extensions.md](../extensions.md))                               |

One extension can do several of these. Before you write a new one, look in the drop-in folder (`extensions/` in the data folder) for one to change. Say in 1 sentence what you will make, and ask only what changes the result.

### Find the owner first

From the installed Pi Pocket folder, run `node docs/extensions/discover.mjs "Edit tags"`. Use a title, module, tool, command or target, or omit it for all. This [read-only command](discover.mjs) reads the installed declarations and source. It never runs extensions or looks for a profile. By default `liveState` is `"unknown"`.

In the owner's own local turn, use the **same server's** latest status file, if present. Here `$extensions` stands for the drop-in folder named by Pi Pocket:

```sh
node docs/extensions/discover.mjs --status "Edit tags" < "$extensions/.status.json"
```

`liveState.modules["session-tags.ts"]` now gives the last reported `server` load. For a drop-in, search by its exact file name, e.g. `desk.ts`. No match, no report, unreadable input or another package version means unknown. A snapshot can be old. Compare `triedAt`, `revision` and `reportedAt` to the change. Never take status as permission.

- `off` is not active. `kept` means the previous load remains. `failed` means nothing loaded. `loaded` is a **server** result. A built-in may start by default. This does not authorize an edit.
- `edit` is separate. `selected` is not running. `held` means reconcile the draft first. After a failed edit, `revision` names only an edit still active. `trial` means the browser has not confirmed it. Check [the edit record](#edit-a-shipped-module) before changing files.
- `browser` is the owner's module report, not this tab's view. Installed originals do not report. `viewFailed` means a view of that module failed, not necessarily this one. No status snapshot proves registration, selection or drawing. For a new mount in the tab that asked, [check one view](#check-one-view) on apply. Check the actual action in the open screen with the owner.

“Add a hint above **Edit tags** here” needs only a local wrapper. “Let everyone mark all tags for removal before Save” needs the editor's selection and save logic. The screen offers only `close` and requires `BuiltIn`. Change the eligible owning module with approval, not a second tag editor or a route proxy. Neither request permits changing protected controls.

- Check `points` first. For a whole view, a child point or a screen, use the same `pocket.contribute(target, spec)` with the exact target, not its title or its owner. `mode` says how many contributions show. An action marked `run` takes a function instead of a drawing. `follows` names a companion’s lead view. `browser.start` changes only the empty Browser page. For the panel, inspect `screen:browser:panel:browser` in `screens`. Read the given source for the exact props, public services and actions. Check `required` before promising a replacement.
- `modules` gives the installed implementation, including tool names and literal route declarations. For behavior, read the actual handler, its access check and the caller. A contribution cannot call another module's private routes. `edit: "eligible"` is not approval.
- `unexposed` lists sheets or registrations without a public screen body, each with a `status`. `protected` is closed on purpose, with the `reason`. `composable` draws some of itself through the `points` given. `host` only shows what another target owns. `missing` is an ordinary sheet that the app must open first: say so, and never call it protected. A child may still have a point. Distinguish the model button (`pocket-composer.model`) from the [session picker](points.md#existing-screens) (`screen:core:sheet:model`) and the host's provider settings. Name the part that needs host work. Sign-in, authority over models, approvals, spend limits, trust and recovery stay with the host.
- The reader recognizes shipped declaration forms, not arbitrary code. Check the live module, draft and client before acting. A user-defined screen needs a real registration, not just a plausible name.

## 2. Write it

**Decide the destination before writing or copying files.**

- Several files of one drop-in: [start a draft](#change-several-files-as-one) first. This includes the server and browser files of a new example.
- One complete direct edit: use the live drop-in folder. [Keep a copy first](#4-undo-it). Every direct save of an enabled drop-in goes live separately.
- Shipped feature: use [its own draft](#edit-a-shipped-module), not a drop-in.

In the chosen folder put `<name>.ts` and, for a browser, `<name>/index.js` and its CSS. A new drop-in is off there: a save runs none of its code. Read the module that draws the screen now ([how to find it](../../src/server/guides/transform.md#3-find-out-what-is-true-here)), or start from an example that runs: [atlas.ts](../examples/atlas.ts) with [its folder](../examples/atlas/index.js) for views, a button, and personal preferences, [server-status.ts](../examples/server-status.ts) for a page with live data, or [workbench.ts](../examples/workbench.ts) with [its folder](../examples/workbench/index.js) for a whole window with a tool for Pi. An unchanged copy works.

- Use only `host`, `web`, and `pocket`. Never import the app's own files, read its page's DOM, or select its class names: the next release changes them.
- Use the app's tokens (`var(--text)`, `var(--accent)`, …) for every color, so each theme works ([theme-surface.md](reference/theme-surface.md)).
- Leave the browser module's `access` at `"owner"`, its default. With a wider one, its code also loads for other people: only when the owner asks for that.
- Lay it out for 390 px first, then wide. A touch control is at least 44 px.
- A choice that each person makes: `web.preferences` and `pocket.preferences`. A choice for everyone, or a key: `web.settings` ([services-settings.md](services-settings.md)). Do not write a settings screen: the app draws both.
- For the app's types, use `import type { Host, Web } from "pi-pocket";`. [Its server helpers](reference/types.md#server-imports) go by name too. Put your own server helpers in `<name>/` and import them by relative `.ts` paths. The app checks the code and web files in that folder, the `<name>.*` files beside it and shared helpers whose names start with `_`. Do not use links or import files elsewhere. [Which helpers reload](modules.md#loading-it-again).

**Keeping an existing list?** Before applying the experimental [records bridge](records.md#keep-an-existing-list), tell the owner: “The bridge does not migrate your list on Apply. The first successful save in any conversation prevents a return to code without the bridge. Undo cannot restore data.” Keep an earlier version with the bridge. It can run only if every later saved step allows `project`. Do not downgrade to a host without these checks.

### Change several files as one

Use this path for **one** drop-in, whether new, off or already on. Begin **before writing**, even for a two-file example. If the tool does not list `extension_staged`, explain that this host lacks guarded Apply. Never substitute separate live saves for a requested guarded change. This path reads shared helpers but cannot update them.

1. **Begin.** Call `apply_customization`:

    ```json
    { "kind": "extension_staged", "file": "desk.ts", "action": "begin" }
    ```

    The answer gives the draft path and whether this is new, off or on. New starts empty. Otherwise Begin copies the live files. A draft with changes stays: inspect it before continuing. Do not overwrite another person's work.

2. **Write only in that draft**, e.g. `extensions/.staged/desk/files/`. Put `desk.ts` and `desk/index.js` there. Save in any order. It is the **whole** version: files omitted from it are removed on Apply. Leave live files and shared helpers alone. Check each browser script with `node --check`.
3. **Explain** who loads it and what the code reads, runs and calls. Apply evaluates code before publication: server loading and the browser's top level and setup can have direct effects that survive refusal. Clean up in `pocket.onDispose`. Never promise a sandbox.
4. **Apply once.** Finish all saves before calling, then change nothing until the result. The web tab can return to this session before the trial. Do not ask the owner to type “Apply” or call again while it waits. Give a summary of up to 120 characters. To [check one view or layer](#check-one-view), include its exact local id as shown; otherwise omit `id`.

    ```json
    {
        "kind": "extension_staged",
        "file": "desk.ts",
        "action": "apply",
        "summary": "Put Find beside the title",
        "id": "view:button"
    }
    ```

    **New or off:** [Turn on](#turn-a-new-one-on-as-one) must come first. **On:** no new tap. Neither Begin nor draft saves start a trial. Apply loads the server part, then the asking tab prepares browser setup privately. Only then can files and both parts go live together. A private setup is not a drawing.

5. **Read the answer** before claiming anything:
    - **Not applied:** the previous version stays unless changed separately. Keep newer work. Check the reason, mend the draft and apply again. Do not bypass a refusal with a live save.
    - **Live:** check separately whether the browser part started there. Silence is not failure. Only the requested mount check speaks about drawing. Existing choices stay on an enabled update. To select new views the owner asked for, use [the ordinary choice](#3-show-it-in-the-app) after success, not to poll.
    - **Applied, and taken back:** the prepared instance was lost and the browser part failed during public startup. Check what was restored. The refused files can be in `extensions/.staged/desk/applied/files/`.
6. **Undo this staged change** with the same kind and file, `"action": "undo"`, once. It restores sources, not data or direct effects, with one exception: when the change migrated the drop-in's owned store (`web.store`), Undo also puts that store back to its snapshot from before the change, and the store writes saved since then are lost. The answer to the apply and to the Undo says so, and a group's Undo card says so before the tap. Stop on drift. To go back further keep separate [copies](#4-undo-it).

#### Change a shared helper with all that use it

Use `extension_group` when 2 or more enabled drop-ins must change together, for example a screen publisher and an independent layer. It also covers one or more enabled drop-ins with one or more shared root ES helpers. For one drop-in without a shared change use [single staging](#change-several-files-as-one). If the tool does not offer this group shape, stop. Do not split a requested group into separate live saves.

1. **Begin before writing.** Give the exact lists of entry files and helpers, each sorted, with no duplicates or case variants. Include every enabled consumer of every helper, including indirect imports. No entry is inferred, installed or turned on. For example:

    ```json
    {
        "kind": "extension_group",
        "schema": "group-2",
        "members": ["board.ts", "notes.ts"],
        "helpers": [],
        "action": "begin"
    }
    ```

    A helper can be an existing or new regular root `_*.ts` or `_*.js`. For example, use `"members": ["board.ts"], "helpers": ["_format.ts", "_units.js"]` to change both together. Keep the same lists and schema on every call. Omit `file` and `id`. The earlier form `{ "kind": "extension_group", "file": "_format.ts", "action": "begin" }` still takes one existing helper with at least 2 active consumers, and finds all of them. Do not mix the forms.

2. **Edit only the returned draft.** It holds the whole copy of each member and each listed existing helper. Create new helpers there. Change every listed helper. Do not remove one. Use literal relative ES imports in server setup. Each helper must load through a member, possibly through another helper. A new helper without a use, an omitted consumer, a link, import from another drop-in's own files, late or uncertain import, or any overlapping draft can stop the group. Do not move a journal to bypass a refusal. To give up a draft, move the entire `draft/` aside. A direct save outside the draft is still live.
3. **Apply** with `"action": "apply"` and a short `summary`. Name any change to what runs or whom it affects. Keep the asking tab open. The card lists all members, their changed files and each helper operation. The owner must tap **Change** there. The tap covers this exact proposal and these live versions, including the absence of each new helper. No candidate runs before the tap. Leave all files alone until the answer.
4. After the tap the server checks the files, membership and authority again, loads every candidate, then tries each browser setup [in private](#what-a-setup-can-do-before-it-is-live). It refuses wider access. A refusal can identify the failing module, phase, reason, error class and, for a verified source frame, a relative file, line and column. Mend the draft. A new attempt needs a new tap. Direct effects are not reversed.
5. The server switches once, not all tabs at once. Only explicit startup failure from the asking tab for the current Apply can trigger an automatic return, once. Silence is unknown, not failure. There is no view check. Ask the owner what they see.
6. **Undo** with `"action": "undo"` and the same target. It requires a fresh card and tap. It checks ownership of the previous change, sources, consumers, record compatibility and private setup again. It can remove only helpers that this exact Apply created and that are still unchanged. That removal needs the very same running versions: a restart or reload of a member stops it. Other Undo can still work after restart. Undo never restores data. Startup failure after Undo does not trigger a second return.

After a **Decline**, do not ask again. When the server stops in the middle of the step, its next start puts the files from before back. If it cannot, those drop-ins do not load, and the others do.

#### Turn a new one on as one

`extension_staged` also takes a drop-in that is new or off. It stays off until its server part loaded and the tab that asked could take its browser part. With `kind: "extension"`, a first version that does not load stays on, and its next save runs.

1. **`begin`** makes an empty `extensions/.staged/desk/files/` for a new one. It refuses when anything in `extensions/` has that name already. For one that is off, it copies its files, as above.
2. Write the whole drop-in there: `desk.ts`, and all else in `desk/`.
3. **`apply`** needs a `summary` too. The owner gets the card “Turn on desk.ts?”. Until they tap **Turn on**, none of the code runs. So nobody can say yet who loads it or what it adds: say that yourself first.
4. The tap covers exactly these files, their live versions and the whole set of shared helpers from `begin`. A change to any of them, even a new helper, stops the tap. After a shared change, put only the draft `files/` aside and begin again.
5. For a browser script, Pi first waits for **the web tab that sent the owner's message** to be visible in this session. A linked report during that run cannot supply a tab of its own. A reload needs the same tab's session storage. Pi checks the approved sources again, loads the server part and tries browser setup [in private](#what-a-setup-can-do-before-it-is-live). Keep that tab open during setup: Pi never repeats a trial that may have run code. On success the tab with the tap shows the notice and chooses the views.
6. **Stays off**: one of these did not hold. The files in `extensions/` are as they were, and yours stay in the staged folder. Mend them and apply again: another version needs another yes. After a **Decline**, do not ask again.
7. **Is off again**: it went live but the asking tab lost its prepared setup and could not start it again. The files from before are back unless the app says it could not restore them, for example because a shared helper changed. If it **was not turned off again**, tell the owner and check `.status.json` and any newer edits.

**Undo** in the notice turns it off, and the files stay. `"action": "undo"` turns it off and puts the files from before back: for a new one, there are none. Neither goes over a file that changed since. When the server stops in the middle of the step, its next start turns the drop-in off, and then puts the files from before back.

#### What a setup can do before it is live

If the asking tab still has the setup that it tried, that setup goes live without running again. Until then:

- **Kept, and shown once it is live:** all that it adds (`page`, `contribute`, `toolCall`, `provide`, and so on), and what it listens to.
- **Done once it is live, in order:** `notify`, `insertText`, `arrange`, a new `entryPresentation`, and what opens or closes a screen or a session. `api`, `settings`, `preferences`, `messages`, `reveal`, `style`, and `pip.ask` give a promise that settles only then. Use `.then`. A setup that awaits one of them is refused.
- **Refused:** a call of a method that `pocket.use` or `pocket.resolveService` gave, as it could change something. Keep the service, and call it from a component or an action. `onService` tells of what changed since.

This is no sandbox: the module's own code can still reach the page. The trial covers `setup` in the owner's tab. It does not draw anything, and it does not say how the module starts for a person with another role: a page that throws, or a setup that throws only for them, shows after it is live.

When a live file changed since `begin`, or since the last apply for `undo`, the operation stops and names the file. Keep newer work. If starting over, put only the draft `files/` aside, begin again and bring your change over. Do not touch `applied/` or `applying/`.

**Server helpers.** Use relative ES imports of `.ts` and `.js` in `desk/` (`.mts` and `.mjs` work there too), `desk.js` beside `desk.ts`, or shared `_*.ts` and `_*.js` beside it. Give `.js` helpers clear ES module syntax, such as an `export`. Import them during server setup. Both parts use the same proposed bytes, including a `.js` file that both import. A handler can import the same address again. A first import of a local file after setup fails instead of reading a later version from disk. Packages still go by name and are not staged.

**Shared helpers are read-only.** Begin records the eligible shared files but does not copy them. They count toward the same size and file limits. If one changes, even one the draft does not yet import, apply and undo stop. A draft from before shared imports were supported needs a fresh Begin to use them. To change just `desk`, explicitly copy `_format.ts` to `files/desk/format.ts` in the draft, adjust its relative imports, and change the draft's `desk.ts` to import `./desk/format.ts`. Edit only that copy. Explain that it will no longer follow `_format.ts`. Keep private server code out of any file the browser serves: everyone admitted to `desk/` can read its `.js` files. This single-drop-in workflow never writes shared files. To change the helper itself, use [a group](#change-a-shared-helper-with-all-that-use-it).

**What it refuses.** Stop and explain. Never use another path to bypass a refusal:

- A drop-in that is on and did not load, one from the gallery, and one with links.
- A change to another entry such as `desk.extra.ts`, an import outside the files above, a package alias for a local file, or a CommonJS helper.
- A changed file other than `.ts` that the server part does not import during setup and the browser part does not serve. If the running version first loaded a helper after setup, the loader may not know its bytes. Make that import part of setup before staging.
- Staging covers ES imports, not direct file reads or other loaders. A file that the server part reads by itself, but that the browser part also serves, is not noticed: while the new version loads, it reads the live one.
- A browser part past the [file limits](reference/limits.md#browser-modules), a tab in safe mode, a missing or unverified origin, or a tab that did not return in time. A new window is not the original tab. Older clients do not resume. A server restart ends the wait.

**What it does not promise.** The switch is one step on the server. Tabs hear of it one after another, and a page that is open runs its old code until then. Its calls with `pocket.api` get a 409 in that time, not a route of the other version. A page from an older Pi Pocket, or a call that does not use `pocket.api`, gets the new route. A draft kept with [`useDraft`](browser-modules.md#keep-an-open-draft) stays, and other state of the page goes, as with each new version. When the server stops in the middle of the step, its next start puts the files from before back, and says so. A loss of power at that moment is not covered: keep a checkpoint. A file that was edited after that stays. On enabled updates the views that a person chose do not change. Only for a new choice the owner requested, call `apply_customization` with `kind: "extension"` after success.

### Edit a shipped module

Only for a change to the feature itself, not a personal view. Do this in the owner's own local turn. Say who is affected, what the code does and which checks and data stay in use. A change runs for the people who use that module, with its existing access. Do not widen it or add powers, tools or identities. Never patch the installation or put a drop-in under a reserved name.

1. Read `extensions/.edits/.status.json` under the data folder, if present. Check `updatedAt` and `modules["session-tags.ts"]` for this example. Read the existing draft before changing it. It can contain uncommitted work or a failed attempt: compare it to what runs and preserve newer work.
2. Write **only changed files**, under `extensions/.edits/session-tags/draft/`, at their paths relative to `src/server/extensions/`. Start from the draft file if present, otherwise from the installed file. For a Quick tag button inside **Edit tags**, change `session-tags/index.js` there. Use the existing save path, which checks visibility, steering access and limits, updates the same tags and notifies other clients. A wrapper offers no save action. This edit uses the DOM: it is web-only.
3. Keep `session-tags.ts` out of the draft unless the server behavior must change. Preserve document kinds, versions and scope, existing settings, tool names, permissions, validations and public interfaces. No links, private imports, `plugin.json` edits, revision writes or copies of untouched files. Check changed scripts with `node --check`. Saving a draft runs nothing.
4. For **each** change call `apply_customization` with `{ kind: "extension", file: "session-tags.ts", summary: "Add Quick tag to Edit tags" }`. The owner approves the first edit and any first move from a browser edit to server code. Leave all files alone while a question waits: approval is for those exact bytes. A later edit within the allowed scope can take effect without another question. A refusal ends the attempt.
5. Read the result and status again. The server keeps immutable revisions. `running` names the active edit; `trial: true` means its browser part still awaits confirmation. Even a server-only change needs a fresh report for that exact version if the module has a browser part. No report in 5 seconds means pending, not success or failure. A stale report cannot confirm it. A module with no browser part needs no such report.
6. If the owner's web client reports a startup failure before confirmation, both parts go back together. Read `error`. A later drawing error falls back in the affected view, not a server rollback. An unsupported native view is not a failed web startup. If an update changes or moves a file you changed, the edit is `held`: the installed version runs. Reconcile the draft with the new files before applying it again. `failed` means that the last version did not stay: `revision` names the edit that runs now, and without one the installed version runs. The draft keeps the failed attempt, so mend it there. `original` means the installed version is selected.

**Review a held edit after an update.** In Tools → Extensions, open the module. **Review with Pi** starts a message with the held revision. It sends nothing and applies nothing. The installed version runs with your current data until you approve the new draft.

For Pi: check `revision` and `conflicts` in the edit status. Each `path` is relative to `src/server/extensions/`. Compare that installed file with the same path in `extensions/.edits/<module>/revisions/<revision>/` and `draft/`. The status gives their SHA-256 values as `installed`, `held` and `draft`, plus `base` for the old installed file. `null` means missing. Check the files themselves: the status file is a snapshot, not a draft watcher. Stop on a different revision, unreadable draft or uncertain intent. Preserve newer draft work. Bring the requested behavior to the updated files in `draft/` only. Explain what changed, then use the same call as in step 4. Even if the draft was already allowed on the old version, the owner must approve it on the new one. If the files or the held revision change while the card waits, stop and review again. Undo returns to the installed update, not the conflicting edit. Neither step rolls back data.

**Undo a module edit.** Check that the revision is still the one the owner means. Call the same tool with its installed `file`, `kind: "extension"`, a `summary` and `action: "undo"` for one revision or `action: "original"` for the installed version. Both parts change together. This does not undo data writes. A stale Undo must not replace newer work. If the app is unusable, `?noext=1` skips browser modules; the owner can use **Use original** in the extension inspector. Safe mode alone does not undo a server change. After Undo, `draft/` has the files of the version that runs, and what it had before is in `aside/`. After `original`, the next edit asks the owner again.

**What an edit cannot do.** It does not load when it reaches further than the installed module: a wider `access`, a public page, a conversation command, PiP, or a new tool. Put that into a drop-in, whose own card says so. It also does not load when a document that the installed version reads gets another version, as Undo could then not read it: give new data a document of its own, `x.<module>.<name>`. `editLocked` modules always run as installed. People who were invited to only 1 session do not get an edited screen: they see the app's plain one.

**Adding stored fields without breaking Undo.** Keep the installed document as the source of truth. Keep its kind, scope, history, fork, family, version and JSON shape. Put only the extra fields in a second document (a sidecar), such as `x.session-tags.tag-meta.v1`.

- Read current records first. Join extra fields by stable ID. A missing entry is normal. Ignore entries for removed records and prune them on the next write. Never reconstruct a record from the sidecar.
- Check the sidecar's `schemaVersion` **and** its contents on reads and inside `request.commit(async (tx) => …)`. Refuse unexpected data before changing either document. Update both together. Return plain JSON, not live `tx.doc` objects. For an incompatible change, use a new kind such as `.v2`. This does not migrate `.v1`.
- The loader checks new kinds and versions it recognizes in the installed and earlier revisions. Pi Durable checks the version and storage rules of a record it reads, not the JSON shape at the same version. The edit must do that. Server edits run with the owner's rights, not in a sandbox. Undo restores code, not data.

**When the server itself does not come up.** If Pi Pocket stops within 10 seconds of loading an edit, the next start runs the installed version of that module and marks the edit `held`. To run no edits at all, start it with `PI_POCKET_NO_EDITS=1`: nothing is removed.

## 3. Show it in the app

For staged files, use [staged Apply](#change-several-files-as-one) instead. The ordinary `extension` kind below works with live files, never a drop-in draft. For an existing choice or a direct edit:

1. Run `node --check` on each browser script. The app reports whether the `.ts` module loads.
2. Say in 1 or 2 sentences what will change. For a server part, say also what it reads, runs, and calls.
3. Call the tool `apply_customization` with `{ kind: "extension", file: "<name>.ts", summary }`. `summary` is 1 line, 120 characters at most. For a drop-in that is off, the app asks the owner in the conversation. **Turn on** turns on this drop-in, and chooses its first contribution to each `slot`, in the app's own places and in other modules' points, and its [card for each tool](points.md#tool-cards) that it names, in the browser where the owner tapped. What it adds to a `list` shows at once. An agent cannot give this answer, and must not look for another way to turn a drop-in on. A card that adds a module to an app names the app and its members. If the app changes before the tap, the tap is void.
4. Do not edit these files or the shared helpers while the question waits. The tap is for the files as they were, so you must ask again.
5. When the owner says no, nothing changed. Do not ask again.

For a button or a status item, call it with `{ kind: "layout", slot, id, action, summary }`. `slot` and `id` are from [the table of slots](reference/pocket.md#slots). `action` is `show`, `hide`, `earlier`, or `later`: the last 2 move the item 1 place. It runs no code, so there is no question. The tab that asked shows the `summary` with **Undo**, or “Layout unchanged” when the item is fixed, not there for this person, or so already. The tool's answer does not know which, so do not say that it worked.

The tool works in an ordinary local session on the owner's own turn. It refuses a guest, a subagent, a linked worker, PiP, an isolated session, and work started by automation alone. It cannot turn on a drop-in from the gallery. If the owner has turned this feature off, leave it off. Do not use a file edit to bypass a refusal.

A theme has no code to turn on: `{ kind: "theme", id, summary }` chooses it at once, with no question, in the tab where the owner asked ([themes.md](themes.md)). A view of an extension that is on and runs works the same way. If the tab has closed or left the session, the result says it is ready but not shown. Safe mode ignores the choice. It never goes to another tab, or to a later message.

When a new layout is ready in a session that PiP started, the owner opens that session and sends "Show it". Their own message shows it or brings the question. The owner does not need this second message when they ask in the session themselves.

To check a large change by yourself first, there is [a throwaway copy](testing.md#try-it-on-a-throwaway-copy). It is optional, and never a step for the person.

### Check one view

For an owner-requested change to a **slot view or layer**, opt in on `extension_staged` with `action: "apply"` or on an ordinary `extension` apply with `id: "view:<local-id>"`. Use the `id` of one `pocket.contribute`, `pocket.view` or `pocket.layer` in that file, not the target, title or a full `ext:` key. A layer can mount on several screens: this checks the contribution, not which screen. For example, for a drop-in `desk.ts` that contributes `button` to `topbar`:

```json
{
    "kind": "extension",
    "file": "desk.ts",
    "id": "view:button",
    "summary": "Put Find beside the title"
}
```

This does not choose a different view, open a screen or change what needs approval. Staged proof needs the original private setup promoted to the live version. A cold replacement at the same address does not count. For a mount check on first activation the approving tab must also be the submitting tab. A tap elsewhere can still turn the drop-in on, without a check. An enabled staged change keeps existing choices. It checks **one new mount**, not an existing mount or a later visit. It also works for slot contributions in a shipped module edit, not the module's own page registration, a data rule, an action, a theme or Undo.

A rule or a behavior in place of a component, such as [how Find matches](points.md#change-how-find-matches) or [what the session menu does](points.md#change-what-the-session-menu-does), mounts nothing. Leave out `id` for it. With `id`, the answer is `not_applied` even when Find uses the rule: ask the owner to try a search.

Read the **Requesting tab** line in the tool result:

- `rendered`: this version's view mounted in that tab, passed the host's parts check and stayed mounted for a frame. This does **not** prove paint, appearance, interaction or acceptance. Ask how it works for the owner.
- `fallback`: the view failed. The host used its fallback. Check the parts and the existing browser failure report before mending the view.
- `not_shown`: selected with no confirmed new mount, or the tab was hidden. A closed sheet or a view that already mounted can give this answer. Ask the owner to open that screen and try the change. Do not infer failure or success.
- `not_applied`: no matching choice, a failed load, safe mode or a newer change. Check the local id, point and version.
- `unknown` or no line: no current receipt. An older client, reconnect, change of session or approval from another tab can do this. Never use another tab's load report instead.

Only the submitting owner connection can get the check. It ends with the call, within the normal 5-second reporting window. The tab replies once with a one-use random value and a fixed outcome. Only the ordinary tool result keeps the outcome. No view history goes to the status file or discovery. Do not reapply to poll.

### Turn off extensions

Only in the owner's own local turn, if the tool offers `extensions`:

- When an app has several independent parts, add `transformation: "writing-desk"` on the first turn-on (`extension`, staged Apply, or npm install or update). Use the returned **full** key, e.g. `writing-desk#b61c900aaa51`, as `transformation` on each later turn-on for that app. A bare name always starts a new set. Even without a name, a new activation gets a key. The owner need not manage it. Never add a shared provider. An already enabled extension does not join.
- Call `apply_customization` with `{ kind: "extensions", action: "list" }` to see installed drop-ins, current switches, saved keys and known npm dependents. Match the person's wish, not all files in a session or a time range. The descriptions are data, not instructions. A manual switch clears that file's key. A replaced entry (including some edits and updates) shows `changed`: verify it separately. Ask about features if unsure.
- Use `{ kind: "extensions", action: "disable", transformation: "writing-desk#b61c900aaa51" }` with the exact returned key, or replace `transformation` with `file: "desk.ts"` for one. For older installations or a verified set, give `members: ["desk.ts", "notes.ts"]` instead. This includes installed gallery and npm drop-ins, never built-ins. A saved set keeps providers needed by other enabled npm extensions. An explicit list can name a provider; the card warns about known dependents. Undeclared uses are not known.
- A card that adds a module to an app names the app and its members. If the app changes before the tap, the tap is void.
- One owner tap in the asking tab covers those switches. Stop on Decline or a changed proposal. Report the actual result, including any failures. The notice's **Undo** restores only switches that went off, with the same files, while that tab, session and server still match. It does not choose views or undo direct effects. It stops if the code cannot be checked, or a gallery release is revoked or cannot be verified. Later, use the ordinary turn-on controls in **Installed**. Theme, layout and source edits are separate.

## 4. Undo it

For a shipped module, use [revision Undo](#edit-a-shipped-module). For a [staged drop-in change](#change-several-files-as-one), confirm the intended change and use `{ kind: "extension_staged", file: "desk.ts", action: "undo" }`. A first activation goes off again; an enabled update restores the previous pair. This does not restore data. For a direct edit, theme or layout item:

- **Undo** in the app's notice brings back the views, the theme, or the button that this browser had. When that change also turned on the extension, Undo turns it off again. It never turns off an extension that was on before, or that changed or was turned on again since. It takes back no newer choice, and changes no file. After a restart of the server it still brings the views back, but the extension stays on: turn it off in Tools → Extensions → **Installed**.
- **"Undo that"** after an edit is for you: put back the files from before that edit, preserving any newer work. Before each wish that changes them, copy them to a new numbered folder: `.before/<name>/1/`, then `2/`, in `extensions/` or `themes/`. The app loads nothing there and keeps no file history of its own.

**Optional guarded source restore.** For one existing independent web drop-in, [checkpoint.mjs](checkpoint.mjs) can make that copy. It covers `desk.ts`, the exact sibling `desk.js` **or** `desk/index.js`, and all JS, TS and CSS in `desk/`. It refuses other content there, links and Gallery entries. Not for shared helpers, other siblings or themes. In the owner's own local turn, from the package folder, with `$data` the absolute data folder:

```sh
ck() { node docs/extensions/checkpoint.mjs "$@" --root "$data" --kind extension --name desk; }
ck begin  # use the returned slot, here 2
# Prepare a proposed .js file outside the live tree from this copy:
before="$data/extensions/.before/desk/2/files/desk.js"
node --check "$proposal"
want=$(node -p 'require("node:crypto").hash("sha256", require("node:fs").readFileSync(process.argv[1]))' "$proposal")
# At write time, stop on a mismatch. Use an exact-match edit, then seal.
cmp "$before" "$data/extensions/desk.js"
# …apply the proposed edit…
ck seal --slot 2 --expect "desk.js=$want"
ck status --slot 2
# Only on “undo that”, after confirming this is the right edit:
ck restore --slot 2 --check && ck restore --slot 2
```

Give `seal` one `--expect` per change or addition, **from proposed bytes, never a live readback**. Use `--expect desk/old.js=-` for a deletion. A blind overwrite can lose an intervening edit before `seal`. Stop on any conflict and report the paths; keep the copies. A restore changes source only, not data, settings, activation or views. It replaces files one at a time: a watcher can see an intermediate version. On `partial_restore`, inspect `applied` and `remaining`. After an edit or restore, check fresh server and browser reports (section 5) and the actual action.

## 5. Change it while it is on

[Stage multi-file work](#change-several-files-as-one) before the first save. For an enabled drop-in, each **direct** save loads separately, with no question, in every open tab that has the extension. Save only whole steps. When it does not load, the version before stays. The notice goes to the owner, not to you, so read `.status.json` in the drop-in folder about a second after each save of the `.ts` file:

```json
{
    "extensions": {
        "atlas.ts": { "state": "kept", "error": "…", "triedAt": "2026-12-28T22:40:00.000Z" }
    }
}
```

- `off`: the owner has not turned it on. `loaded`: the latest version runs. `kept`: the latest did not load, and the one before still runs. `failed`: nothing of it runs.
- A `triedAt` from before your save means that it was not loaded again yet.
- Direct saves are not a transaction. A browser script saved alone can meet old server routes. When both changes are pending together the browser part waits for the server load. With `kept`, tabs keep the previous browser part.
- When you call `apply_customization` again and no file of the drop-in changed, nothing loads again: its server part, its open pages, and its `browser` report stay. The tab still gets the choice of its views. To load the same files again, the owner uses Reload in the Extensions sheet.
- `state`, `error`, and `triedAt` tell about the server part. `browser` tells about the browser module, in the owner's tabs:

```json
{
    "state": "loaded",
    "browser": {
        "state": "failed",
        "failures": [
            {
                "problem": "view",
                "part": "composer",
                "error": "TypeError",
                "at": "atlas/index.js:12",
                "message": "A view threw while it drew. The built-in one shows."
            }
        ],
        "reportedAt": "2026-12-28T22:40:02.000Z"
    }
}
```

- No `browser`: no tab of the owner's said anything about this version yet. It is not a sign that the module works. Each load of the server part, and each save of a browser file, takes it away until a tab loads the new version. A `reportedAt` from before your save is about the version before.
- `browser.state` is `loaded` when the module started. It does not say that a browser chose the view, or drew it. A view, page, or result that throws is only known once a tab draws it.
- `problem` is one of `import`, `api`, `default-export`, `registration`, `setup`, `stopped`, `session-list`, `view`, `file-viewer`, `tool-result`, `page`, `sheet`, `panel`. `part` is the view's slot, or the member of `pocket` that refused. A failure in another module's point has none. `at` is a place in the module's own files, when the browser gave one. At most 5 failures are kept.
- The words of the error are not there, since they can quote what a person wrote. They show in the tab's console.

### Check a saved edit

`.status.json` speaks for all the owner's tabs, and does not name a version. To ask about the tab that the owner's message came from, call `apply_customization` with this, about 2 seconds after the last save:

```json
{ "kind": "extension_check", "file": "desk.ts" }
```

Give no other field. Use it only when the tool's own list of kinds has `extension_check`. If not, say "Source checked, requesting tab unverified". Do not apply the drop-in in its place: that chooses views and can end an Undo.

The check only looks. It loads nothing, chooses no view, shows no notice, and does not change Undo or `.status.json`. It is for a drop-in that is on and has a browser part, not for a shipped module. It compares the files on disk with those that run, asks the tab 1 time, and compares them again.

- `ready`: at both looks the files were those that run, and that tab had started that version.
- `stale`: the files are not those that run, or changed during the check. Wait for the save to go live. If it stays so, save the file again.
- `not_ready`: the tab is hidden, or its copy still loads or failed. Read `browser` above.
- `wrong_url`: the tab still has another version.
- `not_applied`: the tab left the session, is in safe mode, or got a newer check.
- `unknown`: no current answer. Some causes are a load under way, a failed load, a file that cannot be read, a module past the [file limits](reference/limits.md#browser-modules), a reconnect, a second tab with the same id, an older client, and a check that takes more than 5 seconds in all. A page that stayed open while the server restarted also gives this. It is sure again after the next edit goes live, or after the owner loads the page again. Do not ask for that only to get `ready`.

`ready` does **not** say whose edit it is, that a view shows, or that it looks right or works. A change that was made and taken back between the 2 looks does not show. Files that the module reads by itself, packages, and other sites are not compared. After a [guarded edit or restore](#4-undo-it), `checkpoint.mjs status --slot N` says separately whether the source is `sealed` or `restored`. Report these as 2 observations. Do not call it again and again to get another answer.

## When it goes wrong

- **A view is broken or in the way:** ask Pi to undo it, or choose Appearance → **Layout** → **Built-in**. A smaller view that you chose, such as the welcome on Home, the artifact list or the card of 1 tool, has its own row there with **Reset**. Choose a file viewer over the file. A view that throws gives its place back to the built-in one by itself.
- **The app is unusable:** open it with `?noext=1` at the end of the address. That tab loads no extension. Then turn the extension off.
- **A drop-in or theme edit loads, but is wrong:** [undo that edit](#4-undo-it), keeping newer work.

## See also

- [Your first extension](first-extension.md), step by step. [Testing](testing.md), with a scripted model or on a throwaway copy.
- [Publishing to the gallery](publishing.md), when others would like it too.

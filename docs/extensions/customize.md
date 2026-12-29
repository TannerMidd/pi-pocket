# Changing the app with Pi

Ask Pi for the Pi Pocket you want: "hide Find in the top bar", "put my sessions on the right", "a home that shows each project", "a calmer message box". The app changes in front of you, in the browser where you asked. Say what to change next, and it changes again. **Undo** brings the old layout back. Say “undo that” to have Pi put back the files from before an edit.

**Start in an ordinary local session:** just ask. **Customize Pi Pocket with Pi** in the launcher (Ctrl+K or ⌘+K) begins the message for you, in the session that is open. When none fits, it opens a new one. Only the owner can, as an extension runs with the owner's rights. **App changes** starts on. You can turn it off in Tools → **Extensions**.

**1 question, the first time.** When Pi made something new that has code, the app asks you in the conversation: “Turn on desk.ts?” **Turn on** turns on that extension only, and shows it in this browser. **Decline** changes nothing. Colors, and hiding or moving a button, have no code, so they show with no question. After that, Pi's edits of it show at once, with no question. Other extensions stay as they are, and a new file that you or Pi put in the folder stays off until you turn it on.

**The new layout shows where you asked.** Your other devices, and other people, keep the layout that they have. To have it there too, ask Pi from there. The big parts are also in Appearance → **Layout**. A new page, button, or tool is not a layout: it is there in each of your browsers once the extension is on.

What you make shows in the web app, in any browser and as an installed app. The native Pi Pocket Desktop draws its own parts: it gets an extension's tools and server parts, but not its views, pages, or buttons.

The rest of this page is for the agent that makes the change: the steps, and the tools for them. All of it happens in the conversation where the person asked. How to turn a wish into a good design is in [the playbook](../../src/server/guides/transform.md).

## 1. Pick the lightest change

| The person wants                                        | Make                                                                    |
| ------------------------------------------------------- | ----------------------------------------------------------------------- |
| To hide, show, or move a button or a status item        | No files: `apply_customization` with `kind: "layout"` (section 3)       |
| An existing theme or a drop-in's set of views           | No new files: use `apply_customization` (section 3)                     |
| Other colors, type, corners, or spacing                 | A theme ([themes.md](themes.md))                                        |
| To change one piece of a screen, or add to it           | A contribution to its **point** ([points.md](points.md))                |
| Another arrangement or look of a big part of the app    | A **view** ([views.md](views.md))                                       |
| Something new: a page, a panel, a button, a live number | A browser module ([browser-modules.md](browser-modules.md))             |
| Data from a file, a program, or a service               | A route for it ([routes.md](routes.md)), which the browser module reads |
| Pi to do something new, or never to do it               | A tool or a hook ([../extensions.md](../extensions.md))                 |

One extension can do several of these. Before you write a new one, look in the drop-in folder (`extensions/` in the data folder) for one to change. Say in 1 sentence what you will make, and ask only what changes the result.

## 2. Write it

Files go in the drop-in folder: `<name>.ts`, and a folder `<name>/` with `index.js` and its CSS for the browser. A new drop-in is off there: a save runs none of its code. Read the module that draws the screen now ([how to find it](../../src/server/guides/transform.md#3-find-out-what-is-true-here)), or start from an example that runs: [atlas.ts](../examples/atlas.ts) with [its folder](../examples/atlas/index.js) for views, a button, and personal preferences, [server-status.ts](../examples/server-status.ts) for a page with live data, or [workbench.ts](../examples/workbench.ts) with [its folder](../examples/workbench/index.js) for a whole window with a tool for Pi. An unchanged copy works.

- Use only `host`, `web`, and `pocket`. Never import the app's own files, read its page's DOM, or select its class names: the next release changes them.
- Use the app's tokens (`var(--text)`, `var(--accent)`, …) for every color, so each theme works ([theme-surface.md](reference/theme-surface.md)).
- Leave the browser module's `access` at `"owner"`, its default. With a wider one, its code also loads for other people: only when the owner asks for that.
- Lay it out for 390 px first, then wide. A touch control is at least 44 px.
- A choice that each person makes: `web.preferences` and `pocket.preferences`. A choice for everyone, or a key: `web.settings` ([services-settings.md](services-settings.md)). Do not write a settings screen: the app draws both.
- For the app's types, use `import type { Host, Web } from "pi-pocket";`. [Its server helpers](reference/types.md#server-imports) go by name too. Put your own server helpers in `<name>/` and import them by relative `.ts` paths. The app checks the code and web files in that folder, the `<name>.*` files beside it and shared helpers whose names start with `_`. Do not use links or import files elsewhere. [Which helpers reload](modules.md#loading-it-again).

## 3. Show it in the app

1. Run `node --check` on each browser script. The app reports whether the `.ts` module loads.
2. Say in 1 or 2 sentences what will change. For a server part, say also what it reads, runs, and calls.
3. Call the tool `apply_customization` with `{ kind: "extension", file: "<name>.ts", summary }`. `summary` is 1 line, 120 characters at most. For a drop-in that is off, the app asks the owner in the conversation. **Turn on** turns on this drop-in, and chooses its first contribution to each `slot`, in the app's own places and in other modules' points, and its [card for each tool](points.md#tool-cards) that it names, in the browser where the owner tapped. What it adds to a `list` shows at once. An agent cannot give this answer, and must not look for another way to turn a drop-in on.
4. Do not edit these files or the shared helpers while the question waits. The tap is for the files as they were, so you must ask again.
5. When the owner says no, nothing changed. Do not ask again.

For a button or a status item, call it with `{ kind: "layout", slot, id, action, summary }`. `slot` and `id` are from [the table of slots](reference/pocket.md#slots). `action` is `show`, `hide`, `earlier`, or `later`: the last 2 move the item 1 place. It runs no code, so there is no question. The tab that asked shows the `summary` with **Undo**, or “Layout unchanged” when the item is fixed, not there for this person, or so already. The tool's answer does not know which, so do not say that it worked.

The tool works in an ordinary local session on the owner's own turn. It refuses a guest, a subagent, a linked worker, PiP, an isolated session, and work started by automation alone. It cannot turn on a drop-in from the gallery. If the owner has turned this feature off, leave it off. Do not use a file edit to bypass a refusal.

A theme has no code to turn on: `{ kind: "theme", id, summary }` chooses it at once, with no question, in the tab where the owner asked ([themes.md](themes.md)). A view of an extension that is on and runs works the same way. If the tab has closed or left the session, the result says it is ready but not shown. Safe mode ignores the choice. It never goes to another tab, or to a later message.

When a new layout is ready in a session that PiP started, the owner opens that session and sends "Show it". Their own message shows it or brings the question. The owner does not need this second message when they ask in the session themselves.

To check a large change by yourself first, there is [a throwaway copy](testing.md#try-it-on-a-throwaway-copy). It is optional, and never a step for the person.

## 4. Undo it

- **Undo** in the app's notice brings back the views, the theme, or the button that this browser had. When that change also turned on the extension, Undo turns it off again. It never turns off an extension that was on before, or that changed or was turned on again since. It takes back no newer choice, and changes no file. After a restart of the server it still brings the views back, but the extension stays on: turn it off in Tools → Extensions → **Installed**.
- **"Undo that"** after an edit is for you: put back the files from before that edit, preserving any newer work. Before each wish that changes them, copy them to a new numbered folder: `.before/<name>/1/`, then `2/`, in `extensions/` or `themes/`. The app loads nothing there and keeps no file history of its own.

## 5. Change it while it is on

Each save loads at once, with no question, in every open tab that has the extension. Save whole steps: a new helper file first, the file that imports it last. When it does not load, the version before stays. The notice goes to the owner, not to you, so read `.status.json` in the drop-in folder about a second after each save of the `.ts` file:

```json
{
    "extensions": {
        "atlas.ts": { "state": "kept", "error": "…", "triedAt": "2026-12-28T22:40:00.000Z" }
    }
}
```

- `off`: the owner has not turned it on. `loaded`: the latest version runs. `kept`: the latest did not load, and the one before still runs. `failed`: nothing of it runs.
- A `triedAt` from before your save means that it was not loaded again yet.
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

- No `browser`: no tab of the owner's said anything about this version yet. It is not a sign that the module works. Each save of a browser file takes it away, until a tab loads the new version. A `reportedAt` from before your save is about the version before.
- `browser.state` is `loaded` when the module started. It does not say that a browser chose the view, or drew it. A view, page, or result that throws is only known once a tab draws it.
- `problem` is one of `import`, `api`, `default-export`, `registration`, `setup`, `stopped`, `session-list`, `view`, `file-viewer`, `tool-result`, `page`, `sheet`, `panel`. `part` is the view's slot, or the member of `pocket` that refused. A failure in another module's point has none. `at` is a place in the module's own files, when the browser gave one. At most 5 failures are kept.
- The words of the error are not there, since they can quote what a person wrote. They show in the tab's console.

## When it goes wrong

- **A view is broken or in the way:** ask Pi to undo it, or choose Appearance → **Layout** → **Built-in**. A view that throws gives its place back to the built-in one by itself.
- **The app is unusable:** open it with `?noext=1` at the end of the address. That tab loads no extension. Then turn the extension off.
- **An edit loads, but is wrong:** put back the newest `.before/` folder ([Undo it](#4-undo-it)).

## See also

- [Your first extension](first-extension.md), step by step. [Testing](testing.md), with a scripted model or on a throwaway copy.
- [Publishing to the gallery](publishing.md), when others would like it too.

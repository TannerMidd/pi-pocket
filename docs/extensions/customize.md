# Changing the app with Pi

Ask Pi for the Pi Pocket you want: "put my sessions on the right", "a home that shows each project", "a calmer message box". Pi writes a small extension, tries it on a throwaway copy, and shows it to you. You turn it on.

**Start one** in any session, or with **Customize Pi Pocket with Pi** in the launcher (Ctrl+K or ⌘+K). It opens a session in the drop-in folder with a message begun. Only the owner can, as an extension runs with the owner's rights.

What you make shows in the web app, in any browser and as an installed app. The native Pi Pocket Desktop draws its own parts: it gets an extension's tools and server parts, but not its views, pages, or buttons.

The rest of this page is for the agent that makes the change: the steps, and the tools for them. How to turn a wish into a good design is in [the playbook](../../src/server/guides/transform.md).

## 1. Pick the lightest change

| The person wants                                                 | Make                                                                    |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------- |
| To hide, show, or move a button, or to choose a view that exists | Nothing: tell them Appearance → **Layout**                              |
| Other colors, type, corners, or spacing                          | A theme ([themes.md](themes.md))                                        |
| Another arrangement or look of a part of the app                 | A **view** ([views.md](views.md))                                       |
| Something new: a page, a panel, a button, a live number          | A browser module ([browser-modules.md](browser-modules.md))             |
| Data from a file, a program, or a service                        | A route for it ([routes.md](routes.md)), which the browser module reads |
| Pi to do something new, or never to do it                        | A tool or a hook ([../extensions.md](../extensions.md))                 |

One extension can do several of these. Before you write a new one, look in the drop-in folder (`extensions/` in the data folder) for one to change. Say in a sentence what you will make, and ask only what changes the result.

## 2. Write it

Files go in the drop-in folder: `<name>.ts`, and a folder `<name>/` with `index.js` and its CSS for the browser. Start from an example that runs: [atlas.ts](../examples/atlas.ts) with [its folder](../examples/atlas/index.js) for views, a button, and personal preferences, or [server-status.ts](../examples/server-status.ts) for a page with live data.

- Use only `host`, `web`, and `pocket`. Never import the app's own files, read its page's DOM, or select its class names: the next release changes them.
- Use the app's tokens (`var(--text)`, `var(--accent)`, …) for every color, so each theme works ([theme-surface.md](reference/theme-surface.md)).
- Lay it out for 390 px first, then wide. A touch control is at least 44 px.
- A choice that each person makes: `web.preferences` and `pocket.preferences`. A choice for everyone, or a key: `web.settings` ([services-settings.md](services-settings.md)). Do not write a settings screen: the app draws both.
- Put server helpers in `<name>/` and import them by relative `.ts` paths. [Which helpers reload](modules.md#loading-it-again).

## 3. Try it on a throwaway copy

`bin/try-extension.js` is in Pi Pocket's own folder. It runs the extension in a Pi Pocket with its own data, a home folder of its own, and a scripted model. It touches no real session and spends nothing. The code itself still runs with your rights: read code from other people before you try it.

```sh
node <pi-pocket>/bin/try-extension.js <name>.ts --check            # server load and browser file syntax
node <pi-pocket>/bin/try-extension.js <name>.ts --check --browser  # also run the browser module and try views
node <pi-pocket>/bin/try-extension.js <name>.ts                    # sign-in links, sample sessions, live edits
```

For browser modules, use `--check --browser`. It needs a Chromium-based browser (`PI_POCKET_BROWSER` can give its path). It signs in as the owner on loopback, in a temporary headless profile. It checks registration, chooses each view alone, then tries the **Whole layout** (the first view of each part) on Home and in a sample session. It says which views drew: choosing one does not prove it showed. No browser, a failed registration, a view failure (such as a workspace without `Main`), or a console error gives a nonzero exit. It does not test buttons, pages, panels, or interactions.

For a visual check, run the last command in the background, open the owner's link with the browser tool, and look at it at the size of a phone and of a desktop. A view shows once it is chosen: Appearance → **Layout**. Read the console. Try what a view replaced: open a session, search, answer an approval. Then show the person a screenshot, and stop the copy with the `kill` that it printed.

## 4. Hand it over

An agent cannot turn an extension on, and must not try to. Tell the person:

1. What it does, what it reads, and which files it has.
2. Tools → **Extensions** → **Installed** → its name → **Enable extension**.
3. For a view: **Choose in Layout** (or Appearance → **Layout**), and which views to choose. Turning an extension on changes no view by itself. An extension with views for 2 or more parts is one choice there, under **Whole layout**.

## 5. Change it while it is on

Each save loads at once in every open tab. When it does not load, the version before stays. The notice goes to the owner, not to you, so read `.status.json` in the drop-in folder about a second after each save of the `.ts` file:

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
- `browser.state` is `loaded` when the module started. A view, page, or result that throws is only known once a tab draws it.
- `problem` is one of `import`, `api`, `default-export`, `registration`, `setup`, `stopped`, `session-list`, `view`, `file-viewer`, `tool-result`, `page`, `sheet`, `panel`. `part` is the view's slot, or the member of `pocket` that refused. `at` is a place in the module's own files, when the browser gave one. At most 5 failures are kept.
- The words of the error are not there, since they can quote what a person wrote. They show in the tab, and in the copy's console.

## When it goes wrong

- **A view is broken or in the way:** Appearance → **Layout** → **Built-in**. A view that throws gives its place back to the built-in one by itself.
- **The app is unusable:** open it with `?noext=1` at the end of the address. That tab loads no extension. Then turn the extension off.
- **An edit loads, but is wrong:** nothing keeps older versions of a drop-in. Before you change one that works, copy its files to a folder that starts with a dot (`.before/`), or keep the folder in git.

## See also

- [Your first extension](first-extension.md), step by step. [Testing](testing.md), with a scripted model.
- [Publishing to the gallery](publishing.md), when others would like it too.

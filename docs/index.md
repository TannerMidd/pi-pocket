# Pi Pocket's documentation

These pages are for agents and people who change how Pi works in Pi Pocket, extend Pi Pocket, or change its code. Pi's system prompt gives their full paths. The links here are relative to this folder.

## The playbook: change the app for a person

When a person asks for a different app in their own words ("make it calmer", "put my sessions on a board"), read [the playbook](../src/server/guides/transform.md) before you answer or build: how to choose the lightest change, design it, show it in the app that they have open, change it with them, and undo it.

Browse the [UI extension points](extensions/ui-points.md) for places to add, wrap or replace a view. To find the owner of a screen or behavior, run `node docs/extensions/discover.mjs "Edit tags"` from the Pi Pocket folder. [Read the result](extensions/customize.md#find-the-owner-first) before choosing between a public point, an existing screen and a shared edit.

## Where things are

- **The code** is in the folder above this one (`web/`, `src/`, `docs/`, `test/`). It runs directly from these files: there is no build.
- **The data** is in `~/.pi-pocket/`, or in `PI_POCKET_DIR`. The launcher shows it as **Data**.
    - `config.json` has the people, roles, tokens, invites, and settings.
    - `pocket.sqlite` has all sessions.
    - `extensions/` has the owner's drop-in extensions.
    - `themes/` has the owner's themes.
    - Change the data through the app, never in these files: the server keeps them in memory, and writes over them. There are two exceptions: `extensions/`, where drop-ins go ([extensions.md](extensions.md)), and `themes/`, where themes go ([extensions/themes.md](extensions/themes.md)).
- **Pi's own files** are in `~/.pi/agent/`: sign-ins, models, settings, `AGENTS.md`, skills, and prompt templates. Pi Pocket uses them as Pi does. It only reads Pi's sessions (`sessions/`), so that the owner can continue one here.

## Pick the lightest change

Each step goes further than the step before it, and needs more care. Use the first one that does the job.

What the app can already do comes first: Appearance has the theme, colors, text size, width, density, and, under Layout, what shows where, in each browser. For the owner, Pi can choose a theme, and hide, show, or move a button, in the conversation ([extensions/customize.md](extensions/customize.md#3-show-it-in-the-app)).

| To change                                                           | Use                                                                              | Read                                                          |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| How Pi works in one session                                         | The session's instructions (Menu → Instructions for Pi)                          | [customizing.md](customizing.md)                              |
| How Pi works in a project, or everywhere                            | An `AGENTS.md` in the project, or Pi's own in `~/.pi/agent/`                     | [customizing.md](customizing.md)                              |
| A procedure that Pi follows on request                              | A skill, or a prompt template: both become slash commands                        | [customizing.md](customizing.md)                              |
| What Pi can do: a new tool, a rule in its prompt, a check on calls  | A drop-in extension in `~/.pi-pocket/extensions/`, which the owner turns on      | [extensions.md](extensions.md)                                |
| What the app shows: a page, a rail button, a route of your own      | The same drop-in, with a web part                                                | [extensions/app.md](extensions/app.md)                        |
| One piece of a screen: the welcome, a title, a button over a file   | The same drop-in, with a contribution to that piece's point                      | [extensions/points.md](extensions/points.md)                  |
| A part of the app, or the whole window, in another form             | The same drop-in, with a view that each person can choose in Appearance → Layout | [extensions/views.md](extensions/views.md)                    |
| How the app looks and is laid out                                   | A theme: a folder of CSS in `~/.pi-pocket/themes/`, from Appearance → Duplicate  | [extensions/themes.md](extensions/themes.md)                  |
| An existing page, sheet or panel                                    | A contribution to the registered screen body                                     | [Screens](extensions/points.md#existing-screens)              |
| Behavior inside a built-in module that a public point cannot change | An approved draft of that module, for all who use it                             | [Module edits](extensions/customize.md#edit-a-shipped-module) |
| Host code with no public place for the change                       | A code change in a separate checkout, not an edit to the installation            | [self-editing.md](self-editing.md)                            |

A drop-in extension stays when Pi Pocket updates, and the owner can turn it off in the app. A change to Pi Pocket's code is for each person who uses this copy, and can break it for all of them.

## The documents

- [customizing.md](customizing.md): how to change how Pi works, without code.
- [Sharing trees](extensions/records.md#sharing-trees): **People → Workspaces & groups**, sharing a project or session, delegating membership and checking effective access.
- [extensions.md](extensions.md): how to write extensions: tools, prompt sections, hooks, and pages, buttons, and routes in the app. It is an index: read it, then the guides in [extensions/](extensions/) that your task needs.
- [extensions/npm.md](extensions/npm.md): installing, updating, and removing npm extensions by name, with the owner's review.
    - The members of `host`, `web`, and `pocket` are in [extensions/reference/](extensions/reference/host.md).
    - The exact types are in [types/pocket.d.ts](../types/pocket.d.ts).
    - Working examples are in [examples/](examples/). Try [Agent Board](extensions.md#built-in-starter-agent-board), an optional built-in with a tool and a private page.
- [extensions/customize.md](extensions/customize.md): the steps from a wish to a change that the person sees in the open app: build it, show it, read how it loaded, and undo it.
- [extensions/views.md](extensions/views.md): how to replace, wrap, or rearrange a part of the app or its whole window, with the model, actions, and parts of each.
- [extensions/services-settings.md](extensions/services-settings.md#personal-preferences): choices that each person makes in an extension, and that follow them to each device.
- [extensions/themes.md](extensions/themes.md): how to make a theme, which changes how the app looks and is laid out. Every token and part is in [extensions/reference/theme-surface.md](extensions/reference/theme-surface.md).
- [extensions/policies/](extensions/policies/index.md): the rules for extensions and changes to Pi Pocket: what belongs in core, the public API and how it changes, the security model for authors, and the gallery's review.
- [self-editing.md](self-editing.md): how to change Pi Pocket's code while it runs, check the change, and undo a change that breaks it.
- [embedders.md](embedders.md): the app bridge, for an embedder (an app that shows Pi Pocket inside itself, such as an Electron or Tauri wrapper): `/api/pocket/info`, `window.pocketHost`, and notifications without Web Push.
- [running.md](running.md): launcher options, updates and backups, Android, remote access, and reverse proxy examples.
- [docker.md](docker.md): running Pi Pocket in a container, with extensions, themes, Pi's folder, and the workspace mounted from the host.
- [systemd.md](systemd.md): running Pi Pocket as a systemd service, with a template unit whose instance name is the access mode.
- [desktop-app.md](desktop-app.md): the native Pi Pocket Desktop alpha and the Windows and macOS launchers for the web app: the window, the tray or menu bar icon, `--desktop`, `launcher-running.json`, and the one-time sign-in link.
- [windows.md](windows.md): the Windows installer: SmartScreen, where it installs, updates, uninstall, and how it is built and tested.
- [macos.md](macos.md): the macOS package: Gatekeeper, where it installs, updates, uninstall, and how it is built and tested.
- [map.md](map.md): where each part of the code is, and how to add the usual things.
- [architecture.md](architecture.md): how the parts depend on each other, and the orders that they need. See [Mesh Architecture](architecture.md#mesh-architecture) for how one web extension can build on another.
- [features.md](features.md): what each feature does, as people use it.
- [widgets.md](widgets.md): how to create, reopen and share a saved widget, and how to use its JavaScript bridge.
- [releases.md](releases.md): the weekly release on Fridays, the betas between releases, and how to run a beta.
- [release-notes.md](release-notes.md): how to write the notes of a release.
- [../SECURITY.md](../SECURITY.md): what Pi Pocket protects, and what it does not.

The same pages are on the web, with search: https://tannermidd.github.io/pi-pocket/docs/.

## Before you change anything

- **Ask first.** A change to Pi Pocket reaches each person who uses it, at once. Say what you will change and why. Then wait for a yes, unless the person asked for exactly that change.
- **A drop-in or a theme that the owner asked for goes live in their app**, in the same conversation ([extensions/customize.md](extensions/customize.md)). Do not make them test a copy.
- **Do not try Pi Pocket's own code on the live server.** Check a change to it on a copy with its own data folder: `test/serve.ts` ([self-editing.md](self-editing.md#check-it-on-a-copy)).
- **Do not restart while your own tool call runs**, and do not restart without asking. Tell the person to use Menu → Restart server.

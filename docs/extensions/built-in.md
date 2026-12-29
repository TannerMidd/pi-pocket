# Making it built in

A built-in module is a part of Pi Pocket itself, for each person who uses this copy. Make a module built in only when it changes Pi Pocket itself ([Core or extension](policies/core-or-extension.md)).

## Write it as a drop-in first

The running server loads a new file in `src/server/extensions/` a moment after you first save it. In a profile from before 0.37.0 it is on, for everyone, and there is no way to try it there first. In a newer profile it stays off until the owner turns it on. So:

1. Write the module as a drop-in.
2. Check it on a copy of Pi Pocket ([self-editing.md](../self-editing.md#check-it-on-a-copy)).
3. Move it into `src/server/extensions/` when it works.

## Register it

Write `src/server/extensions/<name>/plugin.json`. The loader and `config.ts` read it as Pi Pocket starts (`src/server/plugin-metadata.ts`):

```json
{
    "title": "My module",
    "order": 345,
    "default": "on-in-old-profiles",
    "needs": ["surfaces"],
    "tools": ["my_tool"],
    "commands": ["my-command"],
    "library": {
        "group": "Tools & integrations",
        "icon": "grid",
        "line": "What it does.",
        "order": 400
    }
}
```

- `order`: its place in the install order. No two modules can have the same one.
- `default`, while the owner has not chosen: `on` in each profile, `on-in-old-profiles` only in one from before 0.37.0, or `off` in both.
- `needs`: the modules it cannot do its work without. Leave it out when there are none.
- `tools`: the tool names it keeps also while it is off. No drop-in can take them, and plan mode trusts no read-only hint a drop-in's wrap puts on them. List each tool of a new module. A tool that is not listed is kept only while its module runs: a drop-in with that name does not load then. Only Gondolin's `sandbox` is like that. To list it now would stop a drop-in that uses the name.
- `commands`: the message box commands that its browser module adds with `slash`. They are words for people only. While the module is off, the message box says so when someone types one. While it runs but is not loaded in the tab, the message box does not send the command to Pi as words. The list adds no command and keeps no name.
- `library`: its row in the Extensions sheet.

The file cannot make a module required, give it to more people, or grant anything: core decides those. A `plugin.json` beside a drop-in is not read. `test/plugin-metadata.test.ts` fails when a module or one of its tools is not declared. `test/plugin-boundary.test.ts` fails when a module takes something new from outside the public contract.

In `web/sheets/extension-library-model.js`, give the module its group, icon, and line in the Extensions sheet. In `web/feature-details.js`, write what it does and when it helps, for the first-run walkthrough. `test/feature-details.test.ts` fails without them.

Name the extension `pocket-…`.

A changed `plugin.json` counts from the next restart.

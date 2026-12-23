# Making it built in

A built-in module is a part of Pi Pocket itself, for each person who uses this copy. Make a module built in only when it changes Pi Pocket itself ([Core or extension](policies/core-or-extension.md)).

## Write it as a drop-in first

The running server loads a new file in `src/server/extensions/` a moment after you first save it. In a profile from before 0.37.0 it is on, for everyone, and there is no way to try it there first. In a newer profile it stays off until the owner turns it on. So:

1. Write the module as a drop-in.
2. Check it on a copy of Pi Pocket ([self-editing.md](../self-editing.md#check-it-on-a-copy)).
3. Move it into `src/server/extensions/` when it works.

## Register it

In `src/server/reload.ts`:

1. Give the module its place in `ORDER`, and its title in `TITLES`.
2. In a new profile, each module starts off. If it must start off in a profile from before 0.37.0 too, add it to `OFF_BY_DEFAULT`.
3. Add the names of its tools to `BUILT_IN_TOOLS`, so that no drop-in takes them, and plan mode trusts no read-only hint a drop-in's wrap puts on them. No test checks this list: keep it in step by hand.

In `web/sheets/extension-library-model.js`, give the module its group, icon, and line in the Extensions sheet. In `web/feature-details.js`, write what it does and when it helps, for the first-run walkthrough. `test/feature-details.test.ts` fails without them.

Name the extension `pocket-…`.

`reload.ts` is not an extension, so these changes take effect at the next restart.

# Knots

Since 1.0.0 · Experimental · Depth feature `universalKnots`

Knots are Pi Pocket's shared, typed objects: a mesh is made of knots where its threads meet. Each **knot** has a **knot type** that a module declares (`<module>.<name>`), an owner, a place in the app's sharing tree, roles, a summary, and links to other knots. For module authors, see [Knots in a drop-in](extensions/knots.md).

## Turn them off

Knots are on by default. To turn them off, set `experimental.depth.universalKnots` to `false` in `config.json`, or `PI_POCKET_DEPTH_UNIVERSAL_KNOTS=0`, and restart. With the feature off, nothing of knots runs, and no route, tool, or `web` member is there.

## Where the data lives

| What                    | Where                                                                     |
| ----------------------- | ------------------------------------------------------------------------- |
| Places, groups, roles   | `pocket.sharing`, as before: `read`, `edit`, `manage`                     |
| `participate`           | `pocket.knot-roles`: an overlay bound to one live `read` edge             |
| Knot envelopes          | `@pocket:knots`, a host records table (since beta 5; before, the catalog) |
| Grants of a knot        | `@pocket:knot-subjects`, 1 row per grant (since beta 5)                   |
| Links                   | `@pocket:knot-links` (since beta 5)                                       |
| Cleanups after a delete | `pocket.knot-retire`                                                      |
| Saved widgets           | `pocket.things`, unchanged: shown as `pocket.html-widget` knots           |

A `participate` grant writes `read` in `pocket.sharing` and the overlay in the same commit. The overlay counts only while that exact edge (its stamp), its group, and its place are live: a revoke or a new grant makes it inert at once, and the next sharing change prunes it.

`pocket.knot-roles` and `pocket.knot-retire` stay live documents in beta 5, in their beta 4 shape: each item has 1 authority. They change as beta 5 runs: a sharing change prunes stale overlays, and a deleted knot adds a cleanup job. Only the catalog stays as it was after the move.

## The move from beta 4

Beta 4 kept all knots in 1 document, the catalog (`pocket.knot-catalog`). Beta 5 moves them to the 3 tables above, once, by backup only:

1. Quit Pi Pocket and run `pi-pocket backup --verify`. It copies the data folder, checks the copy, and writes a marker (`backup-verified.json`) into the data folder. The desktop updater runs the same step.
2. At the next start, the first knot call moves the knots in pages, then switches to the tables in 1 commit (`pocket.knot-store`). A crash before the switch starts the copy again.

- **With no verified backup, knots stay read-only** on the catalog, and the owner sees a notice that asks for the backup. An empty catalog needs no backup: it moves at once.
- **A catalog that does not fit the new limits stays where it is.** It stays readable and writable, as in beta 4, and the owner sees each knot that does not fit (Tools → Extensions → Knots), with what is over and by how much. Fix them, then tap **Try again** before the next restart: that server process checked the backup before the fix, so the move goes on. After a restart, the fixed catalog no longer matches the backup's marker, and knots stay read-only until you make a new backup (quit, `pi-pocket backup --verify`, start).
- After the switch, the catalog keeps its last content and is never written again.

## Going back

> [!WARNING]
> Do not start beta 4 on data that beta 5 moved. Beta 4 reads the old catalog: knots that beta 5 deleted or moved would come back, and old grants with them. To go back, restore the backup, then install beta 4.

Before the move, you can go back by turning the feature off, or to 1.0.0-beta.3: `pocket.sharing` holds only beta 3's roles, and beta 3 never reads the knot documents. People with `participate` keep `read`.

## Code

`src/server/knot-*.ts` (types, roles, catalog, service, sharing, live streams, widget adapter), `src/server/http/knot-routes.ts` (`/api/knots/*`), the agent tools in `src/server/extensions/things.ts`, and `web/knot-points.js`.

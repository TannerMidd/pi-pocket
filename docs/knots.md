# Knots

Since 1.0.0 · Experimental · Depth feature `universalKnots`

Knots are Pi Pocket's shared, typed objects: a mesh is made of knots where its threads meet. Each **knot** has a **knot type** that a module declares (`<module>.<name>`), an owner, a place in the app's sharing tree, roles, a summary, and links to other knots. For module authors, see [Knots in a drop-in](extensions/knots.md).

## Turn them off

Knots are on by default. To turn them off, set `experimental.depth.universalKnots` to `false` in `config.json`, or `PI_POCKET_DEPTH_UNIVERSAL_KNOTS=0`, and restart. With the feature off, nothing of knots runs, and no route, tool, or `web` member is there.

## Where the data lives

| What                     | Where                                                           |
| ------------------------ | --------------------------------------------------------------- |
| Places, groups, roles    | `pocket.sharing`, as before: `read`, `edit`, `manage`           |
| `participate`            | `pocket.knot-roles`: an overlay bound to one live `read` edge   |
| Knot envelopes and links | The catalog (`knot-catalog.ts`)                                 |
| Cleanups after a delete  | `pocket.knot-retire`                                            |
| Saved widgets            | `pocket.things`, unchanged: shown as `pocket.html-widget` knots |

A `participate` grant writes `read` in `pocket.sharing` and the overlay in the same commit. The overlay counts only while that exact edge (its stamp), its group, and its place are live: a revoke or a new grant makes it inert at once, and the next sharing change prunes it.

## Going back

Turn the feature off, or go back to 1.0.0-beta.3: `pocket.sharing` holds only beta 3's roles, and beta 3 never reads the knot documents. People with `participate` keep `read`.

## Code

`src/server/knot-*.ts` (types, roles, catalog, service, sharing, live streams, widget adapter), `src/server/http/knot-routes.ts` (`/api/knots/*`), the agent tools in `src/server/extensions/things.ts`, and `web/knot-points.js`.

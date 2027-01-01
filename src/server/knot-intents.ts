/**
 * The host executors of the knot ops of an owned store's intent journal (`withDurable`, `owned-store-intents.ts`):
 * `knot.upsertSummary` and `knot.retire`. They change the knot catalog inside the journal's Durable commit, with no
 * module code, also while the module is off (recovery). A store changes only the knots of its own module's types that
 * keep their payload in it. `app.ts` registers them only while the `universalKnots` depth flag is on.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { DurableIntentOp } from "./api/owned-store.ts";
import { KnotCatalogDoc, type KnotRow } from "./docs.ts";
import { HttpError, RefusedForGood } from "./errors.ts";
import { isKnotId } from "./knot-catalog.ts";
import type { KnotIntentOp, Knots } from "./knot-mesh.ts";
import { checkSummary } from "./knot-types.ts";
import type { DurableIntentExecutor } from "./owned-store-intents.ts";

const context = BACKGROUND_CONTEXT;
const MAX_FIELDS = 64;

const scalar = (value: unknown) =>
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (typeof value === "string" && value.length <= 200);

/** The op's own shape: a refusal holds for good (a journal intent with it is quarantined). */
function asKnotOp(kind: KnotIntentOp["kind"], op: DurableIntentOp): KnotIntentOp {
    if (op.kind !== kind) {
        throw new RefusedForGood(400, `Not a ${kind} op.`);
    }

    if (!isKnotId(op.knotId)) {
        throw new RefusedForGood(400, `A ${kind} op names a knot by its id (knt_…).`);
    }

    if (op.kind === "knot.upsertSummary") {
        const { summary } = op;

        if (
            typeof summary !== "object" ||
            summary === null ||
            Array.isArray(summary) ||
            Object.keys(summary).length > MAX_FIELDS ||
            !Object.values(summary).every(scalar)
        ) {
            throw new RefusedForGood(400, "A knot summary is an object of scalar fields.");
        }
    }

    return op;
}

/** The knot's owner check: the same rule as the catalog's own (`KnotService.applyIntent`). */
function owns(row: KnotRow, module: string): boolean {
    return (
        row.type.startsWith(`${module}.`) &&
        row.storageRef.mode === "store" &&
        row.storageRef.module === module
    );
}

/** The executor of one knot op kind (`ownedStores.ops.register(kind, knotIntentExecutor(knots, kind))`). */
export function knotIntentExecutor(
    knots: Knots,
    kind: KnotIntentOp["kind"],
): DurableIntentExecutor {
    return {
        check(_module, op) {
            asKnotOp(kind, op);
        },
        async precheck(harness, module, op) {
            const intent = asKnotOp(kind, op);
            const items = (await harness.snapshot(KnotCatalogDoc, context))?.items ?? {};
            const row = Object.hasOwn(items, intent.knotId) ? items[intent.knotId] : undefined;

            if (row === undefined) {
                throw new HttpError(404, "No such knot.");
            }

            if (!owns(row, module)) {
                throw new HttpError(
                    403,
                    `The store of ${module} cannot change knot ${intent.knotId}.`,
                );
            }

            if (intent.kind === "knot.upsertSummary") {
                const entry = knots.types.live(row.type);

                if (entry === undefined && Object.keys(intent.summary).length > 8) {
                    throw new HttpError(400, "A knot summary is 8 scalar fields at most.");
                }

                try {
                    checkSummary(entry?.spec, entry === undefined ? undefined : intent.summary);
                } catch (error) {
                    throw new HttpError(400, (error as Error).message);
                }
            }
        },
        apply(tx, module, op) {
            return knots.intents.apply(tx, module, asKnotOp(kind, op));
        },
        committed() {
            void knots.live.refresh().catch(() => {});
        },
    };
}

// A Pi Pocket that dies inside the intent protocol: `node depth-store-child.ts <dataDir> <point> <op> [kv|record]`.
// It opens the app on `dataDir` with `ownedStores` (and `recordsV2` when the environment turns it on), stops
// `withDurable` of `op` (a `kv.patch`, or a Tier A row) at `point` with Track 2's `pauseAt` seam, says `paused`, and
// waits there until the test kills it with SIGKILL.
import { scriptedModel } from "../helpers.ts";
import {
    OWNED_STORES_SEAM,
    type OwnedStoresSeam,
    openWorld,
    type StorePausePoint,
    seamOf,
} from "./depth-kit.ts";
import { STORE_MODULE } from "./depth-store.ts";

const [data, point, op, kind] = process.argv.slice(2) as [
    string,
    StorePausePoint,
    string,
    "kv" | "record" | undefined,
];
// `recordsV2` as the test's environment says (`PI_POCKET_DEPTH_RECORDS_V2`): a wide records history needs it.
const world = await openWorld(
    process.env.PI_POCKET_DEPTH_RECORDS_V2 === "1" ? ["ownedStores", "recordsV2"] : ["ownedStores"],
    scriptedModel(),
    data,
);
const seam = seamOf<OwnedStoresSeam>(world.app.depth.ownedStores, OWNED_STORES_SEAM)!;

seam.pauseAt(STORE_MODULE, point, async (at) => {
    if (at.op === op) {
        process.stdout.write("paused\n");
        await new Promise(() => {});
    }
});

void world.call(`x/${STORE_MODULE}/durable`, { body: { ops: [op], record: kind === "record" } });

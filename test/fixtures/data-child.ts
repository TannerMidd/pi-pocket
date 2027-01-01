// A Pi Pocket that dies inside a `web.data` job: `node data-child.ts <dataDir> <point> <key> <book> [route]`. It opens
// the app on `dataDir`, holds the job `<key>` of `ledger` (its route `job`, or `route`) at `point` of the intent
// protocol, says `paused`, and waits there until the test kills it with SIGKILL.
import {
    OWNED_STORES_SEAM,
    type OwnedStoresSeam,
    type StorePausePoint,
    seamOf,
} from "./depth-kit.ts";
import { dataWorld, LEDGER_MODULE } from "./data-kit.ts";

const [data, point, key, book, route = "job"] = process.argv.slice(2) as [
    string,
    StorePausePoint,
    string,
    string,
    string?,
];

const world = await dataWorld(data);
const seam = seamOf<OwnedStoresSeam>(world.app.depth.ownedStores, OWNED_STORES_SEAM)!;

seam.pauseAt(LEDGER_MODULE, point, async (at) => {
    if (at.op === `job:${key}`) {
        process.stdout.write("paused\n");
        await new Promise(() => {});
    }
});

void world.call(`x/${LEDGER_MODULE}/${route}/${key}`, { body: { book } });

/** Remote machines: the Machines sheet, which lists your other Pi Pockets by address and opens each in its own tab. Experimental, off by default. */
import { join } from "node:path";
import type { ExtensionWeb, PocketHost } from "../host.ts";
import { POCKET_ID, PocketList, PocketListError } from "./remote-machines/pockets.ts";

export const pocketApi = 2;

export default function createRemoteMachines(host: PocketHost, web?: ExtensionWeb) {
    if (web === undefined) {
        return;
    }

    const pockets = new PocketList(join(host.dataDir, "x.pocket-remote"));

    web.client("remote-machines", { access: "owner" });

    web.route(
        "GET",
        "pockets",
        async () => ({
            pockets: await pockets.list(),
        }),
        { access: "owner" },
    );

    web.route(
        "POST",
        "pockets",
        async (request) => {
            try {
                const created = await pockets.add({
                    name: request.body.name,
                    url: request.body.url,
                });

                web.send("changed");

                return created;
            } catch (error) {
                if (error instanceof PocketListError) {
                    throw web.error(error.status, error.message);
                }

                throw error;
            }
        },
        { access: "owner" },
    );

    web.route(
        "DELETE",
        "pockets/:id",
        async (request) => {
            const id = request.params.id ?? "";

            if (!POCKET_ID.test(id)) {
                throw web.error(400, "Invalid Pi Pocket id.");
            }

            try {
                await pockets.remove(id);
            } catch (error) {
                if (error instanceof PocketListError) {
                    throw web.error(error.status, error.message);
                }

                throw error;
            }

            web.send("changed");

            return { ok: true };
        },
        { access: "owner" },
    );
}

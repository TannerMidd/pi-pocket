import { peer } from "./peer.js";

/** @typedef {{ module: "shelf"; api: 1; methods: { read(): string; pin(id: number): void } }} Shelf */

/** @param {import("pi-pocket").Pocket} pocket */
export default function check(pocket) {
    /** @type {typeof peer<Shelf>} */
    const lookup = peer;
    const methods = /** @type {const} */ ({ read: true, pin: true });
    const service = lookup(pocket, "shelf", 1, methods);

    // @ts-expect-error The provider need not be here.
    service.pin(1);
    // @ts-expect-error The application expects a specific module.
    lookup(pocket, "shelves", 1, methods);
    // @ts-expect-error A different api can use numbers for a different thing.
    lookup(pocket, "shelf", 2, methods);
    // @ts-expect-error No unchecked methods on the result.
    lookup(pocket, "shelf", 1, { read: true });
    // @ts-expect-error A session id, not its title.
    service?.pin("Zebra");
    // @ts-expect-error No added surface.
    service?.remove(1);
    // @ts-expect-error A read gives text, not an id.
    service?.pin(service.read());

    /** @type {import("./peer.d.ts").PeerService<Shelf>} */
    const next = {
        // @ts-expect-error A provider also has to honor its own contract.
        api: 2,
        read: () => "ok",
        pin() {},
    };

    pocket.provide(next);
}

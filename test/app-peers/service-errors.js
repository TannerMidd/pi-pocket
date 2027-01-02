// Each error here must be a type error as well as a runtime refusal.
/** @typedef {{ read(): number; pin(id: number): boolean }} First */
/** @typedef {{ read(): number; pin(key: number, id: number): boolean }} Second */
/** @typedef {import("pi-pocket").BrowserService<{ 1: First; 2: Second }, 2>} Provider */

/** @param {Provider} provider @param {import("pi-pocket").Pocket} pocket */
export function mistakes(provider, pocket) {
    // @ts-expect-error A claim for 1 needs a mapping for pin too.
    provider.accepts[1] = { read: { to: "read", args: () => [] } };

    if (provider.accepts[1]) {
        // @ts-expect-error Cannot map an old id to just a key. The new method needs an id as well.
        provider.accepts[1].pin = { to: "pin", args: (id) => [id] };
    }

    /** @type {typeof pocket.resolveService<"shelf", 1, First>} */
    const resolve = pocket.resolveService;

    // @ts-expect-error Wrong version.
    resolve("shelf", 2, { read: true, pin: true });
    // @ts-expect-error Missing method.
    resolve("shelf", 1, { read: true });
    const found = resolve("shelf", 1, { read: true, pin: true });

    // @ts-expect-error No call until ready.
    found.service.pin(1);

    if (found.status === "ready") {
        // @ts-expect-error A v1 reader takes one id.
        found.service.pin(1, 2);
    }
}
